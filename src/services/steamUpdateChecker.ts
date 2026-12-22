import type { WebSocket, WebSocketServer } from 'ws';
import type { MySqlExecutor } from './nodeSettingsService';

/**
 * Запись Workshop-мода из базы данных
 */
export interface WorkshopModRecord {
  id: string;
  modName: string;
  workshopId: string;
  lastSteamUpdate: number;
  isUpdateAvailable: boolean;
}

/**
 * Формат broadcast-сообщения об обновлении мода для подключенных WebSocket-клиентов
 */
export interface ModUpdateAlertMessage {
  type: 'MOD_UPDATE_ALERT';
  modId: string;
  modName: string;
  workshopId?: string;
  timeUpdated?: number;
}

/**
 * Элемент массива publishedfiledetails из ответа Steam Web API
 */
export interface SteamPublishedFileDetail {
  publishedfileid: string;
  result?: number;
  title?: string;
  time_updated?: number;
  time_created?: number;
}

/**
 * Результат проверки одной итерации SteamUpdateChecker
 */
export interface SteamUpdateCheckSummary {
  checkedCount: number;
  updatedCount: number;
  alertedMods: ModUpdateAlertMessage[];
  errors: string[];
}

/**
 * Опции конфигурации SteamUpdateChecker
 */
export interface SteamUpdateCheckerOptions {
  /** Пул / подключение к MySQL */
  db?: MySqlExecutor;
  /** Экземпляр WebSocketServer для рассылки broadcast-сообщений клиентам */
  wss?: WebSocketServer;
  /** Множество активных WebSocket-клиентов (например, connectedLiveEventWsClients) */
  clients?: Set<WebSocket>;
  /** Кастомная функция broadcast (если используется централизованный WS-шлюз) */
  broadcast?: (message: ModUpdateAlertMessage) => void;
  /** Кастомный источник Workshop-модов (если таблица хранится вне стандартной arma_mods) */
  getWorkshopMods?: () => Promise<WorkshopModRecord[]>;
  /** Кастомный обработчик обновления флага мода в БД */
  updateModInDb?: (
    modId: string,
    timeUpdated: number,
    isUpdateAvailable: boolean
  ) => Promise<void>;
  /** Интервал проверки в мс (по умолчанию 3_600_000 — 1 час) */
  intervalMs?: number;
  /** Размер группы за один запрос к Steam API (50..100, по умолчанию 50) */
  batchSize?: number;
  /** Запустить первую проверку немедленно при вызове start() */
  runOnStart?: boolean;
  /** Переопределение fetch для тестов */
  fetchFn?: typeof fetch;
}

/**
 * Сервис Управляющего Сервера (Hub) для периодической проверки обновлений
 * Steam Workshop модов через ISteamRemoteStorage/GetPublishedFileDetails/v1/.
 */
export class SteamUpdateChecker {
  public static readonly STEAM_API_URL =
    'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/';
  public static readonly DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // 1 час
  public static readonly DEFAULT_BATCH_SIZE = 50; // Группировка по 50-100 штук
  public static readonly MIN_BATCH_SIZE = 1;
  public static readonly MAX_BATCH_SIZE = 100;

  private readonly db?: MySqlExecutor;
  private readonly wss?: WebSocketServer;
  private readonly clients?: Set<WebSocket>;
  private readonly broadcastFn?: (message: ModUpdateAlertMessage) => void;
  private readonly customGetWorkshopMods?: () => Promise<WorkshopModRecord[]>;
  private readonly customUpdateModInDb?: (
    modId: string,
    timeUpdated: number,
    isUpdateAvailable: boolean
  ) => Promise<void>;

  private readonly intervalMs: number;
  private readonly batchSize: number;
  private readonly runOnStart: boolean;
  private readonly fetchImpl: typeof fetch;

  private timer: NodeJS.Timeout | null = null;
  private isChecking = false;

  constructor(options: SteamUpdateCheckerOptions = {}) {
    this.db = options.db;
    this.wss = options.wss;
    this.clients = options.clients;
    this.broadcastFn = options.broadcast;
    this.customGetWorkshopMods = options.getWorkshopMods;
    this.customUpdateModInDb = options.updateModInDb;
    this.intervalMs = options.intervalMs ?? SteamUpdateChecker.DEFAULT_INTERVAL_MS;

    const requestedBatch = options.batchSize ?? SteamUpdateChecker.DEFAULT_BATCH_SIZE;
    this.batchSize = Math.min(
      SteamUpdateChecker.MAX_BATCH_SIZE,
      Math.max(SteamUpdateChecker.MIN_BATCH_SIZE, Math.floor(requestedBatch))
    );
    this.runOnStart = options.runOnStart ?? false;
    this.fetchImpl = options.fetchFn ?? fetch;
  }

