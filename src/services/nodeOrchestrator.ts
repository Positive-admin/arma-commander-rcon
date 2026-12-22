import crypto from 'crypto';
import type { IncomingMessage, Server as HttpServer } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import {
  isNodeEventMessage,
  isNodeRegisterMessage,
  isNodeResultMessage,
  isNodeStatusMessage,
  type NodeBatchSyncRequest,
  type NodeBatchSyncResponse,
  type NodeClusterSyncMessage,
  type NodeCommandAction,
  type NodeCommandMessage,
  type NodeEventMessage,
  type NodeRegisterMessage,
  type NodeResultMessage,
  type NodeStatusMessage,
} from '../types/node-protocol';
import type { MySqlExecutor } from './nodeSettingsService';

/**
 * Расширенный тип WebSocket с флагом живучести (Ping/Pong) и привязанным nodeId
 */
export interface TrackedNodeWebSocket extends WebSocket {
  isAlive?: boolean;
  nodeId?: string;
  registeredAt?: number;
}

/**
 * Внутренняя запись ожидающей ответа команды
 */
interface PendingCommand {
  commandId: string;
  nodeId: string;
  action: NodeCommandAction;
  timeoutId: NodeJS.Timeout;
  resolve: (result: NodeResultMessage) => void;
  reject: (error: Error) => void;
}

/**
 * Конфигурация оркестратора узлов (NodeOrchestrator)
 */
export interface NodeOrchestratorOptions {
  /** Порт для самостоятельного запуска WebSocket-сервера (по умолчанию 3000) */
  port?: number;
  /** Маршрут WebSocket-эндпоинта (по умолчанию '/ws/node') */
  path?: string;
  /** Существующий HTTP-сервер (если нужно примонтировать к общему серверу на порту 3000) */
  server?: HttpServer;
  /** Подключение к БД MySQL для запроса серверов с is_auto_start = true при регистрации ноды */
  db?: MySqlExecutor;
  /** Опциональная функция получения серверов с is_auto_start = true для ноды */
  getAutoStartServers?: (nodeId: string) => Promise<any[]>;
  /** Опциональный токен или функция проверки токена при регистрации агента */
  authToken?: string | ((nodeId: string, token: string) => boolean | Promise<boolean>);
  /** Таймаут ожидания ответа на команду в мс (по умолчанию 15000 мс — 15 секунд) */
  commandTimeoutMs?: number;
  /** Интервал проверки живых соединений через ping/pong в мс (по умолчанию 30000 мс) */
  heartbeatIntervalMs?: number;
  /** Таймаут ожидания первого сообщения NodeRegisterMessage после подключения (по умолчанию 10000 мс) */
  registrationTimeoutMs?: number;
  /** Опциональная функция получения адресов кластера Основной/Резервный для передачи нодам */
  getClusterEndpoints?: () => {
    primaryUrl: string;
    failoverUrls: string[];
    revision: number;
  };
  /** Колбэк при успешной регистрации ноды */
  onNodeRegistered?: (nodeId: string, ws: WebSocket) => void;
  /** Колбэк при отключении ноды */
  onNodeDisconnected?: (nodeId: string) => void;
  /** Колбэк при получении телеметрии NodeStatusMessage от ноды */
  onNodeStatus?: (status: NodeStatusMessage) => void;
  /** Колбэк при получении события в реальном времени (SteamCMD, 2FA, краш) */
  onNodeEvent?: (event: NodeEventMessage) => void;
}

/**
 * Оркестратор удаленных узлов (Hub <-> Node) по протоколу WebSocket и пакетному HTTP API.
 */
export class NodeOrchestrator {
  public static readonly DEFAULT_PORT = 3000;
  public static readonly DEFAULT_PATH = '/ws/node';
  public static readonly DEFAULT_COMMAND_TIMEOUT_MS = 15_000; // 15 секунд
  public static readonly DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000; // 30 секунд
  public static readonly DEFAULT_REGISTRATION_TIMEOUT_MS = 10_000; // 10 секунд
  public static readonly HTTP_NODE_TTL_MS = 35_000; // 35 секунд жизни HTTP-ноды без пуллинга

