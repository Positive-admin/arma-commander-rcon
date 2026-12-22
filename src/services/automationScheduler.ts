import type {
  ArmaSchedulerConfig,
  DiscordWebhookConfig,
} from '../types/node-protocol';
import type { NodeOrchestrator } from './nodeOrchestrator';
import { extractWorkshopId } from './serverCfgGenerator';
import { getMoscowParts } from '../utils/moscowTime';

export interface DiscordNotifyEvent {
  title: string;
  description: string;
  color: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
}

export interface WorkshopCollectionModItem {
  workshopId: string;
  name: string;
  folderName: string;
  fileSizeBytes: number;
  timeUpdated: number;
}

export interface ScheduledServerDescriptor {
  id: string;
  name: string;
  nodeId: string;
  installPath: string;
  modsPath: string;
  port: number;
  rconPort: number;
  rconPassword: string;
  gameType: 'arma3' | 'arma2oa';
  scheduler?: ArmaSchedulerConfig;
  discordWebhook?: DiscordWebhookConfig;
  fullConfig?: Record<string, any>;
}

/**
 * Отправляет красивое embed-уведомление в Discord Webhook.
 */
export async function sendDiscordWebhook(
  webhookUrl: string,
  event: DiscordNotifyEvent,
  fetchFn: typeof fetch = fetch
): Promise<{ ok: boolean; error?: string }> {
  const cleanUrl = String(webhookUrl || '').trim();
  if (!cleanUrl || !/^https:\/\/(discord\.com|discordapp\.com)\/api\/webhooks\//i.test(cleanUrl)) {
    return { ok: false, error: 'Некорректный URL Discord Webhook.' };
  }

  try {
    const resp = await fetchFn(cleanUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Arma Commander',
        embeds: [
          {
            title: event.title,
            description: event.description,
            color: event.color,
            fields: event.fields || [],
            timestamp: new Date().toISOString(),
            footer: { text: 'Arma Commander Node Orchestrator' },
          },
        ],
      }),
    });

    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      return { ok: false, error: `HTTP ${resp.status}: ${txt.slice(0, 200)}` };
    }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Получает полный список модов из коллекции Steam Workshop по ссылке или ID.
 */
export async function fetchSteamWorkshopCollection(
  collectionUrlOrId: string,
  fetchFn: typeof fetch = fetch
): Promise<{
  collectionId: string;
  collectionTitle: string;
  mods: WorkshopCollectionModItem[];
}> {
  const collectionId = extractWorkshopId(collectionUrlOrId);
  if (!collectionId) {
    throw new Error('Не удалось распознать ID коллекции Steam Workshop.');
  }

  const collBody = new URLSearchParams();
  collBody.set('collectioncount', '1');
  collBody.set('publishedfileids[0]', collectionId);

  const collResp = await fetchFn(
    'https://api.steampowered.com/ISteamRemoteStorage/GetCollectionDetails/v1/',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: collBody.toString(),
    }
  );

  if (!collResp.ok) {
    throw new Error(`Steam API GetCollectionDetails error: HTTP ${collResp.status}`);
  }

  const collJson = (await collResp.json()) as any;
  const detail = collJson?.response?.collectiondetails?.[0];
  const children: Array<{ publishedfileid: string }> = Array.isArray(detail?.children)
    ? detail.children
    : [];

  if (children.length === 0) {
    throw new Error(
      `Коллекция ${collectionId} пуста или не является публичной коллекцией Steam Workshop.`
    );
  }

  const itemIds = children.map((c) => String(c.publishedfileid).trim()).filter(Boolean);
  const mods: WorkshopCollectionModItem[] = [];

  // Получаем названия и размеры пакетами по 50 элементов
  for (let i = 0; i < itemIds.length; i += 50) {
    const batch = itemIds.slice(i, i + 50);
    const itemsBody = new URLSearchParams();
    itemsBody.set('itemcount', String(batch.length));
    batch.forEach((id, idx) => itemsBody.append(`publishedfileids[${idx}]`, id));

    const itemResp = await fetchFn(
      'https://api.steampowered.com/ISteamRemoteStorage/GetPublishedFileDetails/v1/',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: itemsBody.toString(),
      }
    );

    if (!itemResp.ok) continue;
    const itemJson = (await itemResp.json()) as any;
    const detailsList: any[] = Array.isArray(itemJson?.response?.publishedfiledetails)
      ? itemJson.response.publishedfiledetails
      : [];

    for (const d of detailsList) {
      const id = String(d?.publishedfileid || '').trim();
      if (!id) continue;
      const rawTitle = String(d?.title || `Workshop_${id}`).trim();
      const safeFolder =
        '@' +
        rawTitle
          .replace(/[<>:"/\\|?*]+/g, '')
          .replace(/\s+/g, '_')
          .replace(/^@+/, '');

      mods.push({
        workshopId: id,
        name: rawTitle,
        folderName: safeFolder || `@mod_${id}`,
        fileSizeBytes: Number(d?.file_size) || 0,
        timeUpdated: Number(d?.time_updated) || 0,
      });
    }
  }

  return {
    collectionId,
    collectionTitle: `Workshop Collection #${collectionId}`,
    mods,
  };
}