  /**
   * Запускает периодическую задачу проверки обновлений (раз в час через setInterval).
   */
  public start(): void {
    if (this.timer) {
      return;
    }

    if (this.runOnStart) {
      void this.checkForUpdates();
    }

    this.timer = setInterval(() => {
      void this.checkForUpdates();
    }, this.intervalMs);

    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  /**
   * Останавливает периодическую проверку обновлений.
   */
  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Выполняет полный цикл проверки всех Workshop-модов:
   * 1. Получает моды с типом 'workshop' (с заполненным workshopId) из БД.
   * 2. Группирует их пачками по 50-100 штук.
   * 3. Запрашивает Steam API GetPublishedFileDetails/v1/.
   * 4. Сравнивает time_updated с last_steam_update в БД.
   * 5. При обновлении выставляет last_steam_update и is_update_available = true,
   *    а при смене статуса отправляет broadcast { type: 'MOD_UPDATE_ALERT', modId, modName }.
   */
  public async checkForUpdates(): Promise<SteamUpdateCheckSummary> {
    if (this.isChecking) {
      return {
        checkedCount: 0,
        updatedCount: 0,
        alertedMods: [],
        errors: ['Проверка обновлений модов уже выполняется.'],
      };
    }

    this.isChecking = true;
    const summary: SteamUpdateCheckSummary = {
      checkedCount: 0,
      updatedCount: 0,
      alertedMods: [],
      errors: [],
    };

    try {
      const workshopMods = await this.loadWorkshopModsFromDb();
      if (workshopMods.length === 0) {
        return summary;
      }

      summary.checkedCount = workshopMods.length;

      // Разбиваем моды на группы (50-100 штук на один POST-запрос)
      const batches = this.chunkArray(workshopMods, this.batchSize);

      for (const batch of batches) {
        try {
          const workshopIds = batch.map((m) => m.workshopId);
          const detailsList = await this.fetchPublishedFileDetails(workshopIds);

          const detailsByWorkshopId = new Map<string, SteamPublishedFileDetail>();
          for (const detail of detailsList) {
            if (detail && detail.publishedfileid) {
              detailsByWorkshopId.set(String(detail.publishedfileid), detail);
            }
          }

          for (const mod of batch) {
            const detail = detailsByWorkshopId.get(mod.workshopId);
            if (!detail || typeof detail.time_updated !== 'number') {
              continue;
            }

            const steamTimeUpdated = Number(detail.time_updated);
            const dbLastUpdate = Number(mod.lastSteamUpdate || 0);

            if (steamTimeUpdated > dbLastUpdate) {
              const wasAlreadyFlagged = Boolean(mod.isUpdateAvailable);

              await this.persistModUpdate(mod.id, steamTimeUpdated, true);
              summary.updatedCount += 1;

              // Если статус мода изменился на is_update_available = true — рассылаем WebSocket-уведомление
              if (!wasAlreadyFlagged) {
                const alert: ModUpdateAlertMessage = {
                  type: 'MOD_UPDATE_ALERT',
                  modId: mod.id,
                  modName: mod.modName || detail.title || mod.workshopId,
                  workshopId: mod.workshopId,
                  timeUpdated: steamTimeUpdated,
                };
                this.broadcastAlert(alert);
                summary.alertedMods.push(alert);
              }
            }
          }
        } catch (batchErr: any) {
          summary.errors.push(
            batchErr instanceof Error ? batchErr.message : String(batchErr)
          );
        }
      }

      return summary;
    } finally {
      this.isChecking = false;
    }
  }

  /**
   * Запрашивает из БД все моды с типом `workshop` и непустым `workshopId`.
   */
  private async loadWorkshopModsFromDb(): Promise<WorkshopModRecord[]> {
    if (this.customGetWorkshopMods) {
      const list = await this.customGetWorkshopMods();
      return (list || []).filter((m) => Boolean(m.workshopId && m.workshopId.trim()));
    }

    if (!this.db) {
      return [];
    }

    const [rows] = await this.db.query<
      Array<{
        id: string;
        name?: string;
        mod_name?: string;
        workshop_id?: string | null;
        workshopId?: string | null;
        last_steam_update?: number | string | null;
        is_update_available?: number | boolean | null;
      }>
    >(
      `SELECT \`id\`, \`name\`, \`workshop_id\`, \`last_steam_update\`, \`is_update_available\`
       FROM \`arma_mods\`
       WHERE \`mod_type\` = 'workshop'
         AND \`workshop_id\` IS NOT NULL
         AND \`workshop_id\` != ''`
    );

    if (!Array.isArray(rows)) {
      return [];
    }

    return rows
      .map((row) => ({
        id: String(row.id),
        modName: String(row.name ?? row.mod_name ?? row.workshop_id ?? row.id),
        workshopId: String(row.workshop_id ?? row.workshopId ?? '').trim(),
        lastSteamUpdate: Number(row.last_steam_update ?? 0) || 0,
        isUpdateAvailable: Boolean(row.is_update_available),
      }))
      .filter((m) => Boolean(m.workshopId));
  }

  /**
   * Обновляет поля `last_steam_update` и `is_update_available = true` в БД.
   */
  private async persistModUpdate(
    modId: string,
    timeUpdated: number,
    isUpdateAvailable: boolean
  ): Promise<void> {
    if (this.customUpdateModInDb) {
      await this.customUpdateModInDb(modId, timeUpdated, isUpdateAvailable);
      return;
    }

    if (!this.db) {
      return;
    }

    const sql = `
      UPDATE \`arma_mods\`
      SET \`last_steam_update\` = ?, \`is_update_available\` = ?
      WHERE \`id\` = ?
    `;

    if (this.db.execute) {
      await this.db.execute(sql, [timeUpdated, isUpdateAvailable ? 1 : 0, modId]);
    } else {
      await this.db.query(sql, [timeUpdated, isUpdateAvailable ? 1 : 0, modId]);
    }
  }

  /**
   * Делает POST-запрос к Steam Web API GetPublishedFileDetails/v1/
   * с параметрами `itemcount` и `publishedfileids[i]`.
   */
  public async fetchPublishedFileDetails(
    workshopIds: string[]
  ): Promise<SteamPublishedFileDetail[]> {
    if (!workshopIds || workshopIds.length === 0) {
      return [];
    }

    const formBody = new URLSearchParams();
    formBody.set('itemcount', String(workshopIds.length));
    workshopIds.forEach((workshopId, index) => {
      formBody.append(`publishedfileids[${index}]`, String(workshopId).trim());
    });

    const response = await this.fetchImpl(SteamUpdateChecker.STEAM_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formBody.toString(),
    });

    if (!response.ok) {
      throw new Error(
        `Steam API вернул ошибку HTTP ${response.status}: ${response.statusText}`
      );
    }

    const json = (await response.json()) as {
      response?: { publishedfiledetails?: SteamPublishedFileDetail[] };
      publishedfiledetails?: SteamPublishedFileDetail[];
    };

    const details =
      json?.response?.publishedfiledetails ?? json?.publishedfiledetails ?? [];
    return Array.isArray(details) ? details : [];
  }