  private readonly wss: WebSocketServer;
  private readonly path: string;
  private readonly db?: MySqlExecutor;
  private readonly getAutoStartServers?: (nodeId: string) => Promise<any[]>;
  private readonly getClusterEndpoints?: () => {
    primaryUrl: string;
    failoverUrls: string[];
    revision: number;
  };
  private readonly commandTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly registrationTimeoutMs: number;
  private readonly authToken?:
    | string
    | ((nodeId: string, token: string) => boolean | Promise<boolean>);

  /** Активные зарегистрированные WebSocket-соединения узлов по nodeId */
  private readonly nodes = new Map<string, WebSocket>();

  /** Временные метки последнего пакетного HTTP API обращения ноды (nodeId -> timestampMs) */
  private readonly httpNodeHeartbeats = new Map<string, number>();

  /** Очередь команд для пакетной выдачи нодам по HTTP API (nodeId -> NodeCommandMessage[]) */
  private readonly queuedHttpCommands = new Map<string, NodeCommandMessage[]>();

  /** Последние статусы телеметрии узлов */
  private readonly nodeStatuses = new Map<string, NodeStatusMessage>();

  /** Ожидающие ответа команды по commandId */
  private readonly pendingCommands = new Map<string, PendingCommand>();

  /** Буфер живых логов SteamCMD по nodeId (до 120 последних строк) */
  private readonly steamCmdLogs = new Map<string, Array<{ timestamp: string; line: string; percent?: number }>>();

  /** Активный запрос 2FA Steam Guard по nodeId */
  private readonly steamGuardPrompts = new Map<string, { guardType: string; line: string; timestamp: string }>();

  /** Таймер периодического пинга (ping/pong) */
  private heartbeatTimer: NodeJS.Timeout | null = null;

  private readonly onNodeRegistered?: (nodeId: string, ws: WebSocket) => void;
  private readonly onNodeDisconnected?: (nodeId: string) => void;
  private readonly onNodeStatus?: (status: NodeStatusMessage) => void;
  private readonly onNodeEvent?: (event: NodeEventMessage) => void;

  constructor(options: NodeOrchestratorOptions = {}) {
    const port = options.port ?? NodeOrchestrator.DEFAULT_PORT;
    this.path = options.path ?? NodeOrchestrator.DEFAULT_PATH;
    this.db = options.db;
    this.getAutoStartServers = options.getAutoStartServers;
    this.getClusterEndpoints = options.getClusterEndpoints;
    this.commandTimeoutMs =
      options.commandTimeoutMs ?? NodeOrchestrator.DEFAULT_COMMAND_TIMEOUT_MS;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? NodeOrchestrator.DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.registrationTimeoutMs =
      options.registrationTimeoutMs ?? NodeOrchestrator.DEFAULT_REGISTRATION_TIMEOUT_MS;
    this.authToken = options.authToken;
    this.onNodeRegistered = options.onNodeRegistered;
    this.onNodeDisconnected = options.onNodeDisconnected;
    this.onNodeStatus = options.onNodeStatus;
    this.onNodeEvent = options.onNodeEvent;

    if (options.server) {
      // Работа поверх существующего HTTP-сервера (например, Express на порту 3000) с маршрутом /ws/node
      this.wss = new WebSocketServer({ noServer: true });
      options.server.on('upgrade', (request, socket, head) => {
        const reqUrl = String(request.url || '').split('?')[0];
        if (reqUrl === this.path) {
          this.wss.handleUpgrade(request, socket, head, (ws) => {
            this.wss.emit('connection', ws, request);
          });
        }
      });
    } else {
      // Самостоятельная инициализация WebSocket-сервера на порту 3000 с маршрутом /ws/node
      this.wss = new WebSocketServer({
        port,
        path: this.path,
      });
    }

    this.setupWebSocketServer();
    this.startHeartbeatMonitor();
  }