export interface AutomationSchedulerOptions {
  orchestrator: NodeOrchestrator;
  getServers: () => Promise<ScheduledServerDescriptor[]>;
  sendRconSay?: (server: ScheduledServerDescriptor, message: string) => Promise<void>;
  onActionLog?: (message: string) => void;
}

/**
 * Планировщик плановых перезапусков серверов (по расписанию / интервалу)
 * с поэтапными RCON-предупреждениями и отправкой Discord Webhook уведомлений.
 */
export class AutomationScheduler {
  private readonly orchestrator: NodeOrchestrator;
  private readonly getServers: () => Promise<ScheduledServerDescriptor[]>;
  private readonly sendRconSay?: (
    server: ScheduledServerDescriptor,
    message: string
  ) => Promise<void>;
  private readonly onActionLog?: (message: string) => void;

  private timer: NodeJS.Timeout | null = null;
  private readonly sentMarkers = new Set<string>();
  private readonly lastIntervalRestarts = new Map<string, number>();

  constructor(options: AutomationSchedulerOptions) {
    this.orchestrator = options.orchestrator;
    this.getServers = options.getServers;
    this.sendRconSay = options.sendRconSay;
    this.onActionLog = options.onActionLog;
  }

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, 30_000);
    if (typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public getStatus(): {
    running: boolean;
    trackedServersCount: number;
    recentMarkersCount: number;
  } {
    return {
      running: Boolean(this.timer),
      trackedServersCount: this.lastIntervalRestarts.size,
      recentMarkersCount: this.sentMarkers.size,
    };
  }

  public async notifyDiscord(
    webhook: DiscordWebhookConfig | undefined,
    kind: 'crash' | 'restart' | 'mod_update' | 'start_stop',
    event: DiscordNotifyEvent
  ): Promise<void> {
    if (!webhook?.enabled || !webhook?.webhookUrl) return;
    if (kind === 'crash' && !webhook.notifyCrash) return;
    if (kind === 'restart' && !webhook.notifyRestart) return;
    if (kind === 'mod_update' && !webhook.notifyModUpdates) return;
    if (kind === 'start_stop' && !webhook.notifyStartStop) return;

    await sendDiscordWebhook(webhook.webhookUrl, event);
  }

  public async tick(): Promise<void> {
    let servers: ScheduledServerDescriptor[] = [];
    try {
      servers = await this.getServers();
    } catch {
      return;
    }

    const msk = getMoscowParts();
    const dateKey = msk.dateKey;
    const currentTotalMinutes = msk.totalMinutes;

    for (const srv of servers) {
      const sched = srv.scheduler;
      if (!sched?.enabled || !srv.nodeId) continue;

      const warnMinutesList = Array.isArray(sched.warnMinutes)
        ? sched.warnMinutes.filter((m) => Number.isFinite(m) && m > 0)
        : [];

      if (sched.mode === 'interval') {
        const intervalMs = Math.max(1, Number(sched.intervalHours) || 6) * 3600_000;
        const lastTs = this.lastIntervalRestarts.get(srv.id) || Date.now();
        if (!this.lastIntervalRestarts.has(srv.id)) {
          this.lastIntervalRestarts.set(srv.id, lastTs);
        }
        const remainingMin = Math.round((lastTs + intervalMs - Date.now()) / 60_000);
        for (const wm of warnMinutesList) {
          if (remainingMin === wm) {
            const marker = `${srv.id}:int:${lastTs}:warn:${wm}`;
            if (!this.sentMarkers.has(marker)) {
              this.sentMarkers.add(marker);
              await this.emitRconWarning(srv, wm);
            }
          }
        }
        if (remainingMin <= 0) {
          this.lastIntervalRestarts.set(srv.id, Date.now());
          await this.executeScheduledRestart(srv);
        }
        continue;
      }

      // mode === 'times'
      const times = Array.isArray(sched.cronTimes) ? sched.cronTimes : [];
      for (const timeStr of times) {
        const match = String(timeStr || '').trim().match(/^(\d{1,2}):(\d{2})$/);
        if (!match) continue;
        const targetMin = Number(match[1]) * 60 + Number(match[2]);
        let diffMin = targetMin - currentTotalMinutes;
        if (diffMin < 0) diffMin += 1440;

        for (const wm of warnMinutesList) {
          if (diffMin === wm) {
            const marker = `${srv.id}:${dateKey}:${timeStr}:warn:${wm}`;
            if (!this.sentMarkers.has(marker)) {
              this.sentMarkers.add(marker);
              await this.emitRconWarning(srv, wm);
            }
          }
        }

        if (diffMin === 0) {
          const marker = `${srv.id}:${dateKey}:${timeStr}:restart`;
          if (!this.sentMarkers.has(marker)) {
            this.sentMarkers.add(marker);
            await this.executeScheduledRestart(srv);
          }
        }
      }
    }

    if (this.sentMarkers.size > 500) {
      this.sentMarkers.clear();
    }
  }

  private async emitRconWarning(
    server: ScheduledServerDescriptor,
    minutesLeft: number
  ): Promise<void> {
    const template =
      server.scheduler?.warnMessageTemplate ||
      '[SERVER] Плановая перезагрузка сервера через {minutes} мин.';
    const text = template.replace(/\{minutes\}/gi, String(minutesLeft));
    this.onActionLog?.(`RCON предупреждение для ${server.name}: ${text}`);
    try {
      await this.sendRconSay?.(server, text);
    } catch {
      // ignore if server offline
    }
  }

  private async executeScheduledRestart(server: ScheduledServerDescriptor): Promise<void> {
    this.onActionLog?.(`Плановый рестарт сервера "${server.name}" на ноде ${server.nodeId}`);
    try {
      if (this.orchestrator.isNodeConnected(server.nodeId)) {
        await this.orchestrator.sendCommandToNode(server.nodeId, 'restart_server', {
          ...(server.fullConfig || {}),
          serverId: server.id,
          nodeId: server.nodeId,
          installPath: server.installPath,
          modsPath: server.modsPath,
          port: server.port,
          rconPort: server.rconPort,
          rconPassword: server.rconPassword,
          gameType: server.gameType,
        });
      }
      await this.notifyDiscord(server.discordWebhook, 'restart', {
        title: `Плановый рестарт: ${server.name}`,
        description: `Сервер успешно перезапущен по расписанию на ноде \`${server.nodeId}\`.`,
        color: 0x10b981,
        fields: [
          { name: 'Сервер', value: server.name, inline: true },
          { name: 'Нода', value: server.nodeId, inline: true },
        ],
      });
    } catch (err: any) {
      this.onActionLog?.(
        `Ошибка планового рестарта "${server.name}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
}
