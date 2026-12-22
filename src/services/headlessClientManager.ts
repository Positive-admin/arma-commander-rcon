import { spawn, execFile, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import path from 'path';
import { GAME_PROFILES, type GameProfileKey, type WindowsProcessPriority } from '../types/node-protocol';
import { applyProcessAffinityAndPriority } from './serverWatchdog';

/**
 * Конфигурация игрового сервера для подключения Headless Client (HC)
 */
export interface ServerConfig {
  serverId?: string;
  installPath: string;
  gameType: GameProfileKey;
  port?: number;
  serverPort?: number;
  password?: string;
  profilesPath?: string;
  extraArgs?: string[];
  processPriority?: WindowsProcessPriority;
  cpuAffinity?: string;
}

/**
 * Описание запущенного экземпляра Headless Client
 */
export interface HeadlessClientInstance {
  index: number;
  name: string;
  pid: number | undefined;
  process: ChildProcess;
  exePath: string;
  args: string[];
  restartsCount: number;
  startedAt: number;
}

/**
 * Менеджер Headless Client (HC) для Удаленного Агента (Node).
 * Запускает от 1 до N процессов ИИ-клиентов (arma3client_x64.exe / arma2oa.exe),
 * отслеживает их PID, автоматически перезапускает упавшие экземпляры и завершает все через taskkill.
 */
export class HeadlessClientManager extends EventEmitter {
  public static readonly PID_CHECK_INTERVAL_MS = 5_000;
  public static readonly AUTO_RESTART_DELAY_MS = 2_000;

  /** Активные экземпляры HC по их порядковому индексу (1..count) */
  private readonly instances = new Map<number, HeadlessClientInstance>();

  /** Множество отслеживаемых PID всех запущенных HC */
  private readonly activePids = new Set<number>();

  private currentConfig: ServerConfig | null = null;
  private currentHcMods: string[] = [];
  private isStoppingAll = false;
  private pidWatchTimer: NodeJS.Timeout | null = null;
  private readonly pendingRestartTimers = new Map<number, NodeJS.Timeout>();

  /**
   * Запускает указанное количество (`count`) экземпляров Headless Client (от 1 до `count`).
   */
  public async startHC(
    count: number,
    config: ServerConfig,
    hcMods: string[]
  ): Promise<HeadlessClientInstance[]> {
    const normalizedCount = Math.max(0, Math.floor(count));

    // Перед новым запуском останавливаем ранее активные HC, если они были
    if (this.instances.size > 0) {
      await this.stopAll();
    }

    this.isStoppingAll = false;
    this.currentConfig = { ...config };
    this.currentHcMods = Array.isArray(hcMods)
      ? hcMods.map((m) => m.trim()).filter(Boolean)
      : [];

    if (normalizedCount === 0) {
      return [];
    }

    const startedInstances: HeadlessClientInstance[] = [];
    for (let index = 1; index <= normalizedCount; index++) {
      const instance = this.spawnSingleHC(index, this.currentConfig, this.currentHcMods);
      startedInstances.push(instance);
    }

    this.startPidMonitor();
    return startedInstances;
  }

  /**
   * Запускает один процесс Headless Client с индексом `index` (1..count) через `spawn`.
   */
  private spawnSingleHC(
    index: number,
    config: ServerConfig,
    hcMods: string[],
    previousRestarts = 0
  ): HeadlessClientInstance {
    const profile = GAME_PROFILES[config.gameType] ?? GAME_PROFILES.arma3;
    const exePath = path.join(config.installPath, profile.hcExe);
    const args = this.buildHcLaunchArgs(index, config, hcMods);
    const hcName = `HC_${index}`;

    const child = spawn(exePath, args, {
      cwd: config.installPath,
      windowsHide: true,
      stdio: 'ignore',
    });

    if (child.pid) {
      this.activePids.add(child.pid);
      applyProcessAffinityAndPriority(child.pid, config.processPriority, config.cpuAffinity);
    }

    const instance: HeadlessClientInstance = {
      index,
      name: hcName,
      pid: child.pid,
      process: child,
      exePath,
      args,
      restartsCount: previousRestarts,
      startedAt: Date.now(),
    };

    this.instances.set(index, instance);

    child.on('exit', (code, signal) => {
      if (instance.pid) {
        this.activePids.delete(instance.pid);
      }

      if (this.isStoppingAll) {
        return;
      }

      console.error(
        `[HeadlessClientManager] Процесс ${hcName} (PID: ${String(instance.pid)}) аварийно завершился (code=${String(code)}, signal=${String(signal)}). Перезапуск...`
      );

      this.emit('hc_crash', {
        index,
        name: hcName,
        pid: instance.pid,
        code,
        signal,
      });

      this.scheduleHcRestart(index);
    });

    child.on('error', (err) => {
      console.error(
        `[HeadlessClientManager] Ошибка процесса ${hcName} (PID: ${String(instance.pid)}): ${err.message}`
      );
      this.emit('hc_error', {
        index,
        name: hcName,
        pid: instance.pid,
        error: err.message,
      });
    });

    this.emit('hc_started', {
      index,
      name: hcName,
      pid: child.pid,
      exePath,
      args,
    });

    return instance;
  }

  /**
   * Формирует аргументы запуска для конкретного Headless Client:
   * `-client -connect=127.0.0.1:<serverPort> -mod=<hcMods> -name=HC_<index>`
   */
  public buildHcLaunchArgs(
    index: number,
    config: ServerConfig,
    hcMods: string[]
  ): string[] {
    const serverPort = config.serverPort ?? config.port ?? 2302;
    const modString = hcMods
      .map((m) => m.trim())
      .filter(Boolean)
      .join(';');

    const args: string[] = [
      '-client',
      `-connect=127.0.0.1:${serverPort}`,
      `-mod=${modString}`,
      `-name=HC_${index}`,
    ];

    if (config.password) {
      args.push(`-password=${config.password}`);
    }
    if (config.profilesPath) {
      args.push(`-profiles=${config.profilesPath}`);
    }
    if (Array.isArray(config.extraArgs) && config.extraArgs.length > 0) {
      args.push(...config.extraArgs);
    }

    return args;
  }

  /**
   * Планирует автоматический перезапуск упавшего экземпляра HC.
   */
  private scheduleHcRestart(index: number): void {
    if (this.isStoppingAll || !this.currentConfig || this.pendingRestartTimers.has(index)) {
      return;
    }

    const prevInstance = this.instances.get(index);
    const nextRestartsCount = (prevInstance?.restartsCount ?? 0) + 1;

    const timer = setTimeout(() => {
      this.pendingRestartTimers.delete(index);
      if (this.isStoppingAll || !this.currentConfig) {
        return;
      }

      const restarted = this.spawnSingleHC(
        index,
        this.currentConfig,
        this.currentHcMods,
        nextRestartsCount
      );

      this.emit('hc_restarted', {
        index,
        name: restarted.name,
        pid: restarted.pid,
        restartsCount: restarted.restartsCount,
      });
    }, HeadlessClientManager.AUTO_RESTART_DELAY_MS);

    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    this.pendingRestartTimers.set(index, timer);
  }

  /**
   * Периодически проверяет активность PID всех запущенных HC в ОС.
   */
  private startPidMonitor(): void {
    if (this.pidWatchTimer) {
      clearInterval(this.pidWatchTimer);
    }

    this.pidWatchTimer = setInterval(() => {
      if (this.isStoppingAll || !this.currentConfig) {
        return;
      }

      for (const [index, instance] of this.instances.entries()) {
        if (this.pendingRestartTimers.has(index)) {
          continue;
        }

        const pid = instance.pid;
        if (!pid || !this.isPidAlive(pid)) {
          console.error(
            `[HeadlessClientManager] Обнаружено исчезновение PID ${String(pid)} для ${instance.name}. Выполняется перезапуск...`
          );
          if (pid) {
            this.activePids.delete(pid);
          }
          this.scheduleHcRestart(index);
        }
      }
    }, HeadlessClientManager.PID_CHECK_INTERVAL_MS);

    if (typeof this.pidWatchTimer.unref === 'function') {
      this.pidWatchTimer.unref();
    }
  }

  /**
   * Проверяет, жив ли процесс с указанным PID.
   */
  private isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err: any) {
      return err?.code === 'EPERM';
    }
  }

  /**
   * Останавливает и принудительно завершает все процессы Headless Client через `taskkill`.
   */
  public async stopAll(): Promise<void> {
    this.isStoppingAll = true;

    if (this.pidWatchTimer) {
      clearInterval(this.pidWatchTimer);
      this.pidWatchTimer = null;
    }

    for (const timer of this.pendingRestartTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingRestartTimers.clear();

    const pidsToKill = new Set<number>(this.activePids);
    for (const instance of this.instances.values()) {
      if (instance.pid) {
        pidsToKill.add(instance.pid);
      }
    }

    await Promise.all(
      Array.from(pidsToKill).map((pid) => this.killHcPid(pid))
    );

    for (const instance of this.instances.values()) {
      try {
        instance.process.kill();
      } catch {
        // ignore
      }
    }

    this.instances.clear();
    this.activePids.clear();

    this.emit('all_stopped', {
      killedPids: Array.from(pidsToKill),
    });
  }

  /**
   * Завершает процесс HC по PID через `taskkill /pid <pid> /f` на Windows.
   */
  private killHcPid(pid: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (process.platform === 'win32') {
        execFile('taskkill', ['/pid', String(pid), '/f'], () => {
          resolve();
        });
      } else {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }
    });
  }

  /**
   * Возвращает список всех активных PID Headless Client.
   */
  public getActivePids(): number[] {
    return Array.from(this.activePids);
  }

  /**
   * Возвращает текущие экземпляры HC.
   */
  public getInstances(): HeadlessClientInstance[] {
    return Array.from(this.instances.values());
  }
}