  /**
   * Настраивает обработчики подключений, регистрации, статусов и результатов команд.
   */
  private setupWebSocketServer(): void {
    this.wss.on('connection', (rawWs: WebSocket, _req: IncomingMessage) => {
      const ws = rawWs as TrackedNodeWebSocket;
      ws.isAlive = true;

      // Если узел не прислал NodeRegisterMessage в течение registrationTimeoutMs — закрываем сокет
      const registrationTimeout = setTimeout(() => {
        if (!ws.nodeId) {
          ws.close(4001, 'Registration timeout: NodeRegisterMessage required');
        }
      }, this.registrationTimeoutMs);

      ws.on('pong', () => {
        ws.isAlive = true;
      });

      ws.on('message', async (rawData) => {
        ws.isAlive = true;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawData.toString());
        } catch {
          return;
        }

        // 1. Обработка регистрации узла (NodeRegisterMessage)
        if (isNodeRegisterMessage(parsed)) {
          await this.handleNodeRegister(ws, parsed, registrationTimeout);
          return;
        }

        // Запрещаем любые другие сообщения до прохождения регистрации
        if (!ws.nodeId) {
          ws.close(4003, 'Unregistered node connection');
          return;
        }

        // 2. Обработка ответа на команду (NodeResultMessage)
        if (isNodeResultMessage(parsed)) {
          this.handleNodeResult(parsed);
          return;
        }

        // 3. Обработка событий реального времени (SteamCMD консоль, 2FA, краши)
        if (isNodeEventMessage(parsed)) {
          const ev: NodeEventMessage = { ...parsed, nodeId: ws.nodeId };
          if (ev.event === 'steamcmd_log' && ev.line) {
            const list = this.steamCmdLogs.get(ws.nodeId) || [];
            list.push({ timestamp: ev.timestamp, line: ev.line, percent: ev.percent });
            if (list.length > 150) list.splice(0, list.length - 150);
            this.steamCmdLogs.set(ws.nodeId, list);
          } else if (ev.event === 'steam_guard_required') {
            this.steamGuardPrompts.set(ws.nodeId, {
              guardType: ev.guardType || 'unknown',
              line: ev.line || '',
              timestamp: ev.timestamp,
            });
          }
          this.onNodeEvent?.(ev);
          return;
        }

        // 4. Обработка телеметрии узла (NodeStatusMessage)
        if (isNodeStatusMessage(parsed)) {
          this.nodeStatuses.set(ws.nodeId, parsed);
          this.onNodeStatus?.(parsed);
        }
      });

      ws.on('close', () => {
        clearTimeout(registrationTimeout);
        this.cleanupDisconnectedSocket(ws);
      });

      ws.on('error', () => {
        clearTimeout(registrationTimeout);
        this.cleanupDisconnectedSocket(ws);
      });
    });
  }

  /**
   * Проверяет токен, регистрирует активное соединение в Map<string, WebSocket> по nodeId
   * и синхронизирует автостарт серверов (SELECT id, config FROM arma_servers WHERE node_id = ? AND is_auto_start = true).
   */
  private async handleNodeRegister(
    ws: TrackedNodeWebSocket,
    msg: NodeRegisterMessage,
    registrationTimeout: NodeJS.Timeout
  ): Promise<void> {
    const nodeId = msg.nodeId.trim();
    if (!nodeId) {
      ws.close(4002, 'Invalid nodeId');
      return;
    }

    if (this.authToken !== undefined) {
      const isValid =
        typeof this.authToken === 'function'
          ? await this.authToken(nodeId, msg.token)
          : msg.token === this.authToken;

      if (!isValid) {
        ws.close(4003, 'Invalid authentication token');
        return;
      }
    }

    clearTimeout(registrationTimeout);

    // Если для данного nodeId уже существовало старое соединение — корректно закрываем его
    const existingWs = this.nodes.get(nodeId);
    if (existingWs && existingWs !== ws) {
      try {
        existingWs.terminate();
      } catch {
        // ignore
      }
    }

    ws.nodeId = nodeId;
    ws.registeredAt = Date.now();
    this.nodes.set(nodeId, ws);
    this.onNodeRegistered?.(nodeId, ws);

    // Сразу передаем ноде актуальный список Основного и Резервных серверов кластера
    if (this.getClusterEndpoints) {
      try {
        const cluster = this.getClusterEndpoints();
        if (cluster && ws.readyState === WebSocket.OPEN) {
          const syncMsg: NodeClusterSyncMessage = {
            type: 'cluster_sync',
            primaryUrl: cluster.primaryUrl,
            failoverUrls: cluster.failoverUrls,
            revision: cluster.revision,
          };
          ws.send(JSON.stringify(syncMsg));
        }
      } catch {
        // ignore
      }
    }

    // Автостарт серверов при подключении / перезагрузке узла
    void this.syncAutoStartServersForNode(nodeId);
  }

  /**
   * Рассылает всем подключенным по WebSocket нодам обновленный список Основного и Резервных серверов кластера.
   */
  public broadcastClusterSync(cluster?: {
    primaryUrl: string;
    failoverUrls: string[];
    revision?: number;
  }): void {
    const targetCluster = cluster ?? this.getClusterEndpoints?.();
    if (!targetCluster) return;
    const msg: NodeClusterSyncMessage = {
      type: 'cluster_sync',
      primaryUrl: targetCluster.primaryUrl,
      failoverUrls: targetCluster.failoverUrls,
      revision: targetCluster.revision,
    };
    const serialized = JSON.stringify(msg);
    for (const ws of this.nodes.values()) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(serialized);
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Пакетная синхронизация Нода <-> Сервер по HTTP API (POST /api/nodes/sync-batch).
   * Позволяет ноде в одном компактном HTTP-пакете передать дельта-телеметрию, результаты команд и события,
   * а в ответ получить накопленные команды и список резервных серверов кластера.
   */
  public async handleBatchSyncHttp(
    body: NodeBatchSyncRequest
  ): Promise<NodeBatchSyncResponse & { statusCode?: number }> {
    const nodeId = String(body?.nodeId || '').trim();
    const token = String(body?.token || '').trim();
    if (!nodeId) {
      return {
        statusCode: 400,
        success: false,
        commands: [],
        message: 'Не указан nodeId для пакетной синхронизации.',
      };
    }

    if (this.authToken !== undefined) {
      const isValid =
        typeof this.authToken === 'function'
          ? await this.authToken(nodeId, token)
          : token === this.authToken;
      if (!isValid) {
        return {
          statusCode: 403,
          success: false,
          commands: [],
          message: 'Неверный токен авторизации ноды.',
        };
      }
    }

    const wasConnectedBefore = this.isHttpNodeAlive(nodeId);
    this.httpNodeHeartbeats.set(nodeId, Date.now());

    // 1. Обрабатываем пакетную телеметрию (если передана)
    if (body.telemetry && typeof body.telemetry === 'object') {
      const statusMsg: NodeStatusMessage = {
        type: 'status',
        nodeId,
        uptime: Number(body.telemetry.uptime) || 0,
        cpuLoad: Number(body.telemetry.cpuLoad) || 0,
        ramUsage: Number(body.telemetry.ramUsage) || 0,
        activeServers: Array.isArray(body.telemetry.activeServers)
          ? body.telemetry.activeServers.map((s) => String(s))
          : [],
      };
      this.nodeStatuses.set(nodeId, statusMsg);
      this.onNodeStatus?.(statusMsg);
    }

    // 2. Обрабатываем пакетные результаты команд
    if (Array.isArray(body.results)) {
      for (const r of body.results) {
        if (r && typeof r.commandId === 'string') {
          this.handleNodeResult({
            type: 'result',
            commandId: r.commandId,
            success: Boolean(r.success),
            message: r.message,
            data: r.data,
          });
        }
      }
    }

    // 3. Обрабатываем пакетные события (SteamCMD, 2FA, краши)
    if (Array.isArray(body.events)) {
      for (const rawEv of body.events) {
        if (!rawEv || typeof rawEv.event !== 'string') continue;
        const ev: NodeEventMessage = {
          type: 'node_event',
          nodeId,
          event: rawEv.event,
          serverId: rawEv.serverId,
          line: rawEv.line,
          percent: rawEv.percent,
          guardType: rawEv.guardType,
          message: rawEv.message,
          timestamp: rawEv.timestamp || new Date().toISOString(),
        };
        if (ev.event === 'steamcmd_log' && ev.line) {
          const list = this.steamCmdLogs.get(nodeId) || [];
          list.push({ timestamp: ev.timestamp, line: ev.line, percent: ev.percent });
          if (list.length > 120) list.splice(0, list.length - 120);
          this.steamCmdLogs.set(nodeId, list);
        } else if (ev.event === 'steam_guard_required') {
          this.steamGuardPrompts.set(nodeId, {
            guardType: ev.guardType || 'unknown',
            line: ev.line || '',
            timestamp: ev.timestamp,
          });
        }
        this.onNodeEvent?.(ev);
      }
    }

    // 4. При первом подключении синхронизируем автостарт серверов
    if (body.initialSync || !wasConnectedBefore) {
      void this.syncAutoStartServersForNode(nodeId);
    }

    // 5. Извлекаем накопленные команды из очереди для этой ноды
    const queued = this.queuedHttpCommands.get(nodeId) || [];
    this.queuedHttpCommands.set(nodeId, []);

    return {
      statusCode: 200,
      success: true,
      commands: queued,
      cluster: this.getClusterEndpoints ? this.getClusterEndpoints() : undefined,
    };
  }

  /**
   * Запрашивает из БД все серверы узла с `is_auto_start = true` и отправляет команду `sync_start_servers`.
   */
  public async syncAutoStartServersForNode(nodeId: string): Promise<void> {
    try {
      let serverConfigs: any[] = [];

      if (this.db) {
        const [rows] = await this.db.query<
          Array<{
            id: string;
            config?: string | Record<string, any> | null;
            install_path?: string | null;
            mods_path?: string | null;
            game_type?: string | null;
            port?: number | null;
            rcon_port?: number | null;
            rcon_password?: string | null;
          }>
        >(
          'SELECT id, config FROM arma_servers WHERE node_id = ? AND is_auto_start = true',
          [nodeId]
        );

        if (Array.isArray(rows)) {
          serverConfigs = rows.map((row) => {
            let parsedConfig: Record<string, any> = {};
            if (typeof row.config === 'string' && row.config.trim()) {
              try {
                parsedConfig = JSON.parse(row.config);
              } catch {
                parsedConfig = {};
              }
            } else if (row.config && typeof row.config === 'object') {
              parsedConfig = row.config;
            }

            return {
              serverId: row.id,
              id: row.id,
              installPath: parsedConfig.installPath ?? row.install_path ?? '',
              modsPath: parsedConfig.modsPath ?? row.mods_path ?? '',
              gameType: parsedConfig.gameType ?? row.game_type ?? 'arma3',
              port: parsedConfig.port ?? row.port ?? 2302,
              rconPort: parsedConfig.rconPort ?? row.rcon_port ?? 2306,
              rconPassword: parsedConfig.rconPassword ?? row.rcon_password ?? '',
              ...parsedConfig,
            };
          });
        }
      } else if (typeof this.getAutoStartServers === 'function') {
        serverConfigs = await this.getAutoStartServers(nodeId);
      }

      if (serverConfigs.length > 0 && this.isNodeConnected(nodeId)) {
        await this.sendCommandToNode(nodeId, 'sync_start_servers', serverConfigs);
      }
    } catch {
      // Не прерываем работу оркестратора при ошибке автостарта отдельных серверов
    }
  }

  /**
   * Обрабатывает полученный от агента NodeResultMessage и разрешает соответствующий Promise.
   */
  private handleNodeResult(result: NodeResultMessage): void {
    const pending = this.pendingCommands.get(result.commandId);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timeoutId);
    this.pendingCommands.delete(result.commandId);
    pending.resolve(result);
  }

  private isHttpNodeAlive(nodeId: string): boolean {
    const lastSeen = this.httpNodeHeartbeats.get(nodeId.trim());
    if (!lastSeen) return false;
    return Date.now() - lastSeen <= NodeOrchestrator.HTTP_NODE_TTL_MS;
  }

  /**
   * Отправляет команду выбранному узлу (по WebSocket или через пакетную очередь HTTP API)
   * и ожидает NodeResultMessage с тем же commandId.
   */
  public sendCommandToNode<TPayload = any, TResultData = any>(
    nodeId: string,
    action: NodeCommandAction,
    payload: TPayload
  ): Promise<NodeResultMessage<TResultData>> {
    const normalizedNodeId = nodeId.trim();
    const ws = this.nodes.get(normalizedNodeId);
    const hasOpenWs = Boolean(ws && ws.readyState === WebSocket.OPEN);
    const hasHttpAlive = this.isHttpNodeAlive(normalizedNodeId);

    if (!hasOpenWs && !hasHttpAlive) {
      return Promise.reject(
        new Error(`Узел "${normalizedNodeId}" не подключен или недоступен.`)
      );
    }

    const commandId = crypto.randomUUID();
    const commandMessage: NodeCommandMessage<TPayload> = {
      type: 'command',
      commandId,
      action,
      payload,
    };

    return new Promise<NodeResultMessage<TResultData>>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingCommands.delete(commandId);
        const q = this.queuedHttpCommands.get(normalizedNodeId);
        if (q) {
          const idx = q.findIndex((c) => c.commandId === commandId);
          if (idx >= 0) q.splice(idx, 1);
        }
        reject(
          new Error(
            `Таймаут ожидания ответа (15 сек) от узла "${normalizedNodeId}" для команды "${action}" (commandId: ${commandId}).`
          )
        );
      }, this.commandTimeoutMs);

      this.pendingCommands.set(commandId, {
        commandId,
        nodeId: normalizedNodeId,
        action,
        timeoutId,
        resolve: resolve as (result: NodeResultMessage) => void,
        reject,
      });

      if (hasOpenWs && ws) {
        ws.send(JSON.stringify(commandMessage), (err) => {
          if (err) {
            if (hasHttpAlive) {
              this.enqueueHttpCommand(normalizedNodeId, commandMessage);
              return;
            }
            clearTimeout(timeoutId);
            this.pendingCommands.delete(commandId);
            reject(
              new Error(
                `Ошибка отправки команды "${action}" узлу "${normalizedNodeId}": ${err.message}`
              )
            );
          }
        });
      } else {
        this.enqueueHttpCommand(normalizedNodeId, commandMessage);
      }
    });
  }

  private enqueueHttpCommand(nodeId: string, cmd: NodeCommandMessage): void {
    const list = this.queuedHttpCommands.get(nodeId) || [];
    if (list.length >= 50) {
      list.shift();
    }
    list.push(cmd);
    this.queuedHttpCommands.set(nodeId, list);
  }

  /**
   * Запускает цикл Ping/Pong для обнаружения и очистки мертвых соединений.
   */
  private startHeartbeatMonitor(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }

    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [nid, lastSeen] of this.httpNodeHeartbeats.entries()) {
        if (now - lastSeen > NodeOrchestrator.HTTP_NODE_TTL_MS * 2) {
          this.httpNodeHeartbeats.delete(nid);
          this.queuedHttpCommands.delete(nid);
        }
      }

      for (const [nodeId, rawWs] of this.nodes.entries()) {
        const ws = rawWs as TrackedNodeWebSocket;

        if (ws.isAlive === false) {
          // Узел не ответил на предыдущий ping — принудительно разрываем соединение и удаляем из Map
          this.nodes.delete(nodeId);
          if (!this.isHttpNodeAlive(nodeId)) {
            this.rejectPendingCommandsForNode(
              nodeId,
              `Соединение с узлом "${nodeId}" потеряно (не получен pong).`
            );
          }
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          this.onNodeDisconnected?.(nodeId);
          continue;
        }

        ws.isAlive = false;
        try {
          ws.ping();
        } catch {
          this.cleanupDisconnectedSocket(ws);
        }
      }
    }, this.heartbeatIntervalMs);

    // Не блокируем завершение процесса Node.js таймером пинга
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  /**
   * Удаляет отключившийся узел из Map<string, WebSocket> и отклоняет все его незавершенные команды.
   */
  private cleanupDisconnectedSocket(ws: TrackedNodeWebSocket): void {
    const nodeId = ws.nodeId;
    if (!nodeId) {
      return;
    }

    const activeSocket = this.nodes.get(nodeId);
    if (activeSocket === ws) {
      this.nodes.delete(nodeId);
      if (!this.isHttpNodeAlive(nodeId)) {
        this.rejectPendingCommandsForNode(
          nodeId,
          `Узел "${nodeId}" отключился до завершения команды.`
        );
      }
      this.onNodeDisconnected?.(nodeId);
    }
  }

  /**
   * Отклоняет все ожидающие команды конкретного узла при разрыве связи.
   */
  private rejectPendingCommandsForNode(nodeId: string, reason: string): void {
    for (const [commandId, pending] of this.pendingCommands.entries()) {
      if (pending.nodeId === nodeId) {
        clearTimeout(pending.timeoutId);
        this.pendingCommands.delete(commandId);
        pending.reject(new Error(reason));
      }
    }
  }

  /**
   * Возвращает список идентификаторов всех подключенных в данный момент узлов (WS + HTTP API).
   */
  public getConnectedNodeIds(): string[] {
    const ids = new Set<string>();
    for (const [id, ws] of this.nodes.entries()) {
      if (ws.readyState === WebSocket.OPEN) ids.add(id);
    }
    for (const id of this.httpNodeHeartbeats.keys()) {
      if (this.isHttpNodeAlive(id)) ids.add(id);
    }
    return Array.from(ids);
  }

  /**
   * Проверяет, онлайн ли узел (по WebSocket или пакетному HTTP API).
   */
  public isNodeConnected(nodeId: string): boolean {
    const clean = nodeId.trim();
    const ws = this.nodes.get(clean);
    if (ws && ws.readyState === WebSocket.OPEN) return true;
    return this.isHttpNodeAlive(clean);
  }

  /**
   * Возвращает Map активных соединений (только для чтения).
   */
  public getNodesMap(): ReadonlyMap<string, WebSocket> {
    return this.nodes;
  }

  /**
   * Возвращает последний полученный статус телеметрии узла.
   */
  public getNodeStatus(nodeId: string): NodeStatusMessage | undefined {
    return this.nodeStatuses.get(nodeId.trim());
  }

  /**
   * Возвращает сводку всех подключенных узлов с их последней телеметрией.
   */
  public getConnectedNodesSummary(): Array<{
    nodeId: string;
    connected: boolean;
    status: NodeStatusMessage | null;
  }> {
    const allIds = new Set<string>([
      ...this.nodes.keys(),
      ...this.httpNodeHeartbeats.keys(),
      ...this.nodeStatuses.keys(),
    ]);
    return Array.from(allIds).map((nodeId) => ({
      nodeId,
      connected: this.isNodeConnected(nodeId),
      status: this.nodeStatuses.get(nodeId) ?? null,
    }));
  }

  public getSteamCmdState(nodeId: string): {
    logs: Array<{ timestamp: string; line: string; percent?: number }>;
    steamGuardPrompt: { guardType: string; line: string; timestamp: string } | null;
  } {
    const clean = nodeId.trim();
    return {
      logs: this.steamCmdLogs.get(clean) || [],
      steamGuardPrompt: this.steamGuardPrompts.get(clean) || null,
    };
  }

  public clearSteamGuardPrompt(nodeId: string): void {
    this.steamGuardPrompts.delete(nodeId.trim());
  }

  /**
   * Корректно останавливает WebSocket-сервер и очищает все таймеры и соединения.
   */
  public async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const [commandId, pending] of this.pendingCommands.entries()) {
      clearTimeout(pending.timeoutId);
      this.pendingCommands.delete(commandId);
      pending.reject(new Error('NodeOrchestrator остановлен.'));
    }

    for (const ws of this.nodes.values()) {
      try {
        ws.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    this.nodes.clear();
    this.httpNodeHeartbeats.clear();
    this.queuedHttpCommands.clear();

    return new Promise((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
