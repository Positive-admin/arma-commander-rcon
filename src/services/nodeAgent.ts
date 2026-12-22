import { exec, execFile, spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { WebSocket } from 'ws';
import {
  GAME_PROFILES,
  isNodeClusterSyncMessage,
  isNodeCommandMessage,
  type GameProfileKey,
  type NodeBatchSyncRequest,
  type NodeBatchSyncResponse,
  type NodeCommandAction,
  type NodeCommandMessage,
  type NodeEventMessage,
  type NodeRegisterMessage,
  type NodeResultMessage,
  type NodeStatusMessage,
} from '../types/node-protocol';
import { ServerWatchdog, type WatchdogServerConfig } from './serverWatchdog';
import { ModManager, type Mod as ManagedMod } from './modManager';
import { HeadlessClientManager } from './headlessClientManager';
import {
  buildCliFlagsFromFasterOptions,
  buildStartupArgsFromDetailedSettings,
  generateArmaProfileContent,
  generateBasicCfgContent,
  generateBeServerCfgContent,
  generateServerCfgContent,
  mergeModsWithCreatorDlcs,
  parseBasicCfgContent,
  parseBeServerCfgContent,
  parseProcessCmdLineArgs,
  parseServerCfgContent,
} from './serverCfgGenerator';

/**
 * Структура локального конфигурационного файла агента (например, node-agent.json)
 */
export interface NodeAgentConfig {
  nodeId: string;
  token: string;
  serverIp: string;
  port?: number;
  wsUrl?: string;
  failoverUrls?: string[];
  transport?: 'ws' | 'http' | 'auto';
}

/**
 * Результат локального обработчика команды на стороне агента
 */
export interface LocalCommandExecutionResult<TData = any> {
  success: boolean;
  message?: string;
  data?: TData;
}

/**
 * Пользовательские обработчики команд, которые можно передать извне
 * (например, сервис запуска процессов Arma или SteamCMD)
 */
export type NodeCommandHandlers = Partial<
  Record<
    NodeCommandAction,
    (payload: any) => Promise<LocalCommandExecutionResult> | LocalCommandExecutionResult
  >
>;

/**
 * Опции инициализации NodeAgent
 */
export interface NodeAgentOptions {
  /** Путь к локальному JSON-файлу конфигурации агента (по умолчанию ./node-agent.json) */
  configPath?: string;
  /** Явно переданная конфигурация (если не используется файл или для переопределения) */
  config?: Partial<NodeAgentConfig>;
  /** Внешние обработчики команд */
  handlers?: NodeCommandHandlers;
  /** Интервал отправки телеметрии в мс (по умолчанию 5000 мс — 5 секунд) */
  telemetryIntervalMs?: number;
}

/**
 * Снимок счетчиков ядер процессора для точного вычисления загрузки CPU между тиками
 */
interface CpuTickSnapshot {
  idle: number;
  total: number;
}

/**
 * Класс Удаленного Агента (NodeAgent), работающего на игровых ПК.
 * Подключается к Управляющему Серверу (Hub) по WebSocket, отправляет телеметрию
 * каждые 5 секунд, выполняет команды и поддерживает экспоненциальный реконнект (1с -> 30с).
 */
export class NodeAgent {
  public static readonly DEFAULT_PORT = 3000;
  public static readonly DEFAULT_TELEMETRY_INTERVAL_MS = 5_000; // 5 секунд
  public static readonly BASE_RECONNECT_DELAY_MS = 1_000; // 1 секунда
  public static readonly MAX_RECONNECT_DELAY_MS = 30_000; // 30 секунд

  private readonly config: NodeAgentConfig;
  private wsUrl: string;
  private readonly telemetryIntervalMs: number;
  private readonly customHandlers: NodeCommandHandlers;
  private readonly runningServersStatePath: string;

  private ws: WebSocket | null = null;
  private telemetryTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private isStoppedManually = false;
  private previousCpuSnapshot: CpuTickSnapshot | null = null;

  /** Список резервных URL кластера (Primary + Standby) для автоматического переключения */
  private failoverUrls: string[] = [];
  private activeEndpointIndex = 0;

  /** Буферы результатов команд и событий для пакетной передачи по HTTP API (/api/nodes/sync-batch) */
  private readonly pendingHttpResults: NodeResultMessage[] = [];
  private readonly pendingHttpEvents: NodeEventMessage[] = [];
  private isHttpBatchSyncInFlight = false;

  /** Последние отправленные показатели телеметрии для дельта-фильтрации (экономия трафика и ОЗУ) */
  private lastSentCpuLoad = -100;
  private lastSentRamUsage = -100;
  private lastSentActiveServersSig = '';
  private lastSentTelemetryAt = 0;

  /** Множество ID активных игровых серверов, запущенных на данном ПК */
  protected readonly activeServers = new Set<string>();

  /** Экземпляры ServerWatchdog по serverId для управления запуском и автостартом */
  protected readonly watchdogs = new Map<string, ServerWatchdog>();

  /** Экземпляры HeadlessClientManager по serverId */
  protected readonly hcManagers = new Map<string, HeadlessClientManager>();

  /** Менеджер модов и SteamCMD на стороне узла */
  protected readonly modManager = new ModManager();

  /** Запущенные процессы BEC по serverId */
  protected readonly becProcesses = new Map<string, ChildProcess>();

  /** Последний payload запуска сервера для postStopScript */
  protected readonly lastServerPayloads = new Map<string, any>();

  constructor(optionsOrConfigPath: string | NodeAgentOptions = {}) {
    const options: NodeAgentOptions =
      typeof optionsOrConfigPath === 'string'
        ? { configPath: optionsOrConfigPath }
        : optionsOrConfigPath;

    const resolvedConfigPath =
      options.configPath ?? path.resolve(process.cwd(), 'node-agent.json');
    const fileConfig = this.loadConfigFromFile(resolvedConfigPath);
    this.runningServersStatePath = path.join(
      path.dirname(resolvedConfigPath),
      '.node-running-servers.json'
    );

    const mergedConfig: NodeAgentConfig = {
      nodeId: options.config?.nodeId ?? fileConfig.nodeId ?? '',
      token: options.config?.token ?? fileConfig.token ?? '',
      serverIp: options.config?.serverIp ?? fileConfig.serverIp ?? '127.0.0.1',
      port: options.config?.port ?? fileConfig.port ?? NodeAgent.DEFAULT_PORT,
      wsUrl: options.config?.wsUrl ?? fileConfig.wsUrl,
      failoverUrls: options.config?.failoverUrls ?? fileConfig.failoverUrls ?? [],
      transport: options.config?.transport ?? fileConfig.transport ?? 'auto',
    };

    if (!mergedConfig.nodeId || !mergedConfig.token) {
      throw new Error(
        'NodeAgent: в конфигурации агента должны быть заданы nodeId и token.'
      );
    }

    this.config = mergedConfig;
    this.wsUrl =
      mergedConfig.wsUrl ||
      `ws://${mergedConfig.serverIp}:${mergedConfig.port ?? NodeAgent.DEFAULT_PORT}/ws/node`;
    this.failoverUrls = this.normalizeEndpointList([
      this.wsUrlToHttpBase(this.wsUrl),
      ...(Array.isArray(mergedConfig.failoverUrls) ? mergedConfig.failoverUrls : []),
    ]);
    this.telemetryIntervalMs =
      options.telemetryIntervalMs ?? NodeAgent.DEFAULT_TELEMETRY_INTERVAL_MS;
    this.customHandlers = options.handlers ?? {};
    this.previousCpuSnapshot = this.readCpuSnapshot();

    // Восстанавливаем привязку к уже запущенным процессам Arma 3 / Arma 2 без их перезапуска
    this.restoreRunningServersFromDisk();

    // Подписка на поток SteamCMD и запросы 2FA Steam Guard
    this.modManager.on('progress', (ev: { line?: string; percent?: number }) => {
      this.sendNodeEvent({
        event: 'steamcmd_log',
        line: ev?.line || '',
        percent: ev?.percent,
      });
    });
    this.modManager.on(
      'steam_guard_required',
      (ev: { guardType?: 'email' | 'mobile' | 'unknown'; line?: string }) => {
        this.sendNodeEvent({
          event: 'steam_guard_required',
          guardType: ev?.guardType || 'unknown',
          line: ev?.line || 'SteamCMD запросил код Steam Guard 2FA',
          message: 'Требуется код подтверждения Steam Guard',
        });
      }
    );
  }

  protected sendNodeEvent(
    partial: Omit<NodeEventMessage, 'type' | 'nodeId' | 'timestamp'>
  ): void {
    const msg: NodeEventMessage = {
      type: 'node_event',
      nodeId: this.config.nodeId,
      timestamp: new Date().toISOString(),
      ...partial,
    };
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendJson(msg);
    } else {
      if (this.pendingHttpEvents.length >= 60) {
        this.pendingHttpEvents.shift();
      }
      this.pendingHttpEvents.push(msg);
    }
  }

  /**
   * Читает локальный конфиг-файл агента (nodeId, token, serverIp).
   */
  private loadConfigFromFile(configPath: string): Partial<NodeAgentConfig> {
    try {
      if (!fs.existsSync(configPath)) {
        return {};
      }
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<NodeAgentConfig>;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  /**
   * Запускает агента и инициирует подключение к ws://<server-ip>:3000/ws/node.
   */
  public start(): void {
    this.isStoppedManually = false;
    this.connect();
  }

  /**
   * Останавливает агента, таймер телеметрии и отменяет реконнект.
   */
  public stop(): void {
    this.isStoppedManually = true;
    this.stopTelemetryLoop();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.ws) {
      try {
        this.ws.close(1000, 'NodeAgent stopped');
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  /**
   * Устанавливает WebSocket-соединение с Управляющим Сервером (Hub).
   */
  private connect(): void {
    if (this.isStoppedManually) {
      return;
    }

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      ws.on('open', () => {
        // Сбрасываем счетчик попыток экспоненциального реконнекта после успешного соединения
        this.reconnectAttempts = 0;

        // 1. Отправляем NodeRegisterMessage
        this.sendRegisterMessage();

        // 2. Запускаем сбор и отправку телеметрии каждые 5 секунд
        this.startTelemetryLoop();
      });

      ws.on('message', async (rawData) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawData.toString());
        } catch {
          return;
        }

        if (isNodeClusterSyncMessage(parsed)) {
          this.applyClusterFailoverEndpoints(parsed.primaryUrl, parsed.failoverUrls);
          return;
        }

        if (isNodeCommandMessage(parsed)) {
          await this.dispatchCommand(parsed);
        }
      });

      ws.on('close', () => {
        this.ws = null;
        this.rotateFailoverEndpoint();
        this.scheduleReconnect();
      });

      ws.on('error', () => {
        // Ошибка сокета приведет к вызову события 'close', где сработает scheduleReconnect
      });
    } catch {
      this.rotateFailoverEndpoint();
      this.scheduleReconnect();
    }
  }

  /**
   * Отправляет сообщение регистрации NodeRegisterMessage сразу после подключения.
   */
  private sendRegisterMessage(): void {
    const registerMsg: NodeRegisterMessage = {
      type: 'register',
      nodeId: this.config.nodeId,
      token: this.config.token,
    };
    this.sendJson(registerMsg);
  }

  /**
   * Запускает интервал отправки NodeStatusMessage каждые 5 секунд.
   */
  private startTelemetryLoop(): void {
    this.stopTelemetryLoop();

    // Отправляем первый срез телеметрии сразу после регистрации
    this.sendStatusTelemetry(true);

    this.telemetryTimer = setInterval(() => {
      this.sendStatusTelemetry(false);
    }, this.telemetryIntervalMs);

    if (typeof this.telemetryTimer.unref === 'function') {
      this.telemetryTimer.unref();
    }
  }

  /**
   * Останавливает интервал сбора телеметрии.
   */
  private stopTelemetryLoop(): void {
    if (this.telemetryTimer) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
  }

  /**
   * Собирает показатели CPU (os.cpus()) и RAM (os.freemem() / os.totalmem())
   * и отправляет NodeStatusMessage на Управляющий Сервер с дельта-фильтрацией.
   * Если WebSocket недоступен или выбран HTTP-режим, выполняет пакетную синхронизацию по API (/api/nodes/sync-batch).
   */
  private sendStatusTelemetry(force = false): void {
    const cpuLoad = this.calculateCpuLoadPercent();
    const ramUsage = this.calculateRamUsagePercent();
    const activeList = Array.from(this.activeServers);
    const activeSig = activeList.slice().sort().join(',');
    const now = Date.now();

    const cpuDelta = Math.abs(cpuLoad - this.lastSentCpuLoad);
    const ramDelta = Math.abs(ramUsage - this.lastSentRamUsage);
    const serversChanged = activeSig !== this.lastSentActiveServersSig;
    const keepaliveDue = now - this.lastSentTelemetryAt >= 20_000;

    if (!force && !serversChanged && cpuDelta < 1.0 && ramDelta < 1.0 && !keepaliveDue && this.pendingHttpResults.length === 0 && this.pendingHttpEvents.length === 0) {
      return;
    }

    this.lastSentCpuLoad = cpuLoad;
    this.lastSentRamUsage = ramUsage;
    this.lastSentActiveServersSig = activeSig;
    this.lastSentTelemetryAt = now;

    const statusMsg: NodeStatusMessage = {
      type: 'status',
      nodeId: this.config.nodeId,
      uptime: Math.floor(os.uptime()),
      cpuLoad,
      ramUsage,
      activeServers: activeList,
    };

    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.config.transport !== 'http') {
      this.sendJson(statusMsg);
    } else {
      void this.syncViaHttpBatchApi(statusMsg);
    }
  }

  /**
   * Вычисляет текущую загрузку процессора в процентах (0..100) на основе os.cpus().
   */
  private calculateCpuLoadPercent(): number {
    const current = this.readCpuSnapshot();
    const prev = this.previousCpuSnapshot;
    this.previousCpuSnapshot = current;

    if (!prev || current.total <= prev.total) {
      if (current.total === 0) return 0;
      const busyRatio = (current.total - current.idle) / current.total;
      return Math.round(Math.min(100, Math.max(0, busyRatio * 100)) * 10) / 10;
    }

    const totalDiff = current.total - prev.total;
    const idleDiff = current.idle - prev.idle;
    const busyPercent = ((totalDiff - idleDiff) / totalDiff) * 100;
    return Math.round(Math.min(100, Math.max(0, busyPercent)) * 10) / 10;
  }

  /**
   * Суммирует время работы всех ядер из os.cpus().
   */
  private readCpuSnapshot(): CpuTickSnapshot {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;

    for (const cpu of cpus) {
      const { user, nice, sys, idle: coreIdle, irq } = cpu.times;
      idle += coreIdle;
      total += user + nice + sys + coreIdle + irq;
    }

    return { idle, total };
  }

  /**
   * Вычисляет использование оперативной памяти в процентах (0..100) через os.freemem() и os.totalmem().
   */
  private calculateRamUsagePercent(): number {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    if (totalMem <= 0) return 0;

    const usedMem = Math.max(0, totalMem - freeMem);
    const usagePercent = (usedMem / totalMem) * 100;
    return Math.round(Math.min(100, Math.max(0, usagePercent)) * 10) / 10;
  }

  /**
   * Маршрутизирует входящую команду NodeCommandMessage на соответствующий локальный метод
   * и отправляет обратно NodeResultMessage с тем же commandId.
   */
  private async dispatchCommand(command: NodeCommandMessage): Promise<void> {
    const { commandId, action, payload } = command;
    let executionResult: LocalCommandExecutionResult;

    try {
      const customHandler = this.customHandlers[action];
      if (customHandler) {
        executionResult = await customHandler(payload);
      } else {
        switch (action) {
          case 'start_server':
            executionResult = await this.handleStartServer(payload);
            break;
          case 'stop_server':
            executionResult = await this.handleStopServer(payload);
            break;
          case 'restart_server':
            executionResult = await this.handleRestartServer(payload);
            break;
          case 'validate_paths':
            executionResult = await this.handleValidatePaths(payload);
            break;
          case 'update_mods':
            executionResult = await this.handleUpdateMods(payload);
            break;
          case 'update_game':
            executionResult = await this.handleUpdateGame(payload);
            break;
          case 'check_game_updates':
            executionResult = await this.handleCheckGameUpdates(payload);
            break;
          case 'check_mods_updates':
            executionResult = await this.handleCheckModsUpdates(payload);
            break;
          case 'apply_server_cfg':
            executionResult = await this.handleApplyServerCfg(payload);
            break;
          case 'read_server_cfg':
            executionResult = await this.handleReadServerCfg(payload);
            break;
          case 'scan_missions':
            executionResult = await this.handleScanMissions(payload);
            break;
          case 'scan_rpt_logs':
            executionResult = await this.handleScanRptLogs(payload);
            break;
          case 'read_rpt_log':
            executionResult = await this.handleReadRptLog(payload);
            break;
          case 'delete_log_file':
            executionResult = await this.handleDeleteLogFile(payload);
            break;
          case 'collect_crash_dumps':
            executionResult = await this.handleCollectCrashDumps(payload);
            break;
          case 'scan_local_mods':
            executionResult = await this.handleScanLocalMods(payload);
            break;
          case 'sync_keys_strict':
            executionResult = await this.handleSyncKeysStrict(payload);
            break;
          case 'inspect_workshop':
            executionResult = await this.handleInspectWorkshop(payload);
            break;
          case 'purge_mod_cache':
            executionResult = await this.handlePurgeModCache(payload);
            break;
          case 'check_environment':
            executionResult = await this.handleCheckEnvironment(payload);
            break;
          case 'configure_firewall':
            executionResult = await this.handleConfigureFirewall(payload);
            break;
          case 'submit_steam_guard':
            executionResult = await this.handleSubmitSteamGuard(payload);
            break;
          case 'start_hc':
            executionResult = await this.handleStartHc(payload);
            break;
          case 'sync_start_servers':
            executionResult = await this.handleSyncStartServers(payload);
            break;
          case 'scan_be_filter_logs':
            executionResult = await this.handleScanBeFilterLogs(payload);
            break;
          default:
            executionResult = {
              success: false,
              message: `Неизвестное действие команды: ${String(action)}`,
            };
        }
      }
    } catch (err: any) {
      executionResult = {
        success: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    const resultMessage: NodeResultMessage = {
      type: 'result',
      commandId,
      success: executionResult.success,
      message: executionResult.message,
      data: executionResult.data,
    };

    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.config.transport !== 'http') {
      this.sendJson(resultMessage);
    } else {
      if (this.pendingHttpResults.length >= 50) {
        this.pendingHttpResults.shift();
      }
      this.pendingHttpResults.push(resultMessage);
    }
  }

  /**
   * Локальный обработчик автостарта и синхронизации серверов (sync_start_servers).
   * Проходит по массиву конфигураций серверов и для каждого вызывает ServerWatchdog.start(),
   * если сервер еще не запущен.
   */
  protected async handleSyncStartServers(
    payload: any
  ): Promise<LocalCommandExecutionResult> {
    const serverConfigs: any[] = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.servers)
      ? payload.servers
      : [];

    const startedIds: string[] = [];
    const skippedAlreadyRunningIds: string[] = [];

    for (const rawCfg of serverConfigs) {
      const serverId = String(rawCfg?.serverId ?? rawCfg?.id ?? '').trim();
      if (!serverId) continue;

      const existingWatchdog = this.watchdogs.get(serverId);
      const isAlreadyRunning =
        this.activeServers.has(serverId) &&
        existingWatchdog !== undefined &&
        existingWatchdog.getStatus().state !== 'stopped';

      if (isAlreadyRunning) {
        skippedAlreadyRunningIds.push(serverId);
        continue;
      }

      const watchdog = existingWatchdog ?? this.createTrackedWatchdog(serverId);
      this.watchdogs.set(serverId, watchdog);

      const mergedExtraArgs = Array.from(
        new Set([
          ...(Array.isArray(rawCfg?.extraArgs) ? rawCfg.extraArgs : []),
          ...(rawCfg?.detailedSettings
            ? buildStartupArgsFromDetailedSettings(rawCfg.detailedSettings, rawCfg?.ip)
            : []),
          ...buildCliFlagsFromFasterOptions(
            rawCfg?.cliFlags,
            rawCfg?.difficultySettings?.profileName
          ),
        ])
      );

      const effectiveMods = mergeModsWithCreatorDlcs(
        Array.isArray(rawCfg?.mods) ? rawCfg.mods : [],
        rawCfg?.creatorDlcs
      );

      const watchdogConfig: WatchdogServerConfig = {
        serverId,
        installPath: String(rawCfg?.installPath ?? rawCfg?.install_path ?? ''),
        gameType: (rawCfg?.gameType === 'arma2oa' || rawCfg?.game_type === 'arma2oa'
          ? 'arma2oa'
          : 'arma3') as GameProfileKey,
        port: Number(rawCfg?.port) || 2302,
        queryPort: rawCfg?.queryPort ? Number(rawCfg.queryPort) : undefined,
        rconPort: Number(rawCfg?.rconPort ?? rawCfg?.rcon_port) || 2306,
        rconPassword: String(
          rawCfg?.detailedSettings?.rconPassword ||
            rawCfg?.rconPassword ||
            rawCfg?.rcon_password ||
            ''
        ),
        configFile: rawCfg?.configFile || undefined,
        basicCfgFile: rawCfg?.basicCfgFile || undefined,
        profilesPath: rawCfg?.profilesPath || undefined,
        bePath: rawCfg?.bePath || undefined,
        mods: effectiveMods,
        serverMods: rawCfg?.serverMods ?? [],
        extraArgs: mergedExtraArgs,
        processPriority: rawCfg?.processPriority,
        cpuAffinity: rawCfg?.serverCpuAffinity,
      };

      if (watchdogConfig.installPath) {
        if (rawCfg?.detailedSettings && rawCfg.detailedSettings.manageCfgs !== false) {
          this.writeServerConfigFiles(rawCfg);
        }
        this.lastServerPayloads.set(serverId, rawCfg);
        await this.runOptionalHookScript(rawCfg?.scheduler?.preStartScript, watchdogConfig.installPath);
        await watchdog.start(watchdogConfig);
        this.maybeStartBec(serverId, rawCfg);
      }

      this.activeServers.add(serverId);
      startedIds.push(serverId);
    }

    this.saveRunningServersState();
    return {
      success: true,
      message: `Синхронизация автостарта завершена: запущено ${startedIds.length}, уже работало ${skippedAlreadyRunningIds.length}.`,
      data: {
        startedIds,
        skippedAlreadyRunningIds,
        activeServers: Array.from(this.activeServers),
      },
    };
  }

  /**
   * Записывает server.cfg, basic.cfg, <Profile>.Arma3Profile и BEServer_x64.cfg / BEServer.cfg на диск узла.
   * Поддерживает Raw-переопределения текста конфигов.
   */
  protected writeServerConfigFiles(payload: any): {
    writtenFiles: string[];
    skippedReason?: string;
  } {
    const installPath = String(payload?.installPath ?? payload?.install_path ?? '').trim();
    const detailed = payload?.detailedSettings;
    const rawOverrides = payload?.rawOverrides;
    if (!installPath || !detailed || typeof detailed !== 'object') {
      return { writtenFiles: [], skippedReason: 'Отсутствует installPath или detailedSettings.' };
    }
    if (detailed.manageCfgs === false) {
      return { writtenFiles: [], skippedReason: 'Опция Manage Cfgs выключена.' };
    }
    if (!fs.existsSync(installPath)) {
      return { writtenFiles: [], skippedReason: `Директория ${installPath} не существует.` };
    }

    const writtenFiles: string[] = [];
    const cfgRel = String(payload?.configFile || 'server.cfg').trim();
    const serverCfgPath = path.isAbsolute(cfgRel) ? cfgRel : path.join(installPath, cfgRel);
    fs.mkdirSync(path.dirname(serverCfgPath), { recursive: true });
    const serverCfgBody =
      rawOverrides?.useRawServerCfg && typeof rawOverrides?.serverCfgText === 'string' && rawOverrides.serverCfgText.trim()
        ? rawOverrides.serverCfgText
        : generateServerCfgContent(detailed, payload?.missions);
    fs.writeFileSync(serverCfgPath, serverCfgBody, 'utf8');
    writtenFiles.push(serverCfgPath);

    if (
      (payload?.basicCfgSettings && typeof payload.basicCfgSettings === 'object') ||
      (rawOverrides?.useRawBasicCfg && rawOverrides?.basicCfgText)
    ) {
      const basicRel = String(payload?.basicCfgFile || 'basic.cfg').trim();
      const basicCfgPath = path.isAbsolute(basicRel)
        ? basicRel
        : path.join(installPath, basicRel);
      fs.mkdirSync(path.dirname(basicCfgPath), { recursive: true });
      const basicCfgBody =
        rawOverrides?.useRawBasicCfg && typeof rawOverrides?.basicCfgText === 'string' && rawOverrides.basicCfgText.trim()
          ? rawOverrides.basicCfgText
          : generateBasicCfgContent(payload.basicCfgSettings);
      fs.writeFileSync(basicCfgPath, basicCfgBody, 'utf8');
      writtenFiles.push(basicCfgPath);
    }

    if (
      (payload?.difficultySettings && typeof payload.difficultySettings === 'object') ||
      (rawOverrides?.useRawProfileCfg && rawOverrides?.profileCfgText)
    ) {
      const profileName = String(payload?.difficultySettings?.profileName || 'Arma3Server').trim();
      const profilesRel = String(payload?.profilesPath || 'profiles').trim();
      const profilesRoot = path.isAbsolute(profilesRel)
        ? profilesRel
        : path.join(installPath, profilesRel);
      const profileFilePath = path.join(
        profilesRoot,
        'Users',
        profileName,
        `${profileName}.Arma3Profile`
      );
      fs.mkdirSync(path.dirname(profileFilePath), { recursive: true });
      const profileBody =
        rawOverrides?.useRawProfileCfg && typeof rawOverrides?.profileCfgText === 'string' && rawOverrides.profileCfgText.trim()
          ? rawOverrides.profileCfgText
          : generateArmaProfileContent(payload.difficultySettings);
      fs.writeFileSync(profileFilePath, profileBody, 'utf8');
      writtenFiles.push(profileFilePath);
    }

    const gameType = (payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3') as GameProfileKey;
    const beRel = String(payload?.bePath || 'battleye').trim();
    const beDir = path.isAbsolute(beRel) ? beRel : path.join(installPath, beRel);
    const rconPassword = String(detailed.rconPassword || payload?.rconPassword || '').trim();
    const rconPort = Number(payload?.rconPort) || 2306;
    const bindIp = detailed.serverRconIpBinding && payload?.ip ? String(payload.ip).trim() : undefined;

    if (rconPassword || rconPort) {
      fs.mkdirSync(beDir, { recursive: true });
      const beFileName = gameType === 'arma2oa' ? 'BEServer.cfg' : 'BEServer_x64.cfg';
      const beFilePath = path.join(beDir, beFileName);
      fs.writeFileSync(
        beFilePath,
        generateBeServerCfgContent({ rconPassword, rconPort, rconIp: bindIp }),
        'utf8'
      );
      writtenFiles.push(beFilePath);
    }

    if (detailed.useServerStartupParamsFile) {
      const startupArgs = [
        ...buildStartupArgsFromDetailedSettings(detailed, payload?.ip),
        ...buildCliFlagsFromFasterOptions(
          payload?.cliFlags,
          payload?.difficultySettings?.profileName
        ),
      ];
      const safeServerId = String(payload?.serverId || payload?.id || '')
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '_');
      const paramsFilename = safeServerId
        ? `server_startup_params_${safeServerId}.txt`
        : 'server_startup_params.txt';
      const paramsPath = path.join(installPath, paramsFilename);
      fs.writeFileSync(paramsPath, `${Array.from(new Set(startupArgs)).join('\n')}\n`, 'utf8');
      writtenFiles.push(paramsPath);
    }

    return { writtenFiles };
  }

  /**
   * Локальный обработчик генерации и записи конфигов (apply_server_cfg).
   */
  protected async handleApplyServerCfg(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? payload?.install_path ?? '').trim();
    if (!installPath) {
      return {
        success: false,
        message: 'Не указан installPath для записи server.cfg и конфигов BattlEye.',
      };
    }

    if (!fs.existsSync(installPath)) {
      return {
        success: false,
        message: `Папка сервера "${installPath}" не найдена на узле ${this.config.nodeId}.`,
      };
    }

    const res = this.writeServerConfigFiles(payload);
    if (res.skippedReason) {
      return {
        success: true,
        message: `Запись конфигов пропущена: ${res.skippedReason}`,
        data: res,
      };
    }

    return {
      success: true,
      message: `Конфигурационные файлы (server.cfg / basic.cfg / .Arma3Profile / BattlEye) записаны на узле ${this.config.nodeId}: ${res.writtenFiles.length}.`,
      data: res,
    };
  }

  /**
   * Ищет запущенные процессы Arma Server (arma3server_x64.exe / arma3server.exe / arma2oaserver.exe) на узле.
   */
  protected async detectRunningArmaProcesses(): Promise<
    Array<{ pid: number; name: string; exePath: string; commandLine: string }>
  > {
    if (process.platform === 'win32') {
      const psCmd =
        "Get-CimInstance Win32_Process -Filter \"Name LIKE 'arma%server%.exe'\" | Select-Object ProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
      return await new Promise((resolve) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd],
          { windowsHide: true, timeout: 6000 },
          (err, stdout) => {
            if (err || !stdout || !stdout.trim()) return resolve([]);
            try {
              const parsed = JSON.parse(stdout.trim());
              const arr = Array.isArray(parsed) ? parsed : [parsed];
              resolve(
                arr
                  .filter((p) => p && Number(p.ProcessId) > 0)
                  .map((p) => ({
                    pid: Number(p.ProcessId),
                    name: String(p.Name || ''),
                    exePath: String(p.ExecutablePath || ''),
                    commandLine: String(p.CommandLine || ''),
                  }))
              );
            } catch {
              resolve([]);
            }
          }
        );
      });
    }

    const out: Array<{ pid: number; name: string; exePath: string; commandLine: string }> = [];
    try {
      const entries = fs.readdirSync('/proc', { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        const pid = Number(entry.name);
        try {
          const cmdRaw = fs.readFileSync(`/proc/${entry.name}/cmdline`);
          const cmdLine = cmdRaw.toString('utf8').replace(/\0+/g, ' ').trim();
          if (!/arma(?:3|2oa)server/i.test(cmdLine)) continue;
          let exePath = '';
          try {
            exePath = fs.readlinkSync(`/proc/${entry.name}/exe`);
          } catch {}
          out.push({
            pid,
            name: path.basename(exePath || cmdLine.split(' ')[0] || 'arma3server'),
            exePath,
            commandLine: cmdLine,
          });
        } catch {
          // ignore gone/restricted proc
        }
      }
    } catch {
      // ignore if /proc unavailable
    }
    return out;
  }

  /**
   * Читает конфигурацию уже работающего или настроенного Arma-сервера с диска ноды:
   * server.cfg, basic.cfg, BEServer_x64.cfg / BEServer.cfg и параметры командной строки запущенного процесса.
   */
  protected async handleReadServerCfg(payload: any): Promise<LocalCommandExecutionResult> {
    let installPath = String(payload?.installPath ?? payload?.install_path ?? '').trim();
    const serverId = String(payload?.serverId ?? payload?.id ?? '').trim();
    const gameType = (payload?.gameType === 'arma2oa' || payload?.game_type === 'arma2oa'
      ? 'arma2oa'
      : 'arma3') as GameProfileKey;

    const runningProcs = await this.detectRunningArmaProcesses();
    const normInstall = installPath.replace(/[\\/]+$/, '').toLowerCase();
    const targetPort = Number(payload?.port) || 0;

    let matchedProc =
      runningProcs.find((p) => {
        if (normInstall && p.exePath) {
          const procDir = path.dirname(p.exePath).replace(/[\\/]+$/, '').toLowerCase();
          if (procDir === normInstall) return true;
        }
        if (targetPort && p.commandLine.toLowerCase().includes(`-port=${targetPort}`)) {
          return true;
        }
        return false;
      }) ||
      (!installPath && runningProcs.length === 1 ? runningProcs[0] : undefined);

    if (!installPath && matchedProc?.exePath) {
      installPath = path.dirname(matchedProc.exePath);
    }

    if (!installPath || !fs.existsSync(installPath)) {
      return {
        success: false,
        message: installPath
          ? `Папка сервера "${installPath}" не найдена на узле ${this.config.nodeId}.`
          : 'Не указан путь к папке сервера и не найдено запущенных процессов Arma Server.',
      };
    }

    const parsedCli = matchedProc?.commandLine
      ? parseProcessCmdLineArgs(matchedProc.commandLine)
      : null;

    const configRel = String(parsedCli?.configFile || payload?.configFile || 'server.cfg').trim();
    const basicRel = String(parsedCli?.basicCfgFile || payload?.basicCfgFile || 'basic.cfg').trim();
    const profilesRel = String(parsedCli?.profilesPath || payload?.profilesPath || 'profiles').trim();
    const beRel = String(parsedCli?.bePath || payload?.bePath || 'battleye').trim();

    const resolveOnInstall = (rel: string) =>
      path.isAbsolute(rel) ? rel : path.join(installPath, rel);

    const readFiles: string[] = [];
    const serverCfgCandidates = [
      resolveOnInstall(configRel),
      path.join(installPath, 'server.cfg'),
      path.join(installPath, 'cfg', 'server.cfg'),
      path.join(installPath, 'config', 'server.cfg'),
    ];
    const serverCfgPath = serverCfgCandidates.find((p) => fs.existsSync(p)) || '';
    let rawServerCfgText = '';
    let parsedServerCfg: ReturnType<typeof parseServerCfgContent> = {
      detailedPartial: {},
      missions: [],
    };
    if (serverCfgPath) {
      rawServerCfgText = fs.readFileSync(serverCfgPath, 'utf8');
      parsedServerCfg = parseServerCfgContent(rawServerCfgText);
      readFiles.push(serverCfgPath);
    }

    const basicCfgCandidates = [
      resolveOnInstall(basicRel),
      path.join(installPath, 'basic.cfg'),
      path.join(installPath, 'cfg', 'basic.cfg'),
    ];
    const basicCfgPath = basicCfgCandidates.find((p) => fs.existsSync(p)) || '';
    let rawBasicCfgText = '';
    let parsedBasicCfg: ReturnType<typeof parseBasicCfgContent> = {};
    if (basicCfgPath) {
      rawBasicCfgText = fs.readFileSync(basicCfgPath, 'utf8');
      parsedBasicCfg = parseBasicCfgContent(rawBasicCfgText);
      readFiles.push(basicCfgPath);
    }

    const profilesDir = resolveOnInstall(profilesRel);
    const beCandidates = [
      path.join(resolveOnInstall(beRel), 'BEServer_x64.cfg'),
      path.join(resolveOnInstall(beRel), 'BEServer.cfg'),
      path.join(profilesDir, 'BattlEye', 'BEServer_x64.cfg'),
      path.join(profilesDir, 'BattlEye', 'BEServer.cfg'),
      path.join(installPath, 'battleye', 'BEServer_x64.cfg'),
      path.join(installPath, 'battleye', 'BEServer.cfg'),
    ];
    const beCfgPath = beCandidates.find((p) => fs.existsSync(p)) || '';
    let parsedBe: ReturnType<typeof parseBeServerCfgContent> = {};
    if (beCfgPath) {
      parsedBe = parseBeServerCfgContent(fs.readFileSync(beCfgPath, 'utf8'));
      readFiles.push(beCfgPath);
    }

    if (readFiles.length === 0 && !matchedProc) {
      return {
        success: false,
        message: `В папке "${installPath}" не найдены файлы server.cfg / basic.cfg / BEServer*.cfg.`,
        data: { installPath, readFiles: [] },
      };
    }

    const port = parsedCli?.port ?? (targetPort || 2302);
    const rconPort = parsedBe.rconPort ?? (Number(payload?.rconPort) || port + 4);
    const rconPassword = parsedBe.rconPassword ?? '';

    const detailedPartial = {
      ...parsedServerCfg.detailedPartial,
      ...(rconPassword ? { rconPassword } : {}),
      ...(parsedCli?.mods ? { loadMods: parsedCli.mods.join('; ') } : {}),
      ...(parsedCli?.serverMods ? { loadServerMods: parsedCli.serverMods.join('; ') } : {}),
      ...(parsedCli?.startMissionImmediately !== undefined
        ? { startMissionImmediately: parsedCli.startMissionImmediately }
        : {}),
      ...(parsedCli?.skipLobby !== undefined ? { skipLobby: parsedCli.skipLobby } : {}),
      ...(parsedCli?.ignoreMissionLoadErrors !== undefined
        ? { ignoreMissionLoadErrors: parsedCli.ignoreMissionLoadErrors }
        : {}),
      ...(parsedCli?.fpsLimit !== undefined ? { serverFpsLimit: parsedCli.fpsLimit } : {}),
      ...(parsedCli?.extraArgs && parsedCli.extraArgs.length > 0
        ? { additionalServerStartupParams: parsedCli.extraArgs.join(' ') }
        : {}),
    };

    // Если обнаружен уже работающий процесс Arma Server, подключаем Watchdog без перезапуска
    if (matchedProc && serverId) {
      const existingWd = this.watchdogs.get(serverId);
      if (!existingWd || existingWd.getStatus().state === 'stopped') {
        const wd = existingWd ?? this.createTrackedWatchdog(serverId);
        if (
          wd.attachExistingPid(matchedProc.pid, {
            serverId,
            installPath,
            gameType,
            port,
            rconPort,
            rconPassword,
            configFile: serverCfgPath ? path.relative(installPath, serverCfgPath) || configRel : configRel,
            basicCfgFile: basicCfgPath ? path.relative(installPath, basicCfgPath) || basicRel : basicRel,
            profilesPath: profilesRel,
            bePath: beCfgPath ? path.dirname(beCfgPath) : beRel,
          })
        ) {
          this.watchdogs.set(serverId, wd);
          this.activeServers.add(serverId);
          this.saveRunningServersState();
        }
      }
    }

    return {
      success: true,
      message: `Считано файлов конфигурации: ${readFiles.length}${
        matchedProc ? ` (обнаружен запущенный процесс PID ${matchedProc.pid})` : ''
      }.`,
      data: {
        installPath,
        gameType:
          matchedProc?.name.toLowerCase().includes('arma2oa') || gameType === 'arma2oa'
            ? 'arma2oa'
            : 'arma3',
        configFile: serverCfgPath
          ? path.relative(installPath, serverCfgPath) || configRel
          : configRel,
        basicCfgFile: basicCfgPath
          ? path.relative(installPath, basicCfgPath) || basicRel
          : basicRel,
        profilesPath: profilesRel,
        bePath: beCfgPath
          ? path.isAbsolute(beCfgPath) && beCfgPath.toLowerCase().startsWith(installPath.toLowerCase())
            ? path.relative(installPath, path.dirname(beCfgPath)) || beRel
            : path.dirname(beCfgPath)
          : beRel,
        port,
        queryPort: port + 1,
        rconPort,
        rconPassword,
        maxPlayers: parsedServerCfg.maxPlayers,
        mods: parsedCli?.mods || [],
        serverMods: parsedCli?.serverMods || [],
        extraArgs: parsedCli?.extraArgs || [],
        detailedSettings: detailedPartial,
        basicCfgSettings: parsedBasicCfg,
        missions: parsedServerCfg.missions,
        cliFlags: parsedCli?.cliPartial || {},
        rawServerCfgText,
        rawBasicCfgText,
        readFiles,
        processDetected: matchedProc || null,
      },
    };
  }

  /**
   * Сканирует папку mpmissions на узле и возвращает список PBO / папок миссий (FASTER Missions Scanner).
   */
  protected async handleScanMissions(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    if (!installPath || !fs.existsSync(installPath)) {
      return {
        success: false,
        message: `Папка сервера "${installPath}" не найдена на узле ${this.config.nodeId}.`,
      };
    }

    const mpmissionsDir = path.join(installPath, 'mpmissions');
    if (!fs.existsSync(mpmissionsDir)) {
      return {
        success: true,
        message: 'Папка mpmissions пуста или еще не создана.',
        data: { mpmissionsDir, missions: [] },
      };
    }

    const entries = fs.readdirSync(mpmissionsDir, { withFileTypes: true });
    const missions: Array<{
      template: string;
      fileName: string;
      map: string;
      sizeBytes: number;
      updatedAt: string;
    }> = [];

    for (const entry of entries) {
      const fullPath = path.join(mpmissionsDir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.pbo')) {
        const template = entry.name.slice(0, -4);
        const parts = template.split('.');
        const map = parts.length > 1 ? parts[parts.length - 1] : 'Unknown';
        const stat = fs.statSync(fullPath);
        missions.push({
          template,
          fileName: entry.name,
          map,
          sizeBytes: stat.size,
          updatedAt: stat.mtime.toISOString(),
        });
      } else if (entry.isDirectory() && fs.existsSync(path.join(fullPath, 'mission.sqm'))) {
        const parts = entry.name.split('.');
        const map = parts.length > 1 ? parts[parts.length - 1] : 'Unknown';
        const stat = fs.statSync(fullPath);
        missions.push({
          template: entry.name,
          fileName: entry.name,
          map,
          sizeBytes: 0,
          updatedAt: stat.mtime.toISOString(),
        });
      }
    }

    missions.sort((a, b) => a.template.localeCompare(b.template));
    return {
      success: true,
      message: `Найдено миссий в mpmissions: ${missions.length}`,
      data: { mpmissionsDir, missions },
    };
  }

  /**
   * Сканирует RPT-логи и console-логи в директории профилей сервера (FASTER Logs).
   */
  protected async handleScanRptLogs(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const profilesRel = String(payload?.profilesPath || 'profiles').trim();
    const baseDir = path.isAbsolute(profilesRel)
      ? profilesRel
      : installPath
      ? path.join(installPath, profilesRel)
      : '';

    if (!baseDir || !fs.existsSync(baseDir)) {
      return {
        success: false,
        message: `Директория профилей/логов "${baseDir || profilesRel}" не найдена на узле ${this.config.nodeId}.`,
        data: { files: [] },
      };
    }

    const files: Array<{ name: string; fullPath: string; sizeBytes: number; updatedAt: string }> = [];
    const scanDir = (dir: string, depth: number) => {
      if (depth > 2) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isFile() && /\.(rpt|log)$/i.test(entry.name)) {
          const stat = fs.statSync(full);
          files.push({
            name: path.relative(baseDir, full),
            fullPath: full,
            sizeBytes: stat.size,
            updatedAt: stat.mtime.toISOString(),
          });
        } else if (entry.isDirectory()) {
          scanDir(full, depth + 1);
        }
      }
    };

    try {
      scanDir(baseDir, 0);
    } catch {
      // ignore permission warnings
    }

    files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      success: true,
      message: `Найдено файлов RPT/логов: ${files.length}`,
      data: { baseDir, files: files.slice(0, 50) },
    };
  }

  /**
   * Эффективное чтение последних строк лог-файла с ограничением по памяти (не более maxBytes с конца файла).
   * Исключает скачки ОЗУ при чтении больших RPT-логов Arma 3 (100+ МБ).
   */
  protected readFileTailBounded(
    filePath: string,
    tailLines: number,
    maxBytes = 131_072
  ): { lines: string[]; totalBytes: number; truncatedByBytes: boolean } {
    const stat = fs.statSync(filePath);
    const totalBytes = stat.size;
    if (totalBytes <= 0) {
      return { lines: [], totalBytes: 0, truncatedByBytes: false };
    }

    const bytesToRead = Math.min(totalBytes, maxBytes);
    const startOffset = Math.max(0, totalBytes - bytesToRead);
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const fd = fs.openSync(filePath, 'r');
    try {
      fs.readSync(fd, buffer, 0, bytesToRead, startOffset);
    } finally {
      fs.closeSync(fd);
    }

    const raw = buffer.toString('utf8');
    const allLines = raw.split(/\r?\n/);
    if (startOffset > 0 && allLines.length > 1) {
      allLines.shift(); // отбрасываем неполную первую строку при чтении с середины файла
    }
    return {
      lines: allLines.slice(-tailLines),
      totalBytes,
      truncatedByBytes: startOffset > 0,
    };
  }

  /**
   * Читает последние N строк выбранного RPT/лог-файла на ноде (bounded tail 128 KB).
   */
  protected async handleReadRptLog(payload: any): Promise<LocalCommandExecutionResult> {
    const filePath = String(payload?.filePath ?? '').trim();
    const tailLines = Math.min(2000, Math.max(50, Number(payload?.tailLines) || 400));

    if (!filePath || !fs.existsSync(filePath)) {
      return {
        success: false,
        message: `Файл лога "${filePath}" не найден на узле ${this.config.nodeId}.`,
      };
    }

    const { lines: sliced, totalBytes } = this.readFileTailBounded(filePath, tailLines);
    return {
      success: true,
      message: `Прочитано строк лога: ${sliced.length} (${Math.round(totalBytes / 1024)} КБ).`,
      data: {
        filePath,
        totalLines: sliced.length,
        sizeBytes: totalBytes,
        content: sliced.join('\n'),
      },
    };
  }

  /**
   * Сканирует папку BattlEye (-bepath=) на ноде (scripts.log, remoteexec.log, createvehicle.log, bans.txt и т.д.)
   * и при передаче filePath возвращает последние строки выбранного файла (bounded tail 128 KB).
   */
  protected async handleScanBeFilterLogs(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const beRel = String(payload?.bePath || 'battleye').trim();
    const filePath = String(payload?.filePath ?? '').trim();
    const tailLines = Math.min(2000, Math.max(50, Number(payload?.tailLines) || 500));

    if (filePath) {
      if (!fs.existsSync(filePath)) {
        return {
          success: false,
          message: `Файл BattlEye "${filePath}" не найден на узле ${this.config.nodeId}.`,
        };
      }
      const { lines: sliced, totalBytes } = this.readFileTailBounded(filePath, tailLines);
      return {
        success: true,
        message: `Прочитано строк фильтра BattlEye: ${sliced.length} (${Math.round(totalBytes / 1024)} КБ).`,
        data: {
          filePath,
          totalLines: sliced.length,
          sizeBytes: totalBytes,
          content: sliced.join('\n'),
        },
      };
    }

    const baseDir = path.isAbsolute(beRel)
      ? beRel
      : installPath
      ? path.join(installPath, beRel)
      : '';

    if (!baseDir || !fs.existsSync(baseDir)) {
      return {
        success: false,
        message: `Директория BattlEye "${baseDir || beRel}" не найдена на узле ${this.config.nodeId}.`,
        data: { baseDir, files: [] },
      };
    }

    const files: Array<{ name: string; fullPath: string; sizeBytes: number; updatedAt: string }> = [];
    try {
      for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (!/\.(log|txt)$/i.test(entry.name)) continue;
        if (/^BEServer.*\.cfg$/i.test(entry.name)) continue;
        const full = path.join(baseDir, entry.name);
        const stat = fs.statSync(full);
        files.push({
          name: entry.name,
          fullPath: full,
          sizeBytes: stat.size,
          updatedAt: stat.mtime.toISOString(),
        });
      }
    } catch {
      // ignore permission warnings
    }

    files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return {
      success: true,
      message: `Найдено файлов фильтров/банов BattlEye: ${files.length}`,
      data: { baseDir, files },
    };
  }

  protected createTrackedWatchdog(serverId: string): ServerWatchdog {
    const wd = new ServerWatchdog();
    wd.on('crash', (info: { code?: number | null; signal?: string | null }) => {
      this.sendNodeEvent({
        event: 'server_crash',
        serverId,
        message: `Сервер ${serverId} упал (code=${String(info?.code)}, signal=${String(info?.signal)}). Watchdog выполняет перезапуск.`,
      });
    });
    return wd;
  }

  protected async runOptionalHookScript(scriptCmd: string | undefined, cwd: string): Promise<void> {
    const clean = String(scriptCmd || '').trim();
    if (!clean) return;
    await new Promise<void>((resolve) => {
      exec(clean, { cwd: cwd || process.cwd(), timeout: 30_000, windowsHide: true }, () => resolve());
    });
  }

  protected maybeStartBec(serverId: string, payload: any): void {
    const becEnabled = Boolean(payload?.scheduler?.becEnabled);
    const becPath = String(payload?.scheduler?.becPath || '').trim();
    if (!becEnabled || !becPath || !fs.existsSync(becPath)) return;

    this.stopBec(serverId);
    try {
      const child = spawn(becPath, ['--dsc'], {
        cwd: path.dirname(becPath),
        windowsHide: true,
        stdio: 'ignore',
      });
      this.becProcesses.set(serverId, child);
    } catch {
      // ignore BEC launch error
    }
  }

  protected stopBec(serverId: string): void {
    const child = this.becProcesses.get(serverId);
    if (!child) return;
    this.becProcesses.delete(serverId);
    try {
      if (child.pid && process.platform === 'win32') {
        execFile('taskkill', ['/pid', String(child.pid), '/f'], () => undefined);
      } else {
        child.kill();
      }
    } catch {
      // ignore
    }
  }

  /**
   * Удаляет RPT/лог/краш-дамп файл с узла.
   */
  protected async handleDeleteLogFile(payload: any): Promise<LocalCommandExecutionResult> {
    const filePath = String(payload?.filePath ?? '').trim();
    if (!filePath || !/\.(rpt|log|mdmp|bidmp)$/i.test(filePath)) {
      return {
        success: false,
        message: 'Разрешено удаление только файлов логов (.rpt, .log, .mdmp, .bidmp).',
      };
    }
    if (!fs.existsSync(filePath)) {
      return { success: false, message: `Файл "${filePath}" уже отсутствует.` };
    }
    fs.unlinkSync(filePath);
    return {
      success: true,
      message: `Файл "${path.basename(filePath)}" удален с узла.`,
      data: { deleted: filePath },
    };
  }

  /**
   * Ищет и возвращает краш-дампы (.mdmp, .bidmp) и последний .rpt для скачивания.
   */
  protected async handleCollectCrashDumps(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const profilesRel = String(payload?.profilesPath || 'profiles').trim();
    const baseDir = path.isAbsolute(profilesRel)
      ? profilesRel
      : installPath
      ? path.join(installPath, profilesRel)
      : '';

    const searchDirs = [baseDir, installPath].filter((d) => Boolean(d && fs.existsSync(d)));
    if (searchDirs.length === 0) {
      return { success: false, message: 'Папки профилей/сервера не найдены на узле.' };
    }

    const found: Array<{
      name: string;
      fullPath: string;
      ext: string;
      sizeBytes: number;
      updatedAt: string;
      contentBase64?: string;
    }> = [];
    const seen = new Set<string>();

    const walk = (dir: string, depth: number) => {
      if (depth > 2) return;
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isFile() && /\.(mdmp|bidmp|rpt)$/i.test(entry.name)) {
            if (seen.has(full)) continue;
            seen.add(full);
            const stat = fs.statSync(full);
            found.push({
              name: entry.name,
              fullPath: full,
              ext: path.extname(entry.name).toLowerCase(),
              sizeBytes: stat.size,
              updatedAt: stat.mtime.toISOString(),
            });
          } else if (entry.isDirectory()) {
            walk(full, depth + 1);
          }
        }
      } catch {
        // ignore
      }
    };

    for (const dir of searchDirs) walk(dir, 0);
    found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const targetPath = String(payload?.filePath || '').trim();
    if (targetPath && fs.existsSync(targetPath)) {
      const stat = fs.statSync(targetPath);
      if (stat.size > 8 * 1024 * 1024) {
        return {
          success: false,
          message: `Файл слишком велик для передачи через WS (${Math.round(stat.size / 1024 / 1024)} MB > 8 MB).`,
        };
      }
      const buf = fs.readFileSync(targetPath);
      return {
        success: true,
        message: `Дамп "${path.basename(targetPath)}" подготовлен к скачиванию.`,
        data: {
          fileName: path.basename(targetPath),
          sizeBytes: stat.size,
          contentBase64: buf.toString('base64'),
        },
      };
    }

    return {
      success: true,
      message: `Найдено дампов и отчетов о сбоях: ${found.length}`,
      data: { files: found.slice(0, 40) },
    };
  }

  /**
   * Сканирует локальные моды в modsPath, installPath и additionalModPaths на ноде.
   */
  protected async handleScanLocalMods(payload: any): Promise<LocalCommandExecutionResult> {
    const dirs = [
      String(payload?.modsPath ?? '').trim(),
      String(payload?.installPath ?? '').trim(),
      ...(Array.isArray(payload?.additionalModPaths) ? payload.additionalModPaths : []),
    ].filter(Boolean);

    const scanned = this.modManager.scanLocalMods(dirs);
    return {
      success: true,
      message: `Найдено модов в локальных директориях: ${scanned.length}`,
      data: { scannedDirs: dirs, mods: scanned },
    };
  }

  /**
   * Строгая синхронизация .bikey ключей в keys/ (с очисткой ключей отключенных модов).
   */
  protected async handleSyncKeysStrict(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const modsPath = String(payload?.modsPath ?? '').trim();
    const cleanupUnused = payload?.cleanupUnused !== false;
    const rawMods: Array<string | ManagedMod> = Array.isArray(payload?.mods) ? payload.mods : [];
    if (!installPath) {
      return { success: false, message: 'Не указан installPath для синхронизации ключей.' };
    }

    const normalizedMods: ManagedMod[] = rawMods.map((item) =>
      typeof item === 'string'
        ? {
            name: item,
            source: 'local',
            path: modsPath ? path.join(modsPath, item.startsWith('@') ? item : `@${item}`) : undefined,
          }
        : item
    );

    const res = this.modManager.syncKeysStrict(
      normalizedMods,
      path.join(installPath, 'keys'),
      cleanupUnused
    );

    return {
      success: true,
      message: `Ключи .bikey синхронизированы: скопировано ${res.copiedFiles.length}, очищено устаревших ${res.removedFiles.length}.`,
      data: {
        copiedCount: res.copiedFiles.length,
        removedCount: res.removedFiles.length,
        removedFiles: res.removedFiles.map((f) => path.basename(f)),
      },
    };
  }

  /**
   * Проверяет состояние кеша Steam Workshop (appworkshop_107410.acf) на ноде.
   */
  protected async handleInspectWorkshop(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const modsPath = String(payload?.modsPath ?? '').trim();
    const items = this.modManager.inspectWorkshopCache(installPath, modsPath);
    return {
      success: true,
      message: `Проверено записей в кеше Steam Workshop: ${items.length}`,
      data: { items },
    };
  }

  /**
   * Удаляет кеш выбранного Workshop-мода для чистой переустановки.
   */
  protected async handlePurgeModCache(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const modsPath = String(payload?.modsPath ?? '').trim();
    const workshopId = String(payload?.workshopId ?? '').trim();
    const folderName = String(payload?.folderName ?? '').trim();

    if (!workshopId && !folderName) {
      return { success: false, message: 'Укажите workshopId или имя папки мода для очистки.' };
    }

    const removed = this.modManager.purgeWorkshopMod(installPath, modsPath, workshopId, folderName);
    return {
      success: true,
      message: `Удалено директорий кеша: ${removed.length}`,
      data: { removed },
    };
  }

  /**
   * Передает введенный администратором код Steam Guard 2FA в stdin активного процесса SteamCMD.
   */
  protected async handleSubmitSteamGuard(payload: any): Promise<LocalCommandExecutionResult> {
    const code = String(payload?.code ?? '').trim();
    if (!code) {
      return { success: false, message: 'Код Steam Guard не может быть пустым.' };
    }
    const sent = this.modManager.submitSteamGuardCode(code);
    return {
      success: sent,
      message: sent
        ? 'Код Steam Guard передан в процесс SteamCMD.'
        : 'Активный процесс SteamCMD сейчас не запущен на узле.',
    };
  }

  /**
   * Диагностика среды Windows/Linux на ноде (FASTER Getting Started & Troubleshooting):
   * SteamCMD, DirectX, VC++ Redistributable, Firewall, место на диске, CPU/RAM.
   */
  protected async handleCheckEnvironment(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const modsPath = String(payload?.modsPath ?? '').trim();
    const resourcesRoot = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath || process.cwd();
    const steamCmdPath = path.join(resourcesRoot, 'steamcmd', 'steamcmd.exe');
    const steamCmdExists = fs.existsSync(steamCmdPath);

    let freeDiskGb: number | null = null;
    try {
      const checkTarget = installPath && fs.existsSync(installPath) ? installPath : process.cwd();
      const statfs = fs.statfsSync(checkTarget);
      freeDiskGb = Math.round(((statfs.bavail * statfs.bsize) / (1024 * 1024 * 1024)) * 10) / 10;
    } catch {
      // ignore if statfs unsupported
    }

    let vcRedistInstalled: boolean | null = null;
    let directXInstalled: boolean | null = null;
    let firewallRulesFound = 0;

    if (process.platform === 'win32') {
      vcRedistInstalled = fs.existsSync('C:\\Windows\\System32\\vcruntime140.dll');
      directXInstalled =
        fs.existsSync('C:\\Windows\\System32\\d3dx9_43.dll') ||
        fs.existsSync('C:\\Windows\\System32\\xinput1_3.dll');

      firewallRulesFound = await new Promise<number>((resolve) => {
        exec(
          'netsh advfirewall firewall show rule name=all | findstr /I "Arma"',
          { windowsHide: true, timeout: 6000 },
          (err, stdout) => {
            if (err || !stdout) return resolve(0);
            resolve(stdout.split(/\r?\n/).filter((l) => l.trim().length > 0).length);
          }
        );
      });
    }

    return {
      success: true,
      message: `Диагностика среды узла ${this.config.nodeId} завершена.`,
      data: {
        nodeId: this.config.nodeId,
        platform: process.platform,
        arch: os.arch(),
        cpuModel: os.cpus()[0]?.model || 'Unknown CPU',
        cpuThreads: os.cpus().length,
        totalRamGb: Math.round((os.totalmem() / (1024 * 1024 * 1024)) * 10) / 10,
        freeDiskGb,
        steamCmdPath,
        steamCmdExists,
        installPathExists: Boolean(installPath && fs.existsSync(installPath)),
        modsPathExists: Boolean(modsPath && fs.existsSync(modsPath)),
        vcRedistInstalled,
        directXInstalled,
        firewallRulesFound,
      },
    };
  }

  /**
   * Открывает порты сервера (2302..2306 UDP + RCON) в Windows Firewall на ноде.
   */
  protected async handleConfigureFirewall(payload: any): Promise<LocalCommandExecutionResult> {
    const port = Number(payload?.port) || 2302;
    const rconPort = Number(payload?.rconPort) || 2306;
    const serverId = String(payload?.serverId || 'ArmaServer').replace(/[^a-zA-Z0-9_-]/g, '');

    if (process.platform !== 'win32') {
      return {
        success: true,
        message: `Узел работает под ${process.platform}. Откройте UDP-порты ${port}-${port + 4} и ${rconPort} в ufw/iptables.`,
        data: { platform: process.platform, udpPorts: `${port}-${port + 4}`, rconPort },
      };
    }

    const ruleName = `ArmaCommander_${serverId}_${port}`;
    const portRange = `${port}-${port + 4},${rconPort}`;
    const commands = [
      `netsh advfirewall firewall delete rule name="${ruleName}_IN" >nul 2>&1`,
      `netsh advfirewall firewall delete rule name="${ruleName}_OUT" >nul 2>&1`,
      `netsh advfirewall firewall add rule name="${ruleName}_IN" dir=in action=allow protocol=UDP localport=${portRange}`,
      `netsh advfirewall firewall add rule name="${ruleName}_OUT" dir=out action=allow protocol=UDP localport=${portRange}`,
    ].join(' & ');

    const result = await new Promise<{ ok: boolean; output: string }>((resolve) => {
      exec(commands, { windowsHide: true, timeout: 10_000 }, (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, output: stderr || stdout || err.message });
        } else {
          resolve({ ok: true, output: stdout || 'OK' });
        }
      });
    });

    return {
      success: result.ok,
      message: result.ok
        ? `Правила Windows Firewall для UDP-портов ${portRange} созданы (${ruleName}).`
        : `Не удалось добавить правила Firewall (требуются права Администратора): ${result.output}`,
      data: { ruleName, portRange, output: result.output },
    };
  }

  /**
   * Локальный обработчик запуска игрового сервера (start_server).
   */
  protected async handleStartServer(payload: any): Promise<LocalCommandExecutionResult> {
    const serverId = String(payload?.serverId ?? payload?.id ?? '').trim();
    if (!serverId) {
      return { success: false, message: 'Не указан serverId для запуска сервера.' };
    }

    const installPath = String(payload?.installPath ?? payload?.install_path ?? '').trim();
    if (installPath) {
      if (payload?.detailedSettings && payload.detailedSettings.manageCfgs !== false) {
        try {
          this.writeServerConfigFiles(payload);
        } catch {
          // Если папка не доступна локально — не блокируем базовую логику watchdog
        }
      }

      const mergedExtraArgs = Array.from(
        new Set([
          ...(Array.isArray(payload?.extraArgs) ? payload.extraArgs : []),
          ...(payload?.detailedSettings
            ? buildStartupArgsFromDetailedSettings(payload.detailedSettings, payload?.ip)
            : []),
          ...buildCliFlagsFromFasterOptions(
            payload?.cliFlags,
            payload?.difficultySettings?.profileName
          ),
        ])
      );

      const effectiveMods = mergeModsWithCreatorDlcs(
        Array.isArray(payload?.mods) ? payload.mods : [],
        payload?.creatorDlcs
      );

      let watchdog = this.watchdogs.get(serverId);
      if (!watchdog) {
        watchdog = this.createTrackedWatchdog(serverId);
        this.watchdogs.set(serverId, watchdog);
      }

      this.lastServerPayloads.set(serverId, payload);
      await this.runOptionalHookScript(payload?.scheduler?.preStartScript, installPath);

      await watchdog.start({
        serverId,
        installPath,
        gameType: (payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3') as GameProfileKey,
        port: Number(payload?.port) || 2302,
        queryPort: payload?.queryPort ? Number(payload.queryPort) : undefined,
        rconPort: Number(payload?.rconPort) || 2306,
        rconPassword: String(
          payload?.detailedSettings?.rconPassword || payload?.rconPassword || ''
        ),
        configFile: payload?.configFile || undefined,
        basicCfgFile: payload?.basicCfgFile || undefined,
        profilesPath: payload?.profilesPath || undefined,
        bePath: payload?.bePath || undefined,
        mods: effectiveMods,
        serverMods: payload?.serverMods ?? [],
        extraArgs: mergedExtraArgs,
        processPriority: payload?.processPriority,
        cpuAffinity: payload?.serverCpuAffinity,
      });

      this.maybeStartBec(serverId, payload);
    }

    this.activeServers.add(serverId);
    this.saveRunningServersState();
    return {
      success: true,
      message: `Сервер ${serverId} успешно запущен на узле ${this.config.nodeId}.`,
      data: { serverId, activeServers: Array.from(this.activeServers) },
    };
  }

  /**
   * Локальный обработчик остановки игрового сервера (stop_server).
   */
  protected async handleStopServer(payload: any): Promise<LocalCommandExecutionResult> {
    const serverId = String(payload?.serverId ?? payload?.id ?? '').trim();
    if (!serverId) {
      return { success: false, message: 'Не указан serverId для остановки сервера.' };
    }

    const watchdog = this.watchdogs.get(serverId);
    if (watchdog) {
      await watchdog.stop();
    }

    const hcManager = this.hcManagers.get(serverId);
    if (hcManager) {
      await hcManager.stopAll();
    }

    this.stopBec(serverId);

    const savedPayload = this.lastServerPayloads.get(serverId) || payload;
    await this.runOptionalHookScript(
      savedPayload?.scheduler?.postStopScript,
      String(savedPayload?.installPath || process.cwd())
    );

    this.activeServers.delete(serverId);
    this.saveRunningServersState();
    return {
      success: true,
      message: `Сервер ${serverId} остановлен на узле ${this.config.nodeId}.`,
      data: { serverId, activeServers: Array.from(this.activeServers) },
    };
  }

  /**
   * Локальный обработчик перезапуска игрового сервера (restart_server).
   */
  protected async handleRestartServer(payload: any): Promise<LocalCommandExecutionResult> {
    const stopRes = await this.handleStopServer(payload);
    if (!stopRes.success) {
      return stopRes;
    }
    return this.handleStartServer(payload);
  }

  /**
   * Локальный обработчик проверки путей установки и директории модов (validate_paths).
   */
  protected async handleValidatePaths(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const modsPath = String(payload?.modsPath ?? '').trim();
    const gameType = (payload?.gameType ?? 'arma3') as GameProfileKey;
    const profile = GAME_PROFILES[gameType] ?? GAME_PROFILES.arma3;

    const installExists = installPath ? fs.existsSync(installPath) : false;
    const serverExePath = installPath
      ? path.join(installPath, profile.serverExe)
      : '';
    const serverExeExists = serverExePath ? fs.existsSync(serverExePath) : false;
    const modsExists = modsPath ? fs.existsSync(modsPath) : true;

    const valid = installExists && serverExeExists && modsExists;
    return {
      success: valid,
      message: valid
        ? 'Все пути сервера и исполняемый файл проверены.'
        : 'Один или несколько путей сервера не найдены на узле.',
      data: {
        installExists,
        serverExeExists,
        modsExists,
        expectedExe: profile.serverExe,
      },
    };
  }

  /**
   * Локальный обработчик проверки локального билда игры и файлов на узле (check_game_updates).
   */
  protected async handleCheckGameUpdates(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const gameType = (payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3') as GameProfileKey;
    const profile = GAME_PROFILES[gameType] ?? GAME_PROFILES.arma3;

    const installExists = Boolean(installPath && fs.existsSync(installPath));
    const exePath = installPath ? path.join(installPath, profile.serverExe) : '';
    const exeExists = Boolean(exePath && fs.existsSync(exePath));

    let localBuildId: string | null = null;
    let lastUpdatedUnix: number | null = null;

    if (installExists) {
      const manifestCandidates = [
        path.join(installPath, 'steamapps', `appmanifest_${profile.steamAppId}.acf`),
        path.resolve(installPath, '..', `appmanifest_${profile.steamAppId}.acf`),
      ];
      for (const manifestPath of manifestCandidates) {
        if (fs.existsSync(manifestPath)) {
          try {
            const raw = fs.readFileSync(manifestPath, 'utf8');
            const buildMatch = raw.match(/"buildid"\s+"(\d+)"/i);
            const updatedMatch = raw.match(/"LastUpdated"\s+"(\d+)"/i);
            if (buildMatch) localBuildId = buildMatch[1];
            if (updatedMatch) lastUpdatedUnix = Number(updatedMatch[1]);
            break;
          } catch {
            // ignore parse errors
          }
        }
      }
    }

    return {
      success: true,
      message: exeExists
        ? `Файлы игры на узле ${this.config.nodeId} проверены (${profile.serverExe}).`
        : `Исполняемый файл ${profile.serverExe} не найден по указанному пути.`,
      data: {
        nodeId: this.config.nodeId,
        steamAppId: profile.steamAppId,
        expectedExe: profile.serverExe,
        installExists,
        exeExists,
        localBuildId,
        lastUpdatedUnix,
      },
    };
  }

  /**
   * Локальный обработчик инвентаризации локальных модов и ключей на узле (check_mods_updates).
   */
  protected async handleCheckModsUpdates(payload: any): Promise<LocalCommandExecutionResult> {
    const modsPath = String(payload?.modsPath ?? '').trim();
    const installPath = String(payload?.installPath ?? '').trim();

    const installedModFolders: string[] = [];
    if (modsPath && fs.existsSync(modsPath)) {
      try {
        const entries = fs.readdirSync(modsPath, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && entry.name.startsWith('@')) {
            installedModFolders.push(entry.name);
          }
        }
      } catch {
        // ignore
      }
    }

    const keysDir = installPath ? path.join(installPath, 'keys') : '';
    let bikeyCount = 0;
    if (keysDir && fs.existsSync(keysDir)) {
      try {
        bikeyCount = fs
          .readdirSync(keysDir)
          .filter((f) => f.toLowerCase().endsWith('.bikey')).length;
      } catch {
        // ignore
      }
    }

    return {
      success: true,
      message: `Проверено локальных папок модов на узле ${this.config.nodeId}: ${installedModFolders.length}.`,
      data: {
        nodeId: this.config.nodeId,
        installedModFolders,
        bikeyCount,
      },
    };
  }

  /**
   * Локальный обработчик обновления файлов игрового сервера через SteamCMD (update_game).
   */
  protected async handleUpdateGame(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    if (!installPath) {
      return {
        success: false,
        message: 'Не указан installPath для обновления сервера через SteamCMD.',
      };
    }

    const gameType = (payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3') as GameProfileKey;
    const profile = GAME_PROFILES[gameType] ?? GAME_PROFILES.arma3;
    const creds = payload?.steamCredentials ?? {};
    const login = String(creds?.login || 'anonymous').trim();
    const password = String(creds?.password || '');

    const { stdout, progressHistory } = await this.modManager.runSteamCmd(
      'app_update',
      profile.steamAppId,
      login,
      password,
      {
        installPath,
        branch: payload?.branch ? String(payload.branch) : undefined,
        branchPassword: payload?.branchPassword ? String(payload.branchPassword) : undefined,
        validate: payload?.validate !== false,
        steamGuardCode: payload?.steamGuardCode ? String(payload.steamGuardCode) : undefined,
      }
    );

    return {
      success: true,
      message: `Сервер игры (AppID ${profile.steamAppId}) обновлен через SteamCMD на узле ${this.config.nodeId}.`,
      data: {
        steamAppId: profile.steamAppId,
        progressSteps: progressHistory.length,
        stdoutTail: stdout.slice(-800),
      },
    };
  }

  /**
   * Локальный обработчик обновления модов через SteamCMD и синхронизации .bikey ключей (update_mods).
   */
  protected async handleUpdateMods(payload: any): Promise<LocalCommandExecutionResult> {
    const installPath = String(payload?.installPath ?? '').trim();
    const modsPath = String(payload?.modsPath ?? '').trim();
    const gameType = (payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3') as GameProfileKey;
    const profile = GAME_PROFILES[gameType] ?? GAME_PROFILES.arma3;
    const workshopIds: string[] = Array.isArray(payload?.workshopIds)
      ? payload.workshopIds.map((id: any) => String(id).trim()).filter(Boolean)
      : [];
    const rawMods: Array<string | ManagedMod> = Array.isArray(payload?.mods) ? payload.mods : [];
    const creds = payload?.steamCredentials ?? {};
    const login = String(creds?.login || '').trim();
    const password = String(creds?.password || '');

    let steamCmdStdout = '';
    if (installPath && workshopIds.length > 0 && login) {
      const steamRes = await this.modManager.runSteamCmd(
        'update_mods',
        profile.steamAppId,
        login,
        password,
        {
          installPath,
          workshopIds,
          steamGuardCode: payload?.steamGuardCode ? String(payload.steamGuardCode) : undefined,
        }
      );
      steamCmdStdout = steamRes.stdout.slice(-600);
    }

    const normalizedMods: ManagedMod[] = rawMods.map((item) =>
      typeof item === 'string' ? { name: item, source: 'local' } : item
    );

    const linkMode = payload?.modLinkMode === 'copy' ? 'copy' : 'junction';
    const cleanupUnusedKeys = Boolean(payload?.cleanupUnusedKeys);

    let modLine = '';
    let copiedKeys: string[] = [];
    let removedKeys: string[] = [];
    if (modsPath && normalizedMods.length > 0) {
      modLine = this.modManager.prepareMods(normalizedMods, modsPath, gameType, linkMode);
      if (installPath) {
        const keySync = this.modManager.syncKeysStrict(
          normalizedMods,
          path.join(installPath, 'keys'),
          cleanupUnusedKeys
        );
        copiedKeys = keySync.copiedFiles;
        removedKeys = keySync.removedFiles;
      }
    }

    return {
      success: true,
      message: `Моды обновлены на узле ${this.config.nodeId}.`,
      data: {
        updatedMods: payload?.mods ?? [],
        workshopIds,
        modLine,
        copiedKeysCount: copiedKeys.length,
        removedKeysCount: removedKeys.length,
        stdoutTail: steamCmdStdout,
      },
    };
  }

  /**
   * Локальный обработчик запуска Headless Client (start_hc).
   */
  protected async handleStartHc(payload: any): Promise<LocalCommandExecutionResult> {
    const serverId = String(payload?.serverId ?? payload?.id ?? '').trim() || 'default';
    const count = Math.max(0, Number(payload?.count ?? payload?.headlessClientsCount ?? 1));
    const installPath = String(payload?.installPath ?? '').trim();
    const hcMods: string[] = Array.isArray(payload?.hcMods)
      ? payload.hcMods.map((m: any) => String(m).trim()).filter(Boolean)
      : [];

    if (installPath && count > 0) {
      let manager = this.hcManagers.get(serverId);
      if (!manager) {
        manager = new HeadlessClientManager();
        this.hcManagers.set(serverId, manager);
      }
      const started = await manager.startHC(
        count,
        {
          serverId,
          installPath,
          gameType: (payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3') as GameProfileKey,
          port: Number(payload?.port) || 2302,
          password: payload?.password ? String(payload.password) : undefined,
          profilesPath: payload?.profilesPath ? String(payload.profilesPath) : undefined,
          processPriority: payload?.processPriority,
          cpuAffinity: payload?.hcCpuAffinity,
        },
        hcMods
      );
      return {
        success: true,
        message: `Запущено Headless Client (${started.length}) для сервера ${serverId} на узле ${this.config.nodeId}.`,
        data: {
          serverId,
          startedCount: started.length,
          pids: started.map((s) => s.pid),
        },
      };
    }

    return {
      success: true,
      message: `Headless Client запущен для сервера ${serverId} на узле ${this.config.nodeId}.`,
      data: { serverId, count },
    };
  }

  /**
   * Экспоненциальный реконнект при потере связи с Сервером:
   * 1с -> 2с -> 4с -> 8с -> 16с -> до 30с максимум.
   * Во время реконнекта продолжает пакетный обмен по HTTP API (/api/nodes/sync-batch).
   */
  private scheduleReconnect(): void {
    if (this.isStoppedManually || this.reconnectTimer) {
      return;
    }

    if (!this.telemetryTimer) {
      this.startTelemetryLoop();
    }

    const exponentialDelay =
      NodeAgent.BASE_RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempts);
    const delayMs = Math.min(exponentialDelay, NodeAgent.MAX_RECONNECT_DELAY_MS);
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);

    if (typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }

  /**
   * Конвертирует ws:// или wss:// URL в базовый http:// или https:// URL для пакетных API-запросов.
   */
  private wsUrlToHttpBase(rawUrl: string): string {
    const trimmed = String(rawUrl || '').trim();
    if (!trimmed) {
      return `http://${this.config.serverIp}:${this.config.port ?? NodeAgent.DEFAULT_PORT}`;
    }
    return trimmed
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://')
      .replace(/\/ws\/node\/?$/i, '')
      .replace(/\/+$/, '');
  }

  private httpBaseToWsUrl(httpBase: string): string {
    const clean = String(httpBase || '').trim().replace(/\/+$/, '');
    if (clean.startsWith('https://')) {
      return `${clean.replace(/^https:\/\//i, 'wss://')}/ws/node`;
    }
    if (clean.startsWith('http://')) {
      return `${clean.replace(/^http:\/\//i, 'ws://')}/ws/node`;
    }
    return `ws://${clean}/ws/node`;
  }

  private normalizeEndpointList(urls: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of urls) {
      const base = this.wsUrlToHttpBase(raw);
      if (base && !seen.has(base)) {
        seen.add(base);
        out.push(base);
      }
    }
    return out;
  }

  /**
   * Обновляет список адресов основного и резервных серверов кластера.
   */
  private applyClusterFailoverEndpoints(primaryUrl?: string, urls?: string[]): void {
    const candidates: string[] = [];
    if (primaryUrl) candidates.push(primaryUrl);
    if (Array.isArray(urls)) candidates.push(...urls);
    candidates.push(...this.failoverUrls);
    const normalized = this.normalizeEndpointList(candidates);
    if (normalized.length > 0) {
      this.failoverUrls = normalized;
      this.activeEndpointIndex = 0;
    }
  }

  /**
   * Переключает текущий адрес подключения на следующий сервер кластера (Primary <-> Standby).
   */
  private rotateFailoverEndpoint(): void {
    if (this.failoverUrls.length <= 1) return;
    this.activeEndpointIndex = (this.activeEndpointIndex + 1) % this.failoverUrls.length;
    const nextHttpBase = this.failoverUrls[this.activeEndpointIndex];
    if (nextHttpBase) {
      this.wsUrl = this.httpBaseToWsUrl(nextHttpBase);
    }
  }

  /**
   * Пакетная синхронизация по HTTP API (POST /api/nodes/sync-batch):
   * одним компактным запросом передает телеметрию, результаты команд и события,
   * и забирает очередь команд и адреса резервных серверов.
   */
  public async syncViaHttpBatchApi(statusMsg?: NodeStatusMessage): Promise<void> {
    if (this.isStoppedManually || this.isHttpBatchSyncInFlight) return;
    if (typeof fetch !== 'function') return;

    this.isHttpBatchSyncInFlight = true;
    const resultsBatch = this.pendingHttpResults.splice(0, 25);
    const eventsBatch = this.pendingHttpEvents.splice(0, 30);

    const payload: NodeBatchSyncRequest = {
      nodeId: this.config.nodeId,
      token: this.config.token,
      telemetry: statusMsg
        ? {
            uptime: statusMsg.uptime,
            cpuLoad: statusMsg.cpuLoad,
            ramUsage: statusMsg.ramUsage,
            activeServers: statusMsg.activeServers,
          }
        : undefined,
      results: resultsBatch.length > 0 ? resultsBatch : undefined,
      events: eventsBatch.length > 0 ? eventsBatch : undefined,
    };

    const currentHttpBase =
      this.failoverUrls[this.activeEndpointIndex] || this.wsUrlToHttpBase(this.wsUrl);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      try {
        const resp = await fetch(`${currentHttpBase}/api/nodes/sync-batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const data = (await resp.json()) as NodeBatchSyncResponse;
        if (data?.cluster) {
          this.applyClusterFailoverEndpoints(
            data.cluster.primaryUrl,
            data.cluster.failoverUrls
          );
        }
        if (Array.isArray(data?.commands) && data.commands.length > 0) {
          for (const cmd of data.commands) {
            if (isNodeCommandMessage(cmd)) {
              await this.dispatchCommand(cmd);
            }
          }
        }
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      // Возвращаем неотправленные результаты обратно в очередь и переключаемся на резервный сервер
      if (resultsBatch.length > 0) {
        this.pendingHttpResults.unshift(...resultsBatch);
      }
      this.rotateFailoverEndpoint();
    } finally {
      this.isHttpBatchSyncInFlight = false;
    }
  }

  /**
   * Сохраняет PID запущенных игровых серверов в .node-running-servers.json,
   * чтобы при перезапуске агента не останавливать и не перезапускать активные сервера.
   */
  protected saveRunningServersState(): void {
    try {
      const records: Array<{ serverId: string; pid: number; config: WatchdogServerConfig }> = [];
      for (const [serverId, wd] of this.watchdogs.entries()) {
        const status = wd.getStatus();
        const lastPayload = this.lastServerPayloads.get(serverId);
        if (status.pid && status.state !== 'stopped' && lastPayload) {
          records.push({
            serverId,
            pid: status.pid,
            config: {
              serverId,
              installPath: String(lastPayload.installPath ?? lastPayload.install_path ?? ''),
              gameType: (lastPayload.gameType === 'arma2oa' ? 'arma2oa' : 'arma3') as GameProfileKey,
              port: Number(lastPayload.port) || 2302,
              queryPort: lastPayload.queryPort ? Number(lastPayload.queryPort) : undefined,
              rconPort: Number(lastPayload.rconPort) || 2306,
              rconPassword: String(
                lastPayload.detailedSettings?.rconPassword || lastPayload.rconPassword || ''
              ),
            },
          });
        }
      }
      fs.writeFileSync(this.runningServersStatePath, JSON.stringify(records, null, 2), 'utf8');
    } catch {
      // ignore disk write errors in read-only environments
    }
  }

  /**
   * Восстанавливает наблюдение за уже запущенными процессами Arma 3 / Arma 2 при старте ноды.
   */
  protected restoreRunningServersFromDisk(): void {
    try {
      if (!fs.existsSync(this.runningServersStatePath)) return;
      const raw = fs.readFileSync(this.runningServersStatePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;

      for (const entry of parsed) {
        const serverId = String(entry?.serverId || '').trim();
        const pid = Number(entry?.pid);
        const cfg = entry?.config as WatchdogServerConfig | undefined;
        if (!serverId || !pid || !cfg) continue;

        const wd = this.createTrackedWatchdog(serverId);
        if (wd.attachExistingPid(pid, cfg)) {
          this.watchdogs.set(serverId, wd);
          this.lastServerPayloads.set(serverId, cfg);
          this.activeServers.add(serverId);
        }
      }
    } catch {
      // ignore corrupt state file
    }
  }

  /**
   * Безопасная отправка JSON-сообщения по открытому WebSocket-соединению.
   */
  private sendJson(
    payload: NodeRegisterMessage | NodeStatusMessage | NodeResultMessage | NodeEventMessage
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      // ignore send errors on closing socket
    }
  }

  /**
   * Возвращает текущую задержку реконнекта (для диагностики/тестов).
   */
  public getNextReconnectDelayMs(): number {
    return Math.min(
      NodeAgent.BASE_RECONNECT_DELAY_MS * Math.pow(2, this.reconnectAttempts),
      NodeAgent.MAX_RECONNECT_DELAY_MS
    );
  }
}
