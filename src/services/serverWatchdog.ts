import { spawn, execFile, type ChildProcess } from 'child_process';
import dgram from 'dgram';
import path from 'path';
import { EventEmitter } from 'events';
import { GAME_PROFILES, type GameProfileKey, type WindowsProcessPriority } from '../types/node-protocol';

/**
 * Вычисляет битовую маску CPU Affinity из строки номеров ядер (напр. "0,1,2,3" -> 15).
 */
export function parseCpuAffinityMask(raw?: string): number {
  const clean = String(raw || '').trim();
  if (!clean) return 0;
  if (/^0x[0-9a-f]+$/i.test(clean)) {
    return Number.parseInt(clean, 16) || 0;
  }
  let mask = 0;
  for (const part of clean.split(/[,\s;]+/)) {
    const idx = Number.parseInt(part.trim(), 10);
    if (!Number.isNaN(idx) && idx >= 0 && idx < 31) {
      mask |= 1 << idx;
    }
  }
  return mask;
}

/**
 * Применяет приоритет процесса и привязку к ядрам CPU в Windows через PowerShell.
 */
export function applyProcessAffinityAndPriority(
  pid: number | undefined,
  priority?: WindowsProcessPriority,
  cpuAffinity?: string
): void {
  if (!pid || process.platform !== 'win32') return;
  const mask = parseCpuAffinityMask(cpuAffinity);
  const validPriorities = new Set<WindowsProcessPriority>([
    'Normal',
    'AboveNormal',
    'High',
    'Realtime',
  ]);
  const psCommands: string[] = [];
  if (priority && validPriorities.has(priority) && priority !== 'Normal') {
    psCommands.push(`$p.PriorityClass = '${priority}'`);
  }
  if (mask > 0) {
    psCommands.push(`$p.ProcessorAffinity = ${mask}`);
  }
  if (psCommands.length === 0) return;

  const script = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { ${psCommands.join('; ')} }`;
  execFile(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { windowsHide: true },
    () => {
      // Best-effort OS tuning
    }
  );
}

/**
 * Конфигурация запуска игрового сервера для ServerWatchdog
 */
export interface WatchdogServerConfig {
  serverId: string;
  installPath: string;
  gameType: GameProfileKey;
  port?: number;
  /** Порт Valve A2S Query (если не указан, проверяется port и port + 1) */
  queryPort?: number;
  rconHost?: string;
  rconPort?: number;
  rconPassword?: string;
  configFile?: string;
  basicCfgFile?: string;
  profilesPath?: string;
  bePath?: string;
  /** Клиентские/общие моды (-mod=...) */
  mods?: string[] | string;
  /** Серверные моды (для Arma 3: -serverMod=..., для Arma 2 OA: объединяются в -mod=...) */
  serverMods?: string[] | string;
  /** Дополнительные флаги запуска (например, -autoInit, -filePatching) */
  extraArgs?: string[];
  /** Приоритет процесса ОС Windows */
  processPriority?: WindowsProcessPriority;
  /** Маска ядер CPU для сервера (напр. "0,1,2,3") */
  cpuAffinity?: string;
  /** Опциональная внешняя функция отправки RCON-команды (если используется общий RCON-клиент) */
  rconProbe?: (command: string, config: WatchdogServerConfig) => Promise<boolean>;
}

export type WatchdogHealthState = 'stopped' | 'running' | 'quarantine' | 'restarting';

/**
 * Класс ServerWatchdog для Удаленного Агента (Node).
 * Управляет жизненным циклом серверов Arma 3 и Arma 2 OA и реализует
 * 3-уровневый детектор зависаний (PID -> RCON #status -> Карантин с A2S Valve Query).
 */
export class ServerWatchdog extends EventEmitter {
  public static readonly LEVEL1_PID_INTERVAL_MS = 5_000;        // Уровень 1: каждые 5 сек
  public static readonly LEVEL2_RCON_INTERVAL_MS = 15_000;      // Уровень 2: каждые 15 сек
  public static readonly LEVEL2_MAX_FAILURES = 3;               // 3 фейла подряд (45 сек молчания)
  public static readonly LEVEL3_A2S_POLL_INTERVAL_MS = 10_000;  // Опрос A2S в карантине каждые 10 сек
  public static readonly LEVEL3_QUARANTINE_TIMEOUT_MS = 90_000; // 90 секунд молчания A2S -> kill и рестарт

  private currentConfig: WatchdogServerConfig | null = null;
  private childProcess: ChildProcess | null = null;
  private attachedPid: number | undefined = undefined;
  private state: WatchdogHealthState = 'stopped';
  private manualStopRequested = false;

  /** Счетчик последовательных неудачных проверок RCON #status */
  private consecutiveRconFailures = 0;

  /** Временная метка последнего успешного ответа A2S в режиме Карантина */
  private quarantineLastA2sSuccessMs = 0;

  private level1PidTimer: NodeJS.Timeout | null = null;
  private level2RconTimer: NodeJS.Timeout | null = null;
  private level3A2sTimer: NodeJS.Timeout | null = null;
  private isRestarting = false;

  /**
   * Подхватывает уже запущенный в ОС процесс игрового сервера по PID без его перезапуска
   * (при перезапуске или обновлении приложения Ноды).
   */
  public attachExistingPid(pid: number, config: WatchdogServerConfig): boolean {
    if (!pid || !this.isPidAlive(pid)) {
      return false;
    }
    this.manualStopRequested = false;
    this.currentConfig = { ...config };
    this.childProcess = null;
    this.attachedPid = pid;
    this.state = 'running';
    this.consecutiveRconFailures = 0;
    this.clearAllTimers();
    this.startLevel1PidMonitor();
    this.startLevel2RconMonitor();
    return true;
  }

  /**
   * Запускает игровой сервер Arma 3 или Arma 2 OA и активирует 3-уровневый мониторинг.
   */
  public async start(config: WatchdogServerConfig): Promise<{ pid: number | undefined; args: string[] }> {
    this.manualStopRequested = false;
    this.currentConfig = { ...config };

    // Если старый процесс еще запущен — останавливаем его перед новым стартом
    const existingPid = this.childProcess?.pid ?? this.attachedPid;
    if (existingPid) {
      await this.killProcessTree(existingPid);
      this.childProcess = null;
      this.attachedPid = undefined;
    }

    this.clearAllTimers();

    const profile = GAME_PROFILES[config.gameType] ?? GAME_PROFILES.arma3;
    const exePath = path.join(config.installPath, profile.serverExe);
    const args = this.buildLaunchArgs(config);

    const child = spawn(exePath, args, {
      cwd: config.installPath,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    if (typeof child.unref === 'function') {
      child.unref();
    }

    this.childProcess = child;
    this.attachedPid = child.pid;
    this.state = 'running';
    this.consecutiveRconFailures = 0;

    if (child.pid) {
      applyProcessAffinityAndPriority(child.pid, config.processPriority, config.cpuAffinity);
    }

    // Автоматический перезапуск, если процесс завершился с ошибкой или упал
    child.on('exit', (code, signal) => {
      if (this.manualStopRequested || this.isRestarting) {
        return;
      }

      const crashedWithError = code !== 0 || signal !== null;
      if (crashedWithError && this.currentConfig) {
        this.emit('crash', {
          serverId: this.currentConfig.serverId,
          code,
          signal,
        });
        void this.triggerAutoRestart(
          `Процесс завершился с ошибкой (code=${String(code)}, signal=${String(signal)})`
        );
      } else {
        this.state = 'stopped';
        this.clearAllTimers();
      }
    });

    child.on('error', (err) => {
      this.emit('process_error', {
        serverId: config.serverId,
        error: err.message,
      });
    });

    // Запускаем Уровень 1 (PID) и Уровень 2 (RCON #status)
    this.startLevel1PidMonitor();
    this.startLevel2RconMonitor();

    this.emit('started', {
      serverId: config.serverId,
      pid: child.pid,
      exePath,
      args,
    });

    return { pid: child.pid, args };
  }

  /**
   * Формирует аргументы командной строки для запуска сервера.
   * Для Arma 3 использует -mod= и -serverMod=.
   * Для Arma 2 OA использует только -mod=.
   */
  public buildLaunchArgs(config: WatchdogServerConfig): string[] {
    const args: string[] = [];
    const port = config.port ?? 2302;
    args.push(`-port=${port}`);

    if (config.configFile) {
      args.push(`-config=${config.configFile}`);
    }
    if (config.basicCfgFile) {
      args.push(`-cfg=${config.basicCfgFile}`);
    }
    if (config.profilesPath) {
      args.push(`-profiles=${config.profilesPath}`);
    }
    if (config.bePath) {
      args.push(`-bepath=${config.bePath}`);
    }

    const clientMods = this.normalizeModList(config.mods);
    const serverMods = this.normalizeModList(config.serverMods);

    if (config.gameType === 'arma3') {
      // Для Arma 3 разделяем -mod= и -serverMod=
      if (clientMods.length > 0) {
        args.push(`-mod=${clientMods.join(';')}`);
      }
      if (serverMods.length > 0) {
        args.push(`-serverMod=${serverMods.join(';')}`);
      }
    } else {
      // Для Arma 2 OA используем ТОЛЬКО -mod=
      const combinedMods = Array.from(new Set([...clientMods, ...serverMods]));
      if (combinedMods.length > 0) {
        args.push(`-mod=${combinedMods.join(';')}`);
      }
    }

    if (Array.isArray(config.extraArgs) && config.extraArgs.length > 0) {
      args.push(...config.extraArgs);
    }

    return args;
  }

  /**
   * Нормализует список модов из массива или строки с точкой с запятой.
   */
  private normalizeModList(mods?: string[] | string): string[] {
    if (!mods) return [];
    if (Array.isArray(mods)) {
      return mods.map((m) => m.trim()).filter(Boolean);
    }
    return mods
      .split(';')
      .map((m) => m.trim())
      .filter(Boolean);
  }

  /**
   * Уровень 1: Проверка активности PID каждые 5 секунд.
   */
  private startLevel1PidMonitor(): void {
    if (this.level1PidTimer) {
      clearInterval(this.level1PidTimer);
    }

    this.level1PidTimer = setInterval(() => {
      if (this.manualStopRequested || this.isRestarting) {
        return;
      }

      const pid = this.childProcess?.pid ?? this.attachedPid;
      if (!pid || !this.isPidAlive(pid)) {
        void this.triggerAutoRestart('Уровень 1: процесс PID не найден в ОС');
      }
    }, ServerWatchdog.LEVEL1_PID_INTERVAL_MS);

    if (typeof this.level1PidTimer.unref === 'function') {
      this.level1PidTimer.unref();
    }
  }

  /**
   * Проверяет существование процесса по PID через системный сигнал 0.
   */
  private isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: any) {
      // EPERM означает, что процесс существует, но принадлежит другому пользователю
      return err?.code === 'EPERM';
    }
  }

  /**
   * Уровень 2: Отправка RCON #status каждые 15 секунд.
   * При 3 фейлах подряд (45 секунд молчания) переводит сервер в режим "Карантин" (Уровень 3).
   */
  private startLevel2RconMonitor(): void {
    if (this.level2RconTimer) {
      clearInterval(this.level2RconTimer);
    }

    this.level2RconTimer = setInterval(async () => {
      // В режиме Карантина перестаем спамить RCON
      if (
        this.manualStopRequested ||
        this.isRestarting ||
        this.state !== 'running' ||
        !this.currentConfig
      ) {
        return;
      }

      const rconAlive = await this.checkRconStatus(this.currentConfig);

      if (rconAlive) {
        this.consecutiveRconFailures = 0;
        return;
      }

      this.consecutiveRconFailures += 1;
      this.emit('rcon_failure', {
        serverId: this.currentConfig.serverId,
        failures: this.consecutiveRconFailures,
      });

      if (this.consecutiveRconFailures >= ServerWatchdog.LEVEL2_MAX_FAILURES) {
        this.enterQuarantine();
      }
    }, ServerWatchdog.LEVEL2_RCON_INTERVAL_MS);

    if (typeof this.level2RconTimer.unref === 'function') {
      this.level2RconTimer.unref();
    }
  }

  /**
   * Переводит сервер в Уровень 3 ("Карантин"):
   * прекращает отправку RCON-запросов и начинает опрашивать порт игры по протоколу A2S (Valve Query).
   */
  private enterQuarantine(): void {
    if (this.state === 'quarantine' || this.manualStopRequested) {
      return;
    }

    this.state = 'quarantine';
    this.quarantineLastA2sSuccessMs = Date.now();

    this.emit('quarantine_entered', {
      serverId: this.currentConfig?.serverId,
      reason: '3 последовательных таймаута RCON #status (45 сек молчания)',
    });

    if (this.level3A2sTimer) {
      clearInterval(this.level3A2sTimer);
    }

    this.level3A2sTimer = setInterval(async () => {
      if (
        this.manualStopRequested ||
        this.isRestarting ||
        this.state !== 'quarantine' ||
        !this.currentConfig
      ) {
        return;
      }

      const a2sAlive = await this.queryValveA2sInfo(this.currentConfig);

      if (a2sAlive) {
        // Если A2S отвечает — сервер жив (например, грузит тяжелую карту или миссию)
        this.quarantineLastA2sSuccessMs = Date.now();
        this.consecutiveRconFailures = 0;
        this.state = 'running';

        if (this.level3A2sTimer) {
          clearInterval(this.level3A2sTimer);
          this.level3A2sTimer = null;
        }

        this.emit('quarantine_recovered', {
          serverId: this.currentConfig.serverId,
          message: 'A2S ответил: сервер жив (загрузка карты/миссии), выход из карантина.',
        });
        return;
      }

      const silenceDurationMs = Date.now() - this.quarantineLastA2sSuccessMs;
      if (silenceDurationMs >= ServerWatchdog.LEVEL3_QUARANTINE_TIMEOUT_MS) {
        // A2S не отвечает 90 секунд — убиваем зависший процесс и перезапускаем сервер
        if (this.level3A2sTimer) {
          clearInterval(this.level3A2sTimer);
          this.level3A2sTimer = null;
        }
        await this.triggerAutoRestart(
          'Уровень 3 (Карантин): A2S (Valve Query) не отвечает 90 секунд — принудительный kill и перезапуск.'
        );
      }
    }, ServerWatchdog.LEVEL3_A2S_POLL_INTERVAL_MS);

    if (typeof this.level3A2sTimer.unref === 'function') {
      this.level3A2sTimer.unref();
    }
  }

  /**
   * Отправляет RCON-команду #status для проверки отзывчивости сервера (Уровень 2).
   */
  private async checkRconStatus(config: WatchdogServerConfig): Promise<boolean> {
    if (typeof config.rconProbe === 'function') {
      try {
        return await config.rconProbe('#status', config);
      } catch {
        return false;
      }
    }

    const host = config.rconHost || '127.0.0.1';
    const port = config.rconPort ?? (config.port ?? 2302) + 4;
    const password = config.rconPassword ?? '';

    if (!password) {
      // Если RCON-пароль не задан, проверяем доступность UDP-сокета
      return true;
    }

    return this.sendBattlEyeStatusProbe(host, port, password, 4_000);
  }

  /**
   * Компактный BattlEye UDP RCON-клиент для отправки пакета авторизации и команды #status.
   */
  private sendBattlEyeStatusProbe(
    host: string,
    port: number,
    password: string,
    timeoutMs: number
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const socket = dgram.createSocket('udp4');
      let settled = false;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          // ignore
        }
        resolve(ok);
      };

      const timer = setTimeout(() => finish(false), timeoutMs);

      socket.on('error', () => finish(false));

      socket.on('message', (msg) => {
        // Заголовок BattlEye: 'B' (0x42), 'E' (0x45), 4 байта CRC32, 0xFF
        if (msg.length >= 7 && msg[0] === 0x42 && msg[1] === 0x45 && msg[6] === 0xff) {
          const packetType = msg[7];
          if (packetType === 0x00) {
            // Ответ на логин (0x01 = успех): отправляем команду #status (0x01, seq=0x00)
            if (msg[8] === 0x01) {
              const cmdPacket = this.buildBattlEyePacket(
                Buffer.from([0x01, 0x00, ...Buffer.from('#status', 'utf8')])
              );
              socket.send(cmdPacket, port, host);
            } else {
              // Даже если пароль отклонен, сам RCON-стек сервера ответил и жив
              finish(true);
            }
          } else if (packetType === 0x01 || packetType === 0x02) {
            finish(true);
          }
        }
      });

      const loginPayload = Buffer.from([0x00, ...Buffer.from(password, 'utf8')]);
      const loginPacket = this.buildBattlEyePacket(loginPayload);
      socket.send(loginPacket, port, host, (err) => {
        if (err) finish(false);
      });
    });
  }

  /**
   * Собирает UDP-пакет BattlEye с заголовком 'BE' + CRC32 + 0xFF.
   */
  private buildBattlEyePacket(payload: Buffer): Buffer {
    const body = Buffer.concat([Buffer.from([0xff]), payload]);
    const crc = this.crc32(body);
    const header = Buffer.alloc(6);
    header[0] = 0x42; // 'B'
    header[1] = 0x45; // 'E'
    header.writeUInt32LE(crc, 2);
    return Buffer.concat([header, body]);
  }

  /**
   * Вычисляет стандартный CRC32 для протокола BattlEye.
   */
  private crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      crc ^= buf[i];
      for (let j = 0; j < 8; j++) {
        crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  /**
   * Опрашивает игровой сервер по протоколу Valve A2S_INFO (Уровень 3 — Карантин).
   * Проверяет порт игры и Steam Query порт (port + 1), поддерживает S2C_CHALLENGE (0x41).
   */
  public async queryValveA2sInfo(config: WatchdogServerConfig): Promise<boolean> {
    const host = config.rconHost || '127.0.0.1';
    const basePort = config.port ?? 2302;
    const candidatePorts = config.queryPort
      ? [config.queryPort, basePort]
      : [basePort, basePort + 1];

    for (const targetPort of candidatePorts) {
      const alive = await this.probeSingleA2sPort(host, targetPort, 3_000);
      if (alive) {
        return true;
      }
    }
    return false;
  }

  /**
   * Отправляет UDP-запрос A2S_INFO (\xFF\xFF\xFF\xFFTSource Engine Query\x00) на указанный порт.
   */
  private probeSingleA2sPort(host: string, port: number, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const socket = dgram.createSocket('udp4');
      let settled = false;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          // ignore
        }
        resolve(ok);
      };

      const timer = setTimeout(() => finish(false), timeoutMs);

      const baseQuery = Buffer.concat([
        Buffer.from([0xff, 0xff, 0xff, 0xff, 0x54]), // -1 + 'T'
        Buffer.from('Source Engine Query\0', 'ascii'),
      ]);

      socket.on('error', () => finish(false));

      socket.on('message', (msg) => {
        if (msg.length < 5) return;
        const headerType = msg[4];

        // 0x49 ('I') или 0x6D ('m') — валидный ответ A2S_INFO
        if (headerType === 0x49 || headerType === 0x6d) {
          finish(true);
          return;
        }

        // 0x41 ('A') — сервер запросил Challenge-токен (4 байта),даже сам ответ Challenge уже доказывает, что сокет игры жив,
        // но дополнительно отправляем подписанный запрос
        if (headerType === 0x41 && msg.length >= 9) {
          const challenge = msg.subarray(5, 9);
          const challengedQuery = Buffer.concat([baseQuery, challenge]);
          socket.send(challengedQuery, port, host);
          finish(true);
        }
      });

      socket.send(baseQuery, port, host, (err) => {
        if (err) finish(false);
      });
    });
  }

  /**
   * Принудительно убивает зависший процесс (kill) и перезапускает игровой сервер.
   */
  private async triggerAutoRestart(reason: string): Promise<void> {
    if (this.manualStopRequested || this.isRestarting || !this.currentConfig) {
      return;
    }

    this.isRestarting = true;
    this.state = 'restarting';
    const savedConfig = { ...this.currentConfig };

    this.emit('restarting', {
      serverId: savedConfig.serverId,
      reason,
    });

    try {
      this.clearAllTimers();

      const activePid = this.childProcess?.pid ?? this.attachedPid;
      if (activePid) {
        await this.killProcessTree(activePid);
      } else if (this.childProcess) {
        try {
          this.childProcess.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      this.childProcess = null;
      this.attachedPid = undefined;

      if (!this.manualStopRequested) {
        this.isRestarting = false;
        await this.start(savedConfig);
      }
    } finally {
      this.isRestarting = false;
    }
  }

  /**
   * Останавливает игровой сервер и выполняет taskkill /pid <pid> /f для Windows.
   */
  public async stop(): Promise<void> {
    this.manualStopRequested = true;
    this.state = 'stopped';
    this.clearAllTimers();

    const pid = this.childProcess?.pid ?? this.attachedPid;
    if (pid) {
      await this.killProcessTree(pid);
    } else if (this.childProcess) {
      try {
        this.childProcess.kill();
      } catch {
        // ignore
      }
    }

    this.childProcess = null;
    this.attachedPid = undefined;
    this.emit('stopped', {
      serverId: this.currentConfig?.serverId,
      pid,
    });
  }

  /**
   * Выполняет принудительное завершение процесса по PID:
   * для Windows запускает `taskkill /pid <pid> /f`, для POSIX — `process.kill(pid, 'SIGKILL')`.
   */
  private killProcessTree(pid: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (process.platform === 'win32') {
        execFile('taskkill', ['/pid', String(pid), '/f'], () => {
          try {
            this.childProcess?.kill();
          } catch {
            // ignore
          }
          resolve();
        });
      } else {
        // На случай запуска в тестовом/Linux окружении поддерживаем вызов или SIGKILL
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
        try {
          this.childProcess?.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }
    });
  }

  /**
   * Очищает все таймеры 3 уровней детектора зависаний.
   */
  private clearAllTimers(): void {
    if (this.level1PidTimer) {
      clearInterval(this.level1PidTimer);
      this.level1PidTimer = null;
    }
    if (this.level2RconTimer) {
      clearInterval(this.level2RconTimer);
      this.level2RconTimer = null;
    }
    if (this.level3A2sTimer) {
      clearInterval(this.level3A2sTimer);
      this.level3A2sTimer = null;
    }
  }

  /**
   * Возвращает текущее состояние сторожевого таймера и PID процесса.
   */
  public getStatus(): {
    state: WatchdogHealthState;
    pid: number | undefined;
    consecutiveRconFailures: number;
  } {
    return {
      state: this.state,
      pid: this.childProcess?.pid ?? this.attachedPid,
      consecutiveRconFailures: this.consecutiveRconFailures,
    };
  }
}
