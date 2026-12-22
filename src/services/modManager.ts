import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { GAME_PROFILES, type GameProfileKey } from '../types/node-protocol';

/**
 * Описание мода для ModManager
 */
export interface Mod {
  /** Идентификатор мода в Steam Workshop (например, '450814997') */
  id?: string;
  /** Название мода (например, 'CBA_A3' или '@CBA_A3') */
  name: string;
  /** Источник мода: локальная папка или Steam Workshop */
  source?: 'local' | 'workshop';
  /** Флаг Workshop-мода (альтернатива source === 'workshop') */
  isWorkshop?: boolean;
  /** Опциональный явный путь к папке мода */
  path?: string;
}

/**
 * Прогресс выполнения SteamCMD, извлеченный из потока stdout
 */
export interface SteamCmdProgress {
  line: string;
  stage?: string;
  percent?: number;
}

/**
 * Дополнительные параметры запуска runSteamCmd
 */
export interface RunSteamCmdOptions {
  /** Директория установки (+force_install_dir) */
  installPath?: string;
  /** Список ID модов Workshop для скачивания (+workshop_download_item 107410 <id>) */
  workshopIds?: string[];
  /** Ветка Steam (public, creatordlc, profiling и т.д.) */
  branch?: string;
  /** Пароль бета-ветки Steam (-betapassword) */
  branchPassword?: string;
  /** Выполнять проверку целостности файлов (validate) */
  validate?: boolean;
  /** Ссылка/режим подготовки папок ('junction' или 'copy') */
  linkMode?: 'junction' | 'copy';
  /** Начальный код Steam Guard (если передан заранее) */
  steamGuardCode?: string;
  /** Колбэк для получения прогресса из stdout в реальном времени */
  onProgress?: (progress: SteamCmdProgress) => void;
  /** Колбэк запроса кода Steam Guard 2FA */
  onSteamGuardRequired?: (guardType: 'email' | 'mobile' | 'unknown', rawLine: string) => void;
}

/**
 * Результат сканирования локального мода на ноде
 */
export interface ScannedLocalModItem {
  name: string;
  folderName: string;
  fullPath: string;
  sourceDir: string;
  source: 'workshop' | 'local';
  workshopId: string;
  hasBikey: boolean;
  sizeBytes: number;
}

/**
 * Запись диагностики Steam Workshop ACF на ноде
 */
export interface InspectedWorkshopItem {
  workshopId: string;
  folderName: string;
  fullPath: string;
  sizeBytes: number;
  timeUpdated: number;
  needsUpdate: boolean;
  existsOnDisk: boolean;
}

/**
 * Расширение типа NodeJS.Process для поддержки Electron process.resourcesPath
 */
type ElectronProcess = NodeJS.Process & {
  resourcesPath?: string;
};

/**
 * Класс ModManager для Удаленного Агента (Node).
 * Отвечает за подготовку папок модов (-mod=), линковку/копирование из Steam Workshop,
 * строгую синхронизацию ключей (.bikey), сканирование локальных модов и SteamCMD 2FA.
 */
export class ModManager extends EventEmitter {
  /** Steam AppID клиентской игры Arma 3, в чьей папке хранятся моды Workshop */
  public static readonly ARMA3_WORKSHOP_APP_ID = '107410';

  /** Базовые ключи самой игры и официальных cDLC, которые нельзя удалять при очистке keys */
  public static readonly PROTECTED_BASE_KEYS = new Set([
    'a3.bikey',
    'a3c.bikey',
    'gm.bikey',
    'vn.bikey',
    'csla.bikey',
    'ws.bikey',
    'spe.bikey',
    'rf.bikey',
    'ef.bikey',
  ]);

  private readonly preferJunction: boolean;
  private readonly defaultInstallPath: string;
  private activeSteamCmdChild: ChildProcess | null = null;

  constructor(options: { preferJunction?: boolean; defaultInstallPath?: string } = {}) {
    super();
    this.preferJunction = options.preferJunction ?? true;
    this.defaultInstallPath = options.defaultInstallPath ?? process.cwd();
  }