  /**
   * Отправляет broadcast-сообщение `{ type: 'MOD_UPDATE_ALERT', modId, modName }`
   * всем подключенным WebSocket-клиентам.
   */
  private broadcastAlert(alert: ModUpdateAlertMessage): void {
    const payload: ModUpdateAlertMessage = {
      type: 'MOD_UPDATE_ALERT',
      modId: alert.modId,
      modName: alert.modName,
    };
    const serialized = JSON.stringify(payload);

    if (this.broadcastFn) {
      try {
        this.broadcastFn(alert);
      } catch {
        // ignore callback errors
      }
    }

    if (this.wss && this.wss.clients) {
      for (const client of this.wss.clients) {
        if (client && client.readyState === 1 /* WebSocket.OPEN */) {
          try {
            client.send(serialized);
          } catch {
            // ignore closed client
          }
        }
      }
    }

    if (this.clients) {
      for (const client of this.clients) {
        if (client && client.readyState === 1 /* WebSocket.OPEN */) {
          try {
            client.send(serialized);
          } catch {
            // ignore closed client
          }
        }
      }
    }
  }

  /**
   * Разбивает массив на пачки фиксированного размера (50-100 элементов).
   */
  private chunkArray<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
      chunks.push(items.slice(i, i + size));
    }
    return chunks;
  }
}