  /**
   * Отправляет код Steam Guard (Email или Mobile Authenticator) в stdin запущенного SteamCMD.
   */
  public submitSteamGuardCode(code: string): boolean {
    const clean = String(code || '').trim();
    if (!clean || !this.activeSteamCmdChild || !this.activeSteamCmdChild.stdin) {
      return false;
    }
    try {
      this.activeSteamCmdChild.stdin.write(`${clean}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Формирует строку для аргумента `-mod=`.
   * - Если мод локальный — проверяет наличие папки в `modsPath`.
   * - Если мод из Workshop (для Arma 3) — копирует или линкует папку из
   *   `steamapps/workshop/content/107410/<id>` в `modsPath/@<modName>`
   *   (через `fs.symlinkSync(..., 'junction')` или `fs.cpSync`).
   */
  public prepareMods(
    mods: Mod[],
    modsPath: string,
    gameType: string,
    linkMode?: 'junction' | 'copy'
  ): string {
    if (!Array.isArray(mods) || mods.length === 0) {
      return '';
    }

    const useJunction = linkMode ? linkMode === 'junction' : this.preferJunction;
    const normalizedModsPath = path.resolve(modsPath);
    if (!fs.existsSync(normalizedModsPath)) {
      fs.mkdirSync(normalizedModsPath, { recursive: true });
    }

    const profileKey = (gameType.toLowerCase() === 'arma2oa' ? 'arma2oa' : 'arma3') as GameProfileKey;
    const profile = GAME_PROFILES[profileKey] ?? GAME_PROFILES.arma3;
    const preparedModFolders: string[] = [];

    for (const mod of mods) {
      const sanitizedName = this.formatModFolderName(mod.name);
      const isWorkshopMod =
        profile.supportsWorkshop &&
        (mod.source === 'workshop' || Boolean(mod.isWorkshop) || Boolean(mod.id));

      if (isWorkshopMod && mod.id) {
        const workshopSourceDir = this.resolveWorkshopModPath(normalizedModsPath, mod.id);
        const targetModDir = path.join(normalizedModsPath, sanitizedName);

        if (!fs.existsSync(workshopSourceDir)) {
          throw new Error(
            `Мод Workshop "${mod.name}" (ID: ${mod.id}) не найден по пути: ${workshopSourceDir}`
          );
        }

        this.syncWorkshopModFolder(workshopSourceDir, targetModDir, useJunction);
        mod.path = targetModDir;
        preparedModFolders.push(targetModDir);
      } else {
        // Локальный мод — проверяем наличие папки в modsPath
        const candidateWithAt = path.join(normalizedModsPath, sanitizedName);
        const candidateRaw = path.join(normalizedModsPath, mod.name.trim());

        let resolvedLocalPath: string | null = null;
        if (fs.existsSync(candidateWithAt)) {
          resolvedLocalPath = candidateWithAt;
        } else if (fs.existsSync(candidateRaw)) {
          resolvedLocalPath = candidateRaw;
        } else if (mod.path && fs.existsSync(mod.path)) {
          resolvedLocalPath = path.resolve(mod.path);
        }

        if (!resolvedLocalPath) {
          throw new Error(
            `Локальный мод "${mod.name}" не найден в директории: ${normalizedModsPath}`
          );
        }

        mod.path = resolvedLocalPath;
        preparedModFolders.push(resolvedLocalPath);
      }
    }

    return `-mod=${preparedModFolders.join(';')}`;
  }

  /**
   * Находит все файлы `.bikey` во всех папках указанных модов
   * и копирует их в директорию `serverKeysPath`.
   */
  public copyKeys(mods: Mod[], serverKeysPath: string): string[] {
    return this.syncKeysStrict(mods, serverKeysPath, false).copiedFiles;
  }

  /**
   * Строгая синхронизация `.bikey` в папке `keys` сервера:
   * - копирует ключи активных модов;
   * - при `cleanupUnused = true` удаляет ключи отключенных модов (кроме PROTECTED_BASE_KEYS).
   */
  public syncKeysStrict(
    mods: Mod[],
    serverKeysPath: string,
    cleanupUnused = false
  ): { copiedFiles: string[]; removedFiles: string[] } {
    const targetKeysDir = path.resolve(serverKeysPath);
    if (!fs.existsSync(targetKeysDir)) {
      fs.mkdirSync(targetKeysDir, { recursive: true });
    }

    const copiedFiles: string[] = [];
    const activeKeyNames = new Set<string>();

    for (const mod of mods) {
      const modRootDir = mod.path
        ? path.resolve(mod.path)
        : path.resolve(this.defaultInstallPath, this.formatModFolderName(mod.name));

      if (!fs.existsSync(modRootDir)) {
        continue;
      }

      const bikeyPaths = this.findBikeyFilesRecursive(modRootDir);
      for (const sourceKeyFile of bikeyPaths) {
        const fileName = path.basename(sourceKeyFile);
        activeKeyNames.add(fileName.toLowerCase());
        const destKeyFile = path.join(targetKeysDir, fileName);
        fs.copyFileSync(sourceKeyFile, destKeyFile);
        copiedFiles.push(destKeyFile);
      }
    }

    const removedFiles: string[] = [];
    if (cleanupUnused) {
      try {
        const existingKeys = fs.readdirSync(targetKeysDir);
        for (const existing of existingKeys) {
          const lower = existing.toLowerCase();
          if (!lower.endsWith('.bikey')) continue;
          if (ModManager.PROTECTED_BASE_KEYS.has(lower)) continue;
          if (!activeKeyNames.has(lower)) {
            const toDelete = path.join(targetKeysDir, existing);
            fs.unlinkSync(toDelete);
            removedFiles.push(toDelete);
          }
        }
      } catch {
        // ignore cleanup errors
      }
    }

    return { copiedFiles, removedFiles };
  }

  /**
   * Запускает `steamcmd.exe` из `path.join(process.resourcesPath, 'steamcmd', 'steamcmd.exe')`.
   * Аргументы: `+force_install_dir <installPath> +login <login> <password> +app_update <appId> validate +quit`.
   * Стримит и возвращает прогресс выполнения через `stdout`.
   */
  public runSteamCmd(
    action: string | RunSteamCmdOptions,
    appId: number | string,
    login: string,
    password: string,
    options: RunSteamCmdOptions = {}
  ): Promise<{ stdout: string; progressHistory: SteamCmdProgress[] }> {
    const mergedOptions: RunSteamCmdOptions =
      typeof action === 'object' && action !== null ? action : options;

    const installPath = mergedOptions.installPath || this.defaultInstallPath;
    const resourcesRoot =
      (process as ElectronProcess).resourcesPath || process.cwd();
    const steamCmdExe = path.join(resourcesRoot, 'steamcmd', 'steamcmd.exe');

    const args: string[] = [
      '+force_install_dir',
      installPath,
      '+login',
      login,
      password,
      '+app_update',
      String(appId),
    ];

    const cleanBranch = mergedOptions.branch ? String(mergedOptions.branch).trim() : '';
    if (cleanBranch && cleanBranch !== 'public') {
      args.push('-beta', cleanBranch);
      if (mergedOptions.branchPassword && String(mergedOptions.branchPassword).trim()) {
        args.push('-betapassword', String(mergedOptions.branchPassword).trim());
      }
    }

    if (mergedOptions.validate !== false) {
      args.push('validate');
    }

    // Если переданы ID модов из Workshop, добавляем команды их загрузки перед +quit
    if (Array.isArray(mergedOptions.workshopIds) && mergedOptions.workshopIds.length > 0) {
      for (const workshopId of mergedOptions.workshopIds) {
        const cleanId = String(workshopId).trim();
        if (cleanId) {
          args.push(
            '+workshop_download_item',
            ModManager.ARMA3_WORKSHOP_APP_ID,
            cleanId,
            'validate'
          );
        }
      }
    }

    args.push('+quit');

    if (mergedOptions.steamGuardCode && String(mergedOptions.steamGuardCode).trim()) {
      args.unshift('+set_steam_guard_code', String(mergedOptions.steamGuardCode).trim());
    }

    return new Promise((resolve, reject) => {
      const child = spawn(steamCmdExe, args, {
        cwd: path.dirname(steamCmdExe),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.activeSteamCmdChild = child;

      let fullStdout = '';
      let lineBuffer = '';
      const progressHistory: SteamCmdProgress[] = [];

      const checkSteamGuardPrompt = (textLine: string) => {
        if (/Steam Guard code:/i.test(textLine) || /Enter Steam Guard/i.test(textLine)) {
          this.emit('steam_guard_required', { guardType: 'email', line: textLine });
          mergedOptions.onSteamGuardRequired?.('email', textLine);
        } else if (/Two-factor code:/i.test(textLine) || /Steam Mobile Authenticator/i.test(textLine)) {
          this.emit('steam_guard_required', { guardType: 'mobile', line: textLine });
          mergedOptions.onSteamGuardRequired?.('mobile', textLine);
        }
      };

      const processLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;

        checkSteamGuardPrompt(line);
        const progressEvent = this.parseSteamCmdProgressLine(line);
        progressHistory.push(progressEvent);
        this.emit('progress', progressEvent);
        mergedOptions.onProgress?.(progressEvent);
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        fullStdout += text;
        lineBuffer += text;

        // Steam Guard часто выводится без переноса строки
        if (/Steam Guard code:|Two-factor code:/i.test(lineBuffer)) {
          checkSteamGuardPrompt(lineBuffer.trim());
        }

        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? '';
        for (const line of lines) {
          processLine(line);
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        fullStdout += text;
        checkSteamGuardPrompt(text.trim());
      });

      child.on('error', (err) => {
        if (this.activeSteamCmdChild === child) {
          this.activeSteamCmdChild = null;
        }
        reject(
          new Error(`Ошибка запуска steamcmd.exe (${steamCmdExe}): ${err.message}`)
        );
      });

      child.on('close', (code) => {
        if (this.activeSteamCmdChild === child) {
          this.activeSteamCmdChild = null;
        }
        if (lineBuffer.trim()) {
          processLine(lineBuffer);
        }

        // SteamCMD возвращает 0 или 7 при успешном завершении
        if (code === 0 || code === 7) {
          resolve({ stdout: fullStdout, progressHistory });
        } else {
          reject(
            new Error(
              `steamcmd.exe завершился с кодом ошибки ${String(code)}. Вывод: ${fullStdout.slice(-500)}`
            )
          );
        }
      });
    });
  }

  /**
   * Сканирует указанные директории на наличие локальных/Workshop модов (@* или с папкой addons).
   */
  public scanLocalMods(directories: string[]): ScannedLocalModItem[] {
    const results: ScannedLocalModItem[] = [];
    const seenPaths = new Set<string>();

    for (const rawDir of directories) {
      const cleanDir = String(rawDir || '').trim();
      if (!cleanDir || !fs.existsSync(cleanDir)) continue;

      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cleanDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const fullPath = path.join(cleanDir, entry.name);
        if (seenPaths.has(fullPath)) continue;

        const isAtMod = entry.name.startsWith('@');
        const hasAddons = fs.existsSync(path.join(fullPath, 'addons'));
        const hasModCpp = fs.existsSync(path.join(fullPath, 'mod.cpp'));
        if (!isAtMod && !hasAddons && !hasModCpp) continue;

        seenPaths.add(fullPath);

        let workshopId = '';
        let displayName = entry.name;
        const metaCppPath = path.join(fullPath, 'meta.cpp');
        if (fs.existsSync(metaCppPath)) {
          try {
            const metaText = fs.readFileSync(metaCppPath, 'utf8');
            const pidMatch = metaText.match(/publishedid\s*=\s*(\d+)/i);
            const nameMatch = metaText.match(/name\s*=\s*"([^"]+)"/i);
            if (pidMatch) workshopId = pidMatch[1];
            if (nameMatch) displayName = nameMatch[1].trim() || entry.name;
          } catch {
            // ignore
          }
        }

        const bikeys = this.findBikeyFilesRecursive(fullPath);
        results.push({
          name: displayName,
          folderName: entry.name.startsWith('@') ? entry.name : `@${entry.name}`,
          fullPath,
          sourceDir: cleanDir,
          source: workshopId ? 'workshop' : 'local',
          workshopId,
          hasBikey: bikeys.length > 0,
          sizeBytes: this.computeFolderSizeQuick(fullPath),
        });
      }
    }

    return results.sort((a, b) => a.folderName.localeCompare(b.folderName));
  }

  /**
   * Читает appworkshop_107410.acf и проверяет состояние скачанных Workshop-модов.
   */
  public inspectWorkshopCache(installPath: string, modsPath: string): InspectedWorkshopItem[] {
    const candidates = [
      modsPath ? path.join(modsPath, 'steamapps', 'workshop', 'appworkshop_107410.acf') : '',
      installPath ? path.join(installPath, 'steamapps', 'workshop', 'appworkshop_107410.acf') : '',
      modsPath ? path.resolve(modsPath, '..', '..', 'workshop', 'appworkshop_107410.acf') : '',
    ].filter(Boolean);

    const acfPath = candidates.find((c) => fs.existsSync(c));
    const items: InspectedWorkshopItem[] = [];
    const seen = new Set<string>();

    if (acfPath) {
      try {
        const raw = fs.readFileSync(acfPath, 'utf8');
        const blockRegex = /"(\d{6,12})"\s*\{([^}]+)\}/g;
        let match: RegExpExecArray | null;
        while ((match = blockRegex.exec(raw)) !== null) {
          const id = match[1];
          const body = match[2];
          if (seen.has(id) || !/"size"|"timeupdated"/i.test(body)) continue;
          seen.add(id);

          const sizeMatch = body.match(/"size"\s+"(\d+)"/i);
          const timeMatch = body.match(/"timeupdated"\s+"(\d+)"/i);
          const needsMatch = body.match(/"NeedsUpdate"\s+"(\d+)"/i);

          const contentDir = this.resolveWorkshopModPath(modsPath || installPath, id);
          items.push({
            workshopId: id,
            folderName: id,
            fullPath: contentDir,
            sizeBytes: sizeMatch ? Number(sizeMatch[1]) : 0,
            timeUpdated: timeMatch ? Number(timeMatch[1]) : 0,
            needsUpdate: needsMatch ? needsMatch[1] !== '0' : false,
            existsOnDisk: fs.existsSync(contentDir),
          });
        }
      } catch {
        // ignore ACF parse errors
      }
    }

    return items;
  }

  /**
   * Удаляет кеш указанного Workshop-мода для принудительной чистой переустановки.
   */
  public purgeWorkshopMod(
    installPath: string,
    modsPath: string,
    workshopId: string,
    folderName?: string
  ): string[] {
    const removed: string[] = [];
    const cleanId = String(workshopId || '').trim();
    if (cleanId) {
      const wsDir = this.resolveWorkshopModPath(modsPath || installPath, cleanId);
      if (fs.existsSync(wsDir)) {
        fs.rmSync(wsDir, { recursive: true, force: true });
        removed.push(wsDir);
      }
    }
    if (folderName && modsPath) {
      const linked = path.join(modsPath, this.formatModFolderName(folderName));
      if (fs.existsSync(linked)) {
        const stat = fs.lstatSync(linked);
        if (stat.isSymbolicLink()) fs.unlinkSync(linked);
        else fs.rmSync(linked, { recursive: true, force: true });
        removed.push(linked);
      }
    }
    return removed;
  }

  private computeFolderSizeQuick(dirPath: string): number {
    let total = 0;
    try {
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, entry.name);
        if (entry.isFile()) total += fs.statSync(full).size;
      }
    } catch {
      // ignore
    }
    return total;
  }

  /**
   * Приводит имя папки мода к формату `@<modName>`.
   */
  private formatModFolderName(rawName: string): string {
    const trimmed = rawName.trim().replace(/[<>:"/\\|?*]+/g, '_');
    return trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
  }

  /**
   * Вычисляет путь к скачанному моду Workshop: `steamapps/workshop/content/107410/<id>`.
   */
  private resolveWorkshopModPath(modsPath: string, workshopId: string): string {
    const cleanId = workshopId.trim();
    const candidates = [
      path.join(
        modsPath,
        'steamapps',
        'workshop',
        'content',
        ModManager.ARMA3_WORKSHOP_APP_ID,
        cleanId
      ),
      path.resolve(
        modsPath,
        '..',
        '..',
        'workshop',
        'content',
        ModManager.ARMA3_WORKSHOP_APP_ID,
        cleanId
      ),
      path.join(
        this.defaultInstallPath,
        'steamapps',
        'workshop',
        'content',
        ModManager.ARMA3_WORKSHOP_APP_ID,
        cleanId
      ),
    ];

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    return candidates[0];
  }

  /**
   * Создает junction-симлинк (`fs.symlinkSync` с флагом `'junction'`) или копирует папку мода (`fs.cpSync`).
   */
  private syncWorkshopModFolder(
    sourceDir: string,
    targetDir: string,
    useJunction = this.preferJunction
  ): void {
    if (fs.existsSync(targetDir)) {
      const stat = fs.lstatSync(targetDir);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(targetDir);
      } else {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    }

    if (useJunction) {
      try {
        fs.symlinkSync(sourceDir, targetDir, 'junction');
        return;
      } catch {
        // Если создание junction не удалось (например, разные файловые системы), используем fs.cpSync
      }
    }

    fs.cpSync(sourceDir, targetDir, { recursive: true, force: true });
  }

  /**
   * Рекурсивно ищет все файлы с расширением `.bikey` внутри директории мода.
   */
  private findBikeyFilesRecursive(dirPath: string): string[] {
    const results: string[] = [];
    let entries: fs.Dirent[];

    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return results;
    }

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        results.push(...this.findBikeyFilesRecursive(fullPath));
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.bikey')) {
        results.push(fullPath);
      }
    }

    return results;
  }

  /**
   * Извлекает процент прогресса и стадию из строки вывода SteamCMD (например, `progress: 54.12`).
   */
  private parseSteamCmdProgressLine(line: string): SteamCmdProgress {
    const progressMatch = line.match(/Update state\s*\([^)]+\)\s*([^,]+),\s*progress:\s*([\d.]+)/i);
    if (progressMatch) {
      return {
        line,
        stage: progressMatch[1].trim(),
        percent: Number.parseFloat(progressMatch[2]),
      };
    }

    if (/Success!\s+App/i.test(line) || /Success\.\s+Downloaded\s+item/i.test(line)) {
      return {
        line,
        stage: 'completed',
        percent: 100,
      };
    }

    return { line };
  }
}
