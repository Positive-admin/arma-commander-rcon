import fs from 'fs';
import net from 'net';
import path from 'path';
import { sanitizeModerationConfigForClient } from '../../electron/modules/securityUtils.cjs';
import type { MySqlExecutor } from './nodeSettingsService';
import type { NodeOrchestrator } from './nodeOrchestrator';
import type { AdminAccount, ScheduledTask } from '../types/arma';
import {
  createDefaultBecConfig,
  createDefaultBecProfile,
  type BecAdminLevel,
  type BecAuditEntry,
  type BecChatCommandRule,
  type BecConfig,
  type BecProfileConfig,
  type BecTs3Config,
} from '../types/serverModeration';
import { getMoscowParts } from '../utils/moscowTime';

export interface BecEngineDependencies {
  db?: MySqlExecutor;
  orchestrator?: NodeOrchestrator;
  getServers: () => Promise<any[]>;
  getCloudState: () => any;
  executeRcon: (params: {
    serverId: string;
    ip?: string;
    port?: number;
    rconPassword?: string;
    command: string;
    isAutomated?: boolean;
  }) => Promise<any>;
  mutateDb: (params: { action: string; payload: any }) => Promise<any>;
  broadcastEvent: (eventType: string, data: any, meta?: any) => void;
  configFilePath?: string;
  logsRootDir?: string;
}

function escapeTs3Value(val: string): string {
  return String(val || '')
    .replace(/\\/g, '\\\\')
    .replace(/\//g, '\\/')
    .replace(/ /g, '\\s')
    .replace(/\|/g, '\\p')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function xmlEscape(val: string): string {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class ServerModerationEngine {
  private readonly deps: BecEngineDependencies;
  private readonly configFilePath: string;
  private readonly logsRootDir: string;
  private config: BecConfig;
  private auditLogs: BecAuditEntry[] = [];

  private schedulerTimer: NodeJS.Timeout | null = null;
  private rssTimer: NodeJS.Timeout | null = null;
  private lastRssCheckAtMs = 0;

  // Cooldowns & runtime trackers
  private readonly kickCooldowns = new Map<string, number>();
  private readonly lobbyIdleSince = new Map<string, number>();
  private readonly knownPlayersSeen = new Map<string, number>();
  private readonly badWordWarnings = new Map<string, number[]>();
  private readonly floodHistory = new Map<
    string,
    { timestamps: number[]; lastMsg: string; dupCount: number }
  >();
  private readonly lastTaskMinuteSlot = new Map<string, string>();
  private readonly taskStartDelayFired = new Set<string>();

  constructor(deps: BecEngineDependencies) {
    this.deps = deps;
    this.configFilePath =
      deps.configFilePath || path.resolve(process.cwd(), '.server-moderation-config.json');
    this.logsRootDir =
      deps.logsRootDir || path.resolve(process.cwd(), 'logs', 'server-moderation');
    this.config = this.loadConfigFromDisk();
  }

  public async init(): Promise<void> {
    await this.loadConfigFromMysqlIfAvailable();
    this.startBackgroundLoops();
  }

  public stop(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.rssTimer) {
      clearInterval(this.rssTimer);
      this.rssTimer = null;
    }
  }

  private loadConfigFromDisk(): BecConfig {
    try {
      if (fs.existsSync(this.configFilePath)) {
        const raw = fs.readFileSync(this.configFilePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.global) {
          return createDefaultBecConfig({
            global: createDefaultBecProfile(parsed.global),
            perServerOverrides: parsed.perServerOverrides || {},
            updatedAt: parsed.updatedAt,
            updatedBy: parsed.updatedBy,
          });
        }
      }
    } catch {
      // fallback to defaults
    }
    return createDefaultBecConfig();
  }

  private persistConfigToDisk(): void {
    try {
      fs.writeFileSync(
        this.configFilePath,
        JSON.stringify(this.config, null, 2),
        'utf8'
      );
    } catch {
      // ignore disk write failure
    }
  }

  private async ensureMysqlSettingsTable(): Promise<void> {
    if (!this.deps.db?.execute) return;
    await this.deps.db
      .execute(
        `CREATE TABLE IF NOT EXISTS \`arma_kv_settings\` (
          \`setting_key\` VARCHAR(128) NOT NULL PRIMARY KEY,
          \`setting_value\` LONGTEXT NOT NULL,
          \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`
      )
      .catch(() => {});
  }

  private async loadConfigFromMysqlIfAvailable(): Promise<void> {
    if (!this.deps.db) return;
    try {
      await this.ensureMysqlSettingsTable();
      const [rows] = await this.deps.db.query<any[]>(
        `SELECT \`setting_value\` FROM \`arma_kv_settings\` WHERE \`setting_key\` = 'bec_config' LIMIT 1`
      );
      if (Array.isArray(rows) && rows.length > 0 && rows[0]?.setting_value) {
        const parsed = JSON.parse(String(rows[0].setting_value));
        if (parsed && typeof parsed === 'object' && parsed.global) {
          this.config = createDefaultBecConfig({
            global: createDefaultBecProfile(parsed.global),
            perServerOverrides: parsed.perServerOverrides || {},
            updatedAt: parsed.updatedAt,
            updatedBy: parsed.updatedBy,
          });
          this.persistConfigToDisk();
        }
      }
    } catch {
      // fallback silently to disk config when MySQL not connected
    }
  }

  public getConfig(): BecConfig {
    return this.config;
  }

  public async updateConfig(
    nextConfig: Partial<BecConfig>,
    updatedBy = 'Admin'
  ): Promise<BecConfig> {
    const mergedGlobal = createDefaultBecProfile({
      ...this.config.global,
      ...(nextConfig.global || {}),
      nickValidation: {
        ...this.config.global.nickValidation,
        ...(nextConfig.global?.nickValidation || {}),
      },
      badWords: {
        ...this.config.global.badWords,
        ...(nextConfig.global?.badWords || {}),
      },
      floodControl: {
        ...this.config.global.floodControl,
        ...(nextConfig.global?.floodControl || {}),
      },
      whitelist: {
        ...this.config.global.whitelist,
        ...(nextConfig.global?.whitelist || {}),
      },
      reservedSlots: {
        ...this.config.global.reservedSlots,
        ...(nextConfig.global?.reservedSlots || {}),
      },
      lobbyIdle: {
        ...this.config.global.lobbyIdle,
        ...(nextConfig.global?.lobbyIdle || {}),
      },
      ts3: {
        ...this.config.global.ts3,
        ...(nextConfig.global?.ts3 || {}),
        username: nextConfig.global?.ts3?.username
          ? nextConfig.global.ts3.username
          : this.config.global.ts3.username,
        password: nextConfig.global?.ts3?.password
          ? nextConfig.global.ts3.password
          : this.config.global.ts3.password,
      },
      rss: {
        ...this.config.global.rss,
        ...(nextConfig.global?.rss || {}),
      },
      logging: {
        ...this.config.global.logging,
        ...(nextConfig.global?.logging || {}),
      },
    });

    let mergedOverrides = this.config.perServerOverrides || {};
    if (nextConfig.perServerOverrides !== undefined && nextConfig.perServerOverrides) {
      mergedOverrides = {};
      for (const [sid, prof] of Object.entries(nextConfig.perServerOverrides)) {
        if (!prof || typeof prof !== 'object') continue;
        const prevProf = this.config.perServerOverrides?.[sid];
        const nextProfCopy: any = { ...prof };
        if (nextProfCopy.ts3 && typeof nextProfCopy.ts3 === 'object') {
          nextProfCopy.ts3 = {
            ...(prevProf?.ts3 || {}),
            ...nextProfCopy.ts3,
            username: nextProfCopy.ts3.username
              ? nextProfCopy.ts3.username
              : prevProf?.ts3?.username || '',
            password: nextProfCopy.ts3.password
              ? nextProfCopy.ts3.password
              : prevProf?.ts3?.password || '',
          };
        }
        mergedOverrides[sid] = nextProfCopy;
      }
    }

    this.config = {
      global: mergedGlobal,
      perServerOverrides: mergedOverrides,
      updatedAt: new Date().toISOString(),
      updatedBy,
    };

    this.persistConfigToDisk();

    if (this.deps.db?.execute) {
      try {
        await this.ensureMysqlSettingsTable();
        await this.deps.db.execute(
          `INSERT INTO \`arma_kv_settings\` (\`setting_key\`, \`setting_value\`)
           VALUES ('bec_config', ?)
           ON DUPLICATE KEY UPDATE \`setting_value\` = VALUES(\`setting_value\`)`,
          [JSON.stringify(this.config)]
        );
      } catch {
        // ignore if offline
      }
    }

    this.deps.broadcastEvent('bec:config_updated', {
      config: sanitizeModerationConfigForClient(this.config),
      updatedBy,
      timestamp: Date.now(),
    });

    return this.config;
  }

  public getEffectiveProfile(serverId?: string): BecProfileConfig {
    const g = this.config.global;
    if (!serverId) return g;
    const ov = this.config.perServerOverrides?.[serverId];
    if (!ov) return g;

    return {
      ...g,
      enabled: ov.enabled !== undefined ? ov.enabled : g.enabled,
      nickValidation: ov.nickValidation
        ? { ...g.nickValidation, ...ov.nickValidation }
        : g.nickValidation,
      badWords: ov.badWords ? { ...g.badWords, ...ov.badWords } : g.badWords,
      floodControl: ov.floodControl
        ? { ...g.floodControl, ...ov.floodControl }
        : g.floodControl,
      whitelist: ov.whitelist ? { ...g.whitelist, ...ov.whitelist } : g.whitelist,
      reservedSlots: ov.reservedSlots
        ? { ...g.reservedSlots, ...ov.reservedSlots }
        : g.reservedSlots,
      lobbyIdle: ov.lobbyIdle ? { ...g.lobbyIdle, ...ov.lobbyIdle } : g.lobbyIdle,
      commands: Array.isArray(ov.commands) ? ov.commands : g.commands,
      adminOverrides: Array.isArray(ov.adminOverrides)
        ? ov.adminOverrides
        : g.adminOverrides,
      ts3: ov.ts3 ? { ...g.ts3, ...ov.ts3 } : g.ts3,
      rss: ov.rss ? { ...g.rss, ...ov.rss } : g.rss,
      logging: ov.logging ? { ...g.logging, ...ov.logging } : g.logging,
    };
  }

  public getAuditLogs(): BecAuditEntry[] {
    return [...this.auditLogs];
  }

  public clearAuditLogs(): void {
    this.auditLogs = [];
  }

  private pushAuditLog(entry: Omit<BecAuditEntry, 'id' | 'timestamp' | 'createdAt'>): void {
    const full: BecAuditEntry = {
      id: `bec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: Date.now(),
      createdAt: new Date().toISOString(),
      ...entry,
    };
    this.auditLogs = [full, ...this.auditLogs].slice(0, 300);
    this.deps.broadcastEvent('bec:audit_entry', full, {
      serverId: full.serverId,
      serverName: full.serverName,
    });
  }

  private resolveAdminAccounts(): AdminAccount[] {
    const state = this.deps.getCloudState();
    return Array.isArray(state?.adminAccounts) ? state.adminAccounts : [];
  }

  private resolvePlayerAccessLevel(
    playerGuid: string,
    playerName: string,
    profile: BecProfileConfig,
    adminAccounts: AdminAccount[]
  ): { level: BecAdminLevel; title: string; account?: AdminAccount } {
    const cleanGuid = String(playerGuid || '').trim().toLowerCase();
    const validGuid =
      cleanGuid &&
      !cleanGuid.startsWith('connecting-') &&
      !cleanGuid.startsWith('a2s-') &&
      cleanGuid !== 'player-chat';

    if (validGuid) {
      const ov = (profile.adminOverrides || []).find(
        (o) => String(o.guid || '').trim().toLowerCase() === cleanGuid
      );
      if (ov) {
        return { level: ov.level, title: ov.name || `Уровень ${ov.level}` };
      }
      const acc = adminAccounts.find(
        (a) =>
          a &&
          a.isActive !== false &&
          String(a.playerGuid || '').trim().toLowerCase() === cleanGuid
      );
      if (acc) {
        const level: BecAdminLevel =
          acc.role === 'master'
            ? 0
            : acc.role === 'senior'
            ? 1
            : acc.role === 'admin'
            ? 2
            : 3;
        return { level, title: acc.nickname || acc.login, account: acc };
      }
    }

    // Fallback check by dossier GUID if name is matched
    const state = this.deps.getCloudState();
    const dossiers = Array.isArray(state?.dossiers) ? state.dossiers : [];
    const matchedDossier = dossiers.find(
      (d: any) =>
        d &&
        String(d.currentNickname || '').toLowerCase() ===
          String(playerName || '').trim().toLowerCase()
    );
    const dosGuid = String(matchedDossier?.playerGuid || '').trim().toLowerCase();
    if (dosGuid && !dosGuid.startsWith('connecting-') && !dosGuid.startsWith('a2s-')) {
      const ov = (profile.adminOverrides || []).find(
        (o) => String(o.guid || '').trim().toLowerCase() === dosGuid
      );
      if (ov) return { level: ov.level, title: ov.name || `Уровень ${ov.level}` };
      const acc = adminAccounts.find(
        (a) =>
          a &&
          a.isActive !== false &&
          String(a.playerGuid || '').trim().toLowerCase() === dosGuid
      );
      if (acc) {
        const level: BecAdminLevel =
          acc.role === 'master'
            ? 0
            : acc.role === 'senior'
            ? 1
            : acc.role === 'admin'
            ? 2
            : 3;
        return { level, title: acc.nickname || acc.login, account: acc };
      }
    }

    return { level: 99, title: 'Игрок' };
  }

  private async sendServerRcon(
    server: any,
    session: any,
    command: string
  ): Promise<any> {
    if (session && typeof session.sendCommand === 'function') {
      return session.sendCommand(command).catch(() => '');
    }
    if (server?.id) {
      return this.deps.executeRcon({
        serverId: String(server.id),
        ip: server.ip,
        port: server.rconPort ?? server.rcon_port,
        rconPassword: server.rconPassword ?? server.rcon_password,
        command,
        isAutomated: true,
      });
    }
    return '';
  }

  private shouldThrottleKick(key: string, cooldownMs = 20_000): boolean {
    const now = Date.now();
    const prev = this.kickCooldowns.get(key) || 0;
    if (now - prev < cooldownMs) return true;
    this.kickCooldowns.set(key, now);
    return false;
  }

  // ===========================================================================
  // 1. LIVE PLAYERS HOOK (Nick Validation, Whitelist, SlotLimit, LobbyIdle)
  // ===========================================================================
  public async handlePlayersPoll(ctx: {
    server: any;
    session: any;
    players: any[];
    isAuthoritative?: boolean;
    adminAccounts?: AdminAccount[];
  }): Promise<void> {
    const { server, session, players } = ctx;
    if (!server || !server.id || !Array.isArray(players)) return;

    const srvId = String(server.id);
    const srvName = String(server.name || srvId);
    const profile = this.getEffectiveProfile(srvId);
    if (!profile.enabled) return;

    const adminAccounts =
      Array.isArray(ctx.adminAccounts) && ctx.adminAccounts.length > 0
        ? ctx.adminAccounts
        : this.resolveAdminAccounts();

    const nowMs = Date.now();
    const vipGuids = new Set(
      (profile.reservedSlots.vipEntries || [])
        .map((v) => String(v.guid || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const whitelistGuids = new Set(
      (profile.whitelist.entries || [])
        .map((w) => String(w.guid || '').trim().toLowerCase())
        .filter(Boolean)
    );

    const activePlayerKeys = new Set<string>();
    const maxPlayers = Math.max(1, Number(server.maxPlayers) || 64);
    const reservedCount = Math.max(0, Number(profile.reservedSlots.reservedCount) || 0);
    const slotThreshold = Math.max(1, maxPlayers - reservedCount);
    const isOverSlotLimit =
      profile.reservedSlots.enabled &&
      reservedCount > 0 &&
      players.length > slotThreshold;

    for (const p of players) {
      if (!p || !p.name) continue;
      const slotId = typeof p.slotId === 'number' ? p.slotId : -1;
      if (slotId < 0) continue;

      const rawName = String(p.name || '').trim();
      const rawGuid = String(p.guid || '').trim();
      const guidLower = rawGuid.toLowerCase();
      const isRealGuid =
        Boolean(guidLower) &&
        !guidLower.startsWith('connecting-') &&
        !guidLower.startsWith('a2s-');

      const playerKey = `${srvId}:${isRealGuid ? guidLower : `slot-${slotId}`}`;
      activePlayerKeys.add(playerKey);

      const firstSeenMs = this.knownPlayersSeen.get(playerKey) || nowMs;
      if (!this.knownPlayersSeen.has(playerKey)) {
        this.knownPlayersSeen.set(playerKey, nowMs);
      }

      const access = this.resolvePlayerAccessLevel(
        rawGuid,
        rawName,
        profile,
        adminAccounts
      );
      const isAdmin = access.level <= 3;
      const isVip = isRealGuid && vipGuids.has(guidLower);

      // A. Extended BEC Nickname Validation (Length, ASCII, Disallowed Characters)
      const nv = profile.nickValidation;
      if (nv.enabled && !(nv.protectAdmins && isAdmin)) {
        let nickViolationReason = '';
        const minLen = Math.max(1, Number(nv.minLength) || 2);
        const maxLen = Math.max(minLen, Number(nv.maxLength) || 28);

        if (rawName.length < minLen || rawName.length > maxLen) {
          nickViolationReason = (
            nv.customLengthKickReason ||
            'Длина ника должна быть от {min} до {max} символов'
          )
            .replace(/\{min\}/g, String(minLen))
            .replace(/\{max\}/g, String(maxLen));
        } else if (nv.asciiOnly && /[^\x20-\x7E]/.test(rawName)) {
          nickViolationReason =
            'Разрешены только латинские (ASCII) символы в никнейме.';
        } else if (nv.disallowChars && nv.disallowChars.trim()) {
          const forbiddenSet = new Set(Array.from(nv.disallowChars));
          const foundChars = Array.from(
            new Set(Array.from(rawName).filter((ch) => forbiddenSet.has(ch)))
          );
          if (foundChars.length > 0) {
            nickViolationReason = (
              nv.customCharsKickReason ||
              'Никнейм содержит запрещённые символы ({chars})'
            ).replace(/\{chars\}/g, foundChars.join(' '));
          }
        }

        if (
          nickViolationReason &&
          !this.shouldThrottleKick(`nickrule:${playerKey}`)
        ) {
          await this.sendServerRcon(
            server,
            session,
            `kick ${slotId} [Модерация] ${nickViolationReason}`
          );
          if (nv.announceInGlobalChat) {
            await this.sendServerRcon(
              server,
              session,
              `say -1 [Модерация]: Игрок ${rawName} кикнут — ${nickViolationReason}`
            );
          }
          this.pushAuditLog({
            serverId: srvId,
            serverName: srvName,
            category: 'nick_rule',
            action: 'kick',
            playerName: rawName,
            playerGuid: rawGuid,
            detail: nickViolationReason,
          });
          continue;
        }
      }

      // B. GUID Whitelist Enforcement
      if (profile.whitelist.enabled && isRealGuid) {
        const allowedByAdmin = profile.whitelist.autoAllowAdmins && isAdmin;
        const allowedByList = whitelistGuids.has(guidLower);
        if (
          !allowedByAdmin &&
          !allowedByList &&
          !this.shouldThrottleKick(`wl:${playerKey}`)
        ) {
          const reason =
            profile.whitelist.kickMessage ||
            '[Whitelist] Вы не внесены в белый список сервера.';
          await this.sendServerRcon(server, session, `kick ${slotId} ${reason}`);
          this.pushAuditLog({
            serverId: srvId,
            serverName: srvName,
            category: 'whitelist',
            action: 'kick',
            playerName: rawName,
            playerGuid: rawGuid,
            detail: reason,
          });
          continue;
        }
      }

      // C. Reserved Slots (SlotLimit): kick newly joining non-VIP / non-admin above limit
      if (isOverSlotLimit) {
        const exempt =
          (profile.reservedSlots.autoExemptAdmins && isAdmin) || isVip;
        const isFreshJoiner = nowMs - firstSeenMs <= 60_000;
        if (!exempt && isFreshJoiner && !this.shouldThrottleKick(`slot:${playerKey}`)) {
          const reason =
            profile.reservedSlots.kickMessage ||
            '[Слоты] Последние слоты зарезервированы для VIP и администрации.';
          await this.sendServerRcon(server, session, `kick ${slotId} ${reason}`);
          this.pushAuditLog({
            serverId: srvId,
            serverName: srvName,
            category: 'reserved_slot',
            action: 'kick',
            playerName: rawName,
            playerGuid: rawGuid,
            detail: `Онлайн ${players.length}/${maxPlayers} (резерв ${reservedCount}): ${reason}`,
          });
          continue;
        }
      }

      // D. Lobby Idle Kicker (KickLobbyIdlers >= 60s)
      if (profile.lobbyIdle.enabled) {
        const isLobby =
          p.connectionState === 'lobby' || p.isAlive === false;
        const isExempt =
          (profile.lobbyIdle.exemptAdmins && isAdmin) ||
          (profile.lobbyIdle.exemptVip && isVip);

        if (isLobby && !isExempt) {
          const startedLobbyAt = this.lobbyIdleSince.get(playerKey) || nowMs;
          if (!this.lobbyIdleSince.has(playerKey)) {
            this.lobbyIdleSince.set(playerKey, nowMs);
          }
          const maxIdleSec = Math.max(
            60,
            Number(profile.lobbyIdle.maxIdleSeconds) || 300
          );
          const idleSec = Math.floor((nowMs - startedLobbyAt) / 1000);
          if (
            idleSec >= maxIdleSec &&
            !this.shouldThrottleKick(`lobby:${playerKey}`, 30_000)
          ) {
            const reason = (
              profile.lobbyIdle.kickMessage ||
              '[Лобби] Кик за длительное бездействие в лобби (>{seconds} сек).'
            ).replace(/\{seconds\}/g, String(maxIdleSec));
            await this.sendServerRcon(server, session, `kick ${slotId} ${reason}`);
            this.lobbyIdleSince.delete(playerKey);
            this.pushAuditLog({
              serverId: srvId,
              serverName: srvName,
              category: 'lobby_idle',
              action: 'kick',
              playerName: rawName,
              playerGuid: rawGuid,
              detail: `Простой в лобби ${idleSec}с (лимит ${maxIdleSec}с)`,
            });
          }
        } else {
          this.lobbyIdleSince.delete(playerKey);
        }
      } else {
        this.lobbyIdleSince.delete(playerKey);
      }
    }

    // Garbage-collect lobby/seen state for disconnected players on this server
    const prefix = `${srvId}:`;
    for (const k of Array.from(this.lobbyIdleSince.keys())) {
      if (k.startsWith(prefix) && !activePlayerKeys.has(k)) {
        this.lobbyIdleSince.delete(k);
      }
    }
    for (const k of Array.from(this.knownPlayersSeen.keys())) {
      if (k.startsWith(prefix) && !activePlayerKeys.has(k)) {
        this.knownPlayersSeen.delete(k);
      }
    }
  }

  // ===========================================================================
  // 2. LIVE CHAT HOOK (!Commands, BadWords, AsciiChatOnly, FloodControl, Logs)
  // ===========================================================================
  public async handleChatMessage(ctx: {
    server: any;
    session: any;
    chat: {
      channel: string;
      senderName: string;
      senderGuid: string;
      message: string;
      timestamp?: number;
      createdAt?: string;
    };
    adminAccounts?: AdminAccount[];
    dossiers?: any[];
  }): Promise<void> {
    const { server, session, chat } = ctx;
    if (!server || !server.id || !chat || !chat.message) return;

    const srvId = String(server.id);
    const srvName = String(server.name || srvId);
    const profile = this.getEffectiveProfile(srvId);
    if (!profile.enabled) return;

    const senderName = String(chat.senderName || '').trim();
    const message = String(chat.message || '').trim();
    if (!senderName || !message) return;
    if (
      senderName.startsWith('[СИСТЕМА') ||
      senderName.startsWith('[BATTLEYE') ||
      senderName.startsWith('[Админ')
    ) {
      return;
    }

    // 1. [ChatChannelFiles] Per-channel chat file logging
    if (profile.logging.chatChannelFiles) {
      this.appendChannelChatLog(srvId, chat.channel || 'global', senderName, message);
    }

    // Resolve live slot & real GUID for sender
    const livePlayers: any[] = Array.isArray(session?.lastKnownPlayers)
      ? session.lastKnownPlayers
      : [];
    const matchedLive = livePlayers.find(
      (p) =>
        p &&
        String(p.name || '').trim().toLowerCase() === senderName.toLowerCase()
    );
    const slotId = typeof matchedLive?.slotId === 'number' ? matchedLive.slotId : -1;
    const resolvedGuid =
      matchedLive?.guid && !String(matchedLive.guid).startsWith('connecting-')
        ? String(matchedLive.guid)
        : String(chat.senderGuid || '').trim();

    const adminAccounts =
      Array.isArray(ctx.adminAccounts) && ctx.adminAccounts.length > 0
        ? ctx.adminAccounts
        : this.resolveAdminAccounts();
    const access = this.resolvePlayerAccessLevel(
      resolvedGuid,
      senderName,
      profile,
      adminAccounts
    );
    const isAdmin = access.level <= 3;

    // 2. In-game '!' Command Processing
    if (message.startsWith('!')) {
      const handled = await this.tryExecuteChatCommand({
        server,
        session,
        profile,
        senderName,
        senderGuid: resolvedGuid,
        slotId,
        rawMessage: message,
        accessLevel: access.level,
        livePlayers,
        adminAccounts,
      });
      if (handled) return;
    }

    // 3. BadWords & AsciiChatOnly Filter
    if (
      profile.badWords.enabled &&
      !(profile.badWords.protectAdmins && isAdmin)
    ) {
      const violation = this.checkBadWordViolation(message, profile);
      if (violation) {
        const playerKey = `${srvId}:${
          resolvedGuid && !resolvedGuid.startsWith('connecting-') && resolvedGuid !== 'player-chat'
            ? resolvedGuid.toLowerCase()
            : senderName.toLowerCase()
        }`;
        const now = Date.now();
        const expiryMs =
          Math.max(1, Number(profile.badWords.warningExpiryMinutes) || 30) * 60_000;
        const maxWarn = Math.max(1, Number(profile.badWords.maxWarnings) || 3);
        const existing = (this.badWordWarnings.get(playerKey) || []).filter(
          (ts) => now - ts < expiryMs
        );
        existing.push(now);
        this.badWordWarnings.set(playerKey, existing);
        const warnCount = existing.length;

        if (warnCount >= maxWarn) {
          this.badWordWarnings.delete(playerKey);
          const kickReason = (
            profile.badWords.kickReasonTemplate ||
            '[Модерация] Лимит предупреждений ({max}/{max}) за нарушения в чате'
          )
            .replace(/\{max\}/g, String(maxWarn))
            .replace(/\{player\}/g, senderName);

          if (slotId >= 0) {
            if (profile.badWords.autoBanOnMaxWarnings) {
              const banMin = Math.max(1, Number(profile.badWords.banMinutes) || 60);
              await this.sendServerRcon(
                server,
                session,
                `ban ${slotId} ${banMin} ${kickReason}`
              );
              await this.recordAutoBan(
                server,
                senderName,
                resolvedGuid,
                matchedLive?.ipAddress || '',
                banMin,
                kickReason
              );
            } else {
              await this.sendServerRcon(
                server,
                session,
                `kick ${slotId} ${kickReason}`
              );
            }
          }
          if (profile.badWords.announceInGlobalChat) {
            await this.sendServerRcon(
              server,
              session,
              `say -1 [Модерация]: Игрок ${senderName} наказан (${violation}).`
            );
          }
          this.pushAuditLog({
            serverId: srvId,
            serverName: srvName,
            category: 'bad_word',
            action: profile.badWords.autoBanOnMaxWarnings ? 'ban' : 'kick',
            playerName: senderName,
            playerGuid: resolvedGuid,
            detail: `${violation} — предупреждение ${warnCount}/${maxWarn}`,
          });
          if (profile.ts3.enabled && profile.ts3.notifyModeration) {
            this.sendTs3Notification(
              profile.ts3,
              `[Модерация ${srvName}] Игрок ${senderName} кикнут/забанен (${violation})`
            ).catch(() => {});
          }
        } else {
          const warnMsg = (
            profile.badWords.warningMessageTemplate ||
            '[Предупреждение {warn}/{max}] {player}, соблюдайте правила чата!'
          )
            .replace(/\{warn\}/g, String(warnCount))
            .replace(/\{max\}/g, String(maxWarn))
            .replace(/\{player\}/g, senderName);

          const targetSlot = slotId >= 0 ? slotId : -1;
          await this.sendServerRcon(server, session, `say ${targetSlot} ${warnMsg}`);
          this.pushAuditLog({
            serverId: srvId,
            serverName: srvName,
            category: 'bad_word',
            action: 'warn',
            playerName: senderName,
            playerGuid: resolvedGuid,
            detail: `${violation} (${warnCount}/${maxWarn}): "${message.slice(0, 80)}"`,
          });
        }
        return;
      }
    }

    // 4. RCON FloodControl (Sliding Window + Consecutive Duplicates)
    if (
      profile.floodControl.enabled &&
      !(profile.floodControl.protectAdmins && isAdmin)
    ) {
      const playerKey = `${srvId}:${senderName.toLowerCase()}`;
      const now = Date.now();
      const windowMs =
        Math.max(2, Number(profile.floodControl.windowSeconds) || 10) * 1000;
      const maxMsgs = Math.max(2, Number(profile.floodControl.maxMessages) || 5);
      const maxDups = Math.max(2, Number(profile.floodControl.maxDuplicates) || 3);

      const rec = this.floodHistory.get(playerKey) || {
        timestamps: [],
        lastMsg: '',
        dupCount: 0,
      };
      rec.timestamps = rec.timestamps.filter((t) => now - t <= windowMs);
      rec.timestamps.push(now);

      const normMsg = message.toLowerCase();
      if (rec.lastMsg === normMsg) {
        rec.dupCount += 1;
      } else {
        rec.lastMsg = normMsg;
        rec.dupCount = 1;
      }
      this.floodHistory.set(playerKey, rec);

      const isRateFlood = rec.timestamps.length > maxMsgs;
      const isDupFlood = rec.dupCount >= maxDups;
      if (isRateFlood || isDupFlood) {
        this.floodHistory.delete(playerKey);
        const reasonDetail = isDupFlood
          ? `Повтор сообщения ${maxDups}+ раза подряд`
          : `Слишком частая отправка (${rec.timestamps.length} сообщ. за ${Math.round(
              windowMs / 1000
            )}с)`;

        if (profile.floodControl.action === 'kick' && slotId >= 0) {
          const kickText =
            profile.floodControl.kickReason ||
            '[Антифлуд] Кик за флуд в чате';
          await this.sendServerRcon(server, session, `kick ${slotId} ${kickText}`);
          this.pushAuditLog({
            serverId: srvId,
            serverName: srvName,
            category: 'flood',
            action: 'kick',
            playerName: senderName,
            playerGuid: resolvedGuid,
            detail: reasonDetail,
          });
        } else {
          const warnText = (
            profile.floodControl.warningMessage ||
            '[Антифлуд] {player}, прекратите спам в чат!'
          ).replace(/\{player\}/g, senderName);
          await this.sendServerRcon(
            server,
            session,
            `say ${slotId >= 0 ? slotId : -1} ${warnText}`
          );
          this.pushAuditLog({
            serverId: srvId,
            serverName: srvName,
            category: 'flood',
            action: 'warn',
            playerName: senderName,
            playerGuid: resolvedGuid,
            detail: reasonDetail,
          });
        }
      }
    }
  }

  private checkBadWordViolation(
    message: string,
    profile: BecProfileConfig
  ): string | null {
    if (profile.badWords.asciiChatOnly) {
      const allowedExtras = new Set(Array.from(profile.badWords.ignoreChatChars || ''));
      for (const ch of Array.from(message)) {
        const code = ch.charCodeAt(0);
        const isAsciiPrintable = code >= 0x20 && code <= 0x7e;
        if (!isAsciiPrintable && !allowedExtras.has(ch)) {
          return `Запрещённый символ "${ch}" (AsciiChatOnly)`;
        }
      }
    }

    const msgLower = message.toLowerCase();
    for (const rule of profile.badWords.rules || []) {
      if (!rule || rule.enabled === false) continue;
      const pat = String(rule.pattern || '').trim();
      if (!pat) continue;
      if (rule.matchType === 'exact') {
        if (msgLower === pat.toLowerCase()) {
          return `Запрещённая фраза "${pat}"`;
        }
      } else if (rule.matchType === 'regex') {
        try {
          const re = new RegExp(pat, 'i');
          if (re.test(message)) return `Совпадение фильтра /${pat}/`;
        } catch {
          // ignore invalid regex
        }
      } else {
        if (msgLower.includes(pat.toLowerCase())) {
          return `Запрещённое слово "${pat}"`;
        }
      }
    }
    return null;
  }

  // ===========================================================================
  // 3. IN-GAME '!' COMMAND ENGINE (Commands.xml)
  // ===========================================================================
  public async tryExecuteChatCommand(ctx: {
    server: any;
    session: any;
    profile: BecProfileConfig;
    senderName: string;
    senderGuid: string;
    slotId: number;
    rawMessage: string;
    accessLevel: BecAdminLevel;
    livePlayers: any[];
    adminAccounts: AdminAccount[];
  }): Promise<boolean> {
    const {
      server,
      session,
      profile,
      senderName,
      senderGuid,
      slotId,
      rawMessage,
      accessLevel,
      livePlayers,
      adminAccounts,
    } = ctx;

    const parts = rawMessage.trim().split(/\s+/);
    const cmdToken = (parts[0] || '').toLowerCase();
    const args = parts.slice(1);
    const argsJoined = args.join(' ');

    const matchedCmd: BecChatCommandRule | undefined = (profile.commands || []).find(
      (c) =>
        c &&
        c.enabled !== false &&
        (c.command.toLowerCase() === cmdToken ||
          (Array.isArray(c.aliases) &&
            c.aliases.some((a) => a.toLowerCase() === cmdToken)))
    );

    if (!matchedCmd) return false;

    const srvId = String(server.id);
    const srvName = String(server.name || srvId);
    const replyTarget = matchedCmd.announceGlobal || slotId < 0 ? -1 : slotId;

    if (accessLevel > matchedCmd.minLevel) {
      await this.sendServerRcon(
        server,
        session,
        `say ${slotId >= 0 ? slotId : -1} [Команды] Недостаточно прав для ${matchedCmd.command} (требуется уровень <= ${matchedCmd.minLevel}).`
      );
      this.pushAuditLog({
        serverId: srvId,
        serverName: srvName,
        category: 'chat_command',
        action: 'blocked',
        playerName: senderName,
        playerGuid: senderGuid,
        detail: `Отказано в доступе к ${matchedCmd.command} (уровень игрока ${accessLevel}, нужен <= ${matchedCmd.minLevel})`,
      });
      return true;
    }

    let replyText = '';
    let executedRcon = '';

    switch (matchedCmd.actionType) {
      case 'builtin_help': {
        const available = (profile.commands || [])
          .filter((c) => c.enabled !== false && accessLevel <= c.minLevel)
          .map((c) => c.command)
          .join(', ');
        replyText = `[Команды]: ${available || 'нет доступных команд'}`;
        break;
      }
      case 'builtin_uptime': {
        const uptimeStr =
          server.serverUptimeFormatted || server.uptime || 'активен';
        const mission = server.mission || 'не указана';
        replyText = `[Статус] Сервер: ${srvName} | Аптайм: ${uptimeStr} | Миссия: ${mission}`;
        break;
      }
      case 'builtin_admins': {
        const onlineAdmins = livePlayers.filter((p) => {
          const acc = this.resolvePlayerAccessLevel(
            p.guid,
            p.name,
            profile,
            adminAccounts
          );
          return acc.level <= 3;
        });
        replyText =
          onlineAdmins.length > 0
            ? `[Админы онлайн (${onlineAdmins.length})]: ${onlineAdmins
                .map((a) => a.name)
                .join(', ')}`
            : '[Админы] Администраторов сейчас нет на сервере.';
        break;
      }
      case 'builtin_players': {
        const count = livePlayers.length;
        const max = Number(server.maxPlayers) || 64;
        const fps = Number(server.serverFps) || 0;
        replyText = `[Онлайн] Игроков: ${count}/${max}${fps > 0 ? ` | Server FPS: ${fps}` : ''}`;
        break;
      }
      case 'builtin_rules':
      case 'reply_text': {
        replyText = (
          matchedCmd.responseTemplate ||
          '[ПРАВИЛА] Соблюдайте правила сервера и уважайте других игроков.'
        )
          .replace(/\{player\}/g, senderName)
          .replace(/\{server\}/g, srvName)
          .replace(/\{args\}/g, argsJoined);
        break;
      }
      case 'builtin_kick': {
        const target = this.findLivePlayerByArg(livePlayers, args[0]);
        if (!target) {
          replyText = `[Сервер] Игрок "${args[0] || ''}" не найден онлайн.`;
          break;
        }
        const reason = args.slice(1).join(' ') || `Кик администратором ${senderName}`;
        executedRcon = `kick ${target.slotId} ${reason}`;
        await this.sendServerRcon(server, session, executedRcon);
        replyText = `[Сервер] Админ ${senderName} кикнул ${target.name} (${reason}).`;
        break;
      }
      case 'builtin_ban': {
        const target = this.findLivePlayerByArg(livePlayers, args[0]);
        if (!target) {
          replyText = `[Сервер] Игрок "${args[0] || ''}" не найден онлайн.`;
          break;
        }
        const durationMin = Math.max(0, Number(args[1]) || 0);
        const reason =
          args.slice(2).join(' ') || `Бан администратором ${senderName}`;
        const cleanGuid = String(target.guid || '').trim();
        const isRealGuid =
          /^[a-f0-9]{16,64}$/i.test(cleanGuid) &&
          !/^(?:a2s-|ban-guid-|connecting-|reforger-|pending|nick-)/i.test(cleanGuid);
        if (isRealGuid) {
          executedRcon = `addBan ${cleanGuid} ${durationMin} ${reason}`;
          await this.sendServerRcon(server, session, executedRcon);
          await this.sendServerRcon(server, session, 'writeBans');
          await this.sendServerRcon(server, session, 'loadBans');
          if (typeof target.slotId === 'number' && target.slotId >= 0) {
            await this.sendServerRcon(server, session, `kick ${target.slotId} Забанен: ${reason}`);
          }
        } else {
          executedRcon = `ban ${target.slotId} ${durationMin} ${reason}`;
          await this.sendServerRcon(server, session, executedRcon);
        }
        await this.recordAutoBan(
          server,
          target.name,
          target.guid,
          target.ipAddress || '',
          durationMin,
          reason,
          senderName
        );
        replyText = `[Сервер] Админ ${senderName} забанил ${target.name} (${
          durationMin === 0 ? 'навсегда' : `${durationMin} мин`
        }).`;
        if (profile.ts3.enabled && profile.ts3.notifyBans) {
          this.sendTs3Notification(
            profile.ts3,
            `[BAN ${srvName}] ${target.name} забанен админом ${senderName}: ${reason}`
          ).catch(() => {});
        }
        break;
      }
      case 'builtin_say': {
        if (!argsJoined) {
          replyText = `[Сервер] Укажите текст: ${matchedCmd.command} <сообщение>`;
          break;
        }
        executedRcon = `say -1 [${senderName}]: ${argsJoined}`;
        await this.sendServerRcon(server, session, executedRcon);
        break;
      }
      case 'builtin_lock': {
        executedRcon = '#lock';
        await this.sendServerRcon(server, session, executedRcon);
        replyText = `[Сервер] Сервер заблокирован командой администратора ${senderName}.`;
        break;
      }
      case 'builtin_unlock': {
        executedRcon = '#unlock';
        await this.sendServerRcon(server, session, executedRcon);
        replyText = `[Сервер] Сервер разблокирован администратором ${senderName}.`;
        break;
      }
      case 'builtin_restart': {
        executedRcon = '#restart';
        await this.sendServerRcon(server, session, executedRcon);
        replyText = `[Сервер] Перезапуск миссии/сервера инициирован ${senderName}.`;
        break;
      }
      case 'builtin_mission': {
        if (!argsJoined) {
          replyText = '[Сервер] Укажите имя миссии: !mission <template>';
          break;
        }
        executedRcon = `#mission ${argsJoined}`;
        await this.sendServerRcon(server, session, executedRcon);
        replyText = `[Сервер] Смена миссии на "${argsJoined}" инициирована ${senderName}.`;
        break;
      }
      case 'rcon_template': {
        const tpl = (matchedCmd.rconTemplate || '').trim();
        if (tpl) {
          executedRcon = tpl
            .replace(/\{args\}/g, argsJoined)
            .replace(/\{player\}/g, senderName)
            .replace(/\{slot\}/g, String(slotId));
          await this.sendServerRcon(server, session, executedRcon);
        }
        if (matchedCmd.responseTemplate) {
          replyText = matchedCmd.responseTemplate
            .replace(/\{args\}/g, argsJoined)
            .replace(/\{player\}/g, senderName);
        }
        break;
      }
    }

    if (replyText) {
      await this.sendServerRcon(server, session, `say ${replyTarget} ${replyText}`);
    }

    this.pushAuditLog({
      serverId: srvId,
      serverName: srvName,
      category: 'chat_command',
      action: 'command',
      playerName: senderName,
      playerGuid: senderGuid,
      detail: `Выполнена команда: ${rawMessage}`,
      commandExecuted: executedRcon || replyText,
    });

    return true;
  }

  private findLivePlayerByArg(livePlayers: any[], arg?: string): any | null {
    const clean = String(arg || '').trim();
    if (!clean) return null;
    if (/^\d+$/.test(clean)) {
      const slotNum = Number(clean);
      const bySlot = livePlayers.find((p) => Number(p?.slotId) === slotNum);
      if (bySlot) return bySlot;
    }
    const lower = clean.toLowerCase();
    return (
      livePlayers.find((p) => String(p?.name || '').toLowerCase() === lower) ||
      livePlayers.find((p) => String(p?.name || '').toLowerCase().includes(lower)) ||
      null
    );
  }

  private async recordAutoBan(
    server: any,
    playerName: string,
    playerGuid: string,
    ipAddress: string,
    durationMin: number,
    reason: string,
    bannedBy = 'AutoMod'
  ): Promise<void> {
    try {
      const now = Date.now();
      const expiresAt =
        durationMin > 0
          ? new Date(now + durationMin * 60_000).toISOString()
          : 'Никогда';
      await this.deps.mutateDb({
        action: 'saveBan',
        payload: {
          id: `ban-bec-${now}`,
          playerGuid: playerGuid || '',
          steamId: '',
          playerName,
          banType: 'guid',
          targetGuid: playerGuid || '',
          targetIp: ipAddress || '',
          ipAddress: ipAddress || '',
          reason,
          duration: durationMin > 0 ? `${durationMin} мин.` : 'Перманентный',
          bannedBy,
          bannedAt: new Date(now).toISOString(),
          expiresAt,
          serverId: String(server.id),
          serverName: String(server.name || server.id),
          active: true,
        },
      });
    } catch {
      // ignore if DB unreachable
    }
  }

  private appendChannelChatLog(
    serverId: string,
    channel: string,
    senderName: string,
    message: string
  ): void {
    try {
      const safeSrv = serverId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeChan = String(channel || 'global').replace(/[^a-zA-Z0-9_-]/g, '_');
      const dir = path.join(this.logsRootDir, 'chat', safeSrv);
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, `${safeChan}.log`);
      const line = `${new Date().toISOString()} [${safeChan.toUpperCase()}] ${senderName}: ${message}\n`;
      fs.appendFileSync(filePath, line, 'utf8');
    } catch {
      // ignore filesystem write errors
    }
  }

  // ===========================================================================
  // 4. TEAMSPEAK 3 SERVERQUERY CLIENT (BEC Ts3 Plugin)
  // ===========================================================================
  public async sendTs3Notification(
    ts3: BecTs3Config,
    message: string
  ): Promise<{ success: boolean; log: string }> {
    const host = String(ts3.host || '').trim();
    const port = Number(ts3.queryPort) || 10011;
    if (!host) {
      return { success: false, log: 'Не указан host TeamSpeak 3 ServerQuery.' };
    }

    return new Promise((resolve) => {
      const socket = net.createConnection({ host, port });
      let buffer = '';
      let finished = false;

      const done = (ok: boolean, log: string) => {
        if (finished) return;
        finished = true;
        try {
          socket.destroy();
        } catch {}
        resolve({ success: ok, log });
      };

      const timeout = setTimeout(() => {
        done(false, 'Таймаут подключения к TeamSpeak 3 ServerQuery.');
      }, 6000);

      socket.on('error', (err) => {
        clearTimeout(timeout);
        done(false, `TS3 ошибка: ${err.message}`);
      });

      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
      });

      socket.on('connect', () => {
        const lines: string[] = [];
        if (ts3.username) {
          lines.push(
            `login ${escapeTs3Value(ts3.username)} ${escapeTs3Value(ts3.password || '')}`
          );
        }
        lines.push(`use sid=${Math.max(1, Number(ts3.virtualServerId) || 1)}`);
        if (ts3.nickname) {
          lines.push(
            `clientupdate client_nickname=${escapeTs3Value(ts3.nickname)}`
          );
        }
        const targetChan = Number(ts3.channelId);
        if (targetChan > 0) {
          lines.push(
            `sendtextmessage targetmode=2 target=${targetChan} msg=${escapeTs3Value(
              message
            )}`
          );
        } else {
          lines.push(
            `gm msg=${escapeTs3Value(message)}`
          );
        }
        lines.push('quit');

        socket.write(`${lines.join('\r\n')}\r\n`);
        setTimeout(() => {
          clearTimeout(timeout);
          const hasError = /error id=[1-9]\d*/i.test(buffer);
          done(
            !hasError,
            hasError
              ? `TS3 ответил ошибкой: ${buffer.trim().slice(-300)}`
              : `Сообщение отправлено в TeamSpeak 3 (${host}:${port}).`
          );
        }, 700);
      });
    });
  }

  // ===========================================================================
  // 5. SERVER-SIDE BEC SCHEDULER & RSS FEED ANNOUNCER LOOPS
  // ===========================================================================
  private startBackgroundLoops(): void {
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    if (this.rssTimer) clearInterval(this.rssTimer);

    this.schedulerTimer = setInterval(() => {
      void this.tickBecServerScheduler();
    }, 15_000);
    if (typeof this.schedulerTimer.unref === 'function') {
      this.schedulerTimer.unref();
    }

    this.rssTimer = setInterval(() => {
      void this.tickRssFeedLoop();
    }, 60_000);
    if (typeof this.rssTimer.unref === 'function') {
      this.rssTimer.unref();
    }
  }

  private async tickBecServerScheduler(): Promise<void> {
    try {
      const state = this.deps.getCloudState();
      const tasks: ScheduledTask[] = Array.isArray(state?.scheduledTasks)
        ? state.scheduledTasks
        : [];
      const becTasks = tasks.filter(
        (t) => t && t.enabled && t.executionMode === 'server_bec'
      );
      if (becTasks.length === 0) return;

      const servers = await this.deps.getServers();
      if (!Array.isArray(servers) || servers.length === 0) return;

      const msk = getMoscowParts();
      const nowMs = msk.ms;
      const hhmm = msk.hhmm;
      const minuteKey = msk.minuteKey;
      // BEC 1=Mon..7=Sun по Московскому времени (Europe/Moscow)
      const becDay = msk.becDay;

      for (const task of becTasks) {
        if (
          Array.isArray(task.daysOfWeek) &&
          task.daysOfWeek.length > 0 &&
          !task.daysOfWeek.includes(becDay)
        ) {
          continue;
        }
        const maxLoops = Number(task.maxLoops) || 0;
        if (maxLoops > 0 && (Number(task.executionCount) || 0) >= maxLoops) {
          continue;
        }

        let due = false;

        if (
          typeof task.delayFromStartMinutes === 'number' &&
          task.delayFromStartMinutes > 0
        ) {
          const targetSrv = servers.find((s) => String(s.id) === task.serverId);
          const startedAtMs = targetSrv?.serverStartedAt
            ? new Date(targetSrv.serverStartedAt).getTime()
            : 0;
          const fireKey = `${task.id}:${startedAtMs}`;
          if (
            startedAtMs > 0 &&
            !this.taskStartDelayFired.has(fireKey) &&
            nowMs - startedAtMs >= task.delayFromStartMinutes * 60_000
          ) {
            this.taskStartDelayFired.add(fireKey);
            due = true;
          }
        } else if (task.mode === 'exact_time' && task.exactTime) {
          if (
            task.exactTime.trim() === hhmm &&
            this.lastTaskMinuteSlot.get(task.id) !== minuteKey
          ) {
            this.lastTaskMinuteSlot.set(task.id, minuteKey);
            due = true;
          }
        } else if (task.mode === 'interval') {
          const intervalMs =
            Math.max(1, Math.min(1440, Number(task.intervalMinutes) || 15)) *
            60_000;
          const lastMs = task.lastExecuted
            ? new Date(task.lastExecuted).getTime()
            : 0;
          if (!lastMs || nowMs - lastMs >= intervalMs) {
            due = true;
          }
        }

        if (!due) continue;

        const targets =
          task.serverId === 'all'
            ? servers
            : servers.filter((s) => String(s.id) === task.serverId);

        for (const srv of targets) {
          const cmd =
            task.type === 'command'
              ? task.content.trim()
              : `say -1 ${task.content.trim()}`;
          if (cmd) {
            await this.deps
              .executeRcon({
                serverId: String(srv.id),
                ip: srv.ip,
                port: srv.rconPort ?? srv.rcon_port,
                rconPassword: srv.rconPassword ?? srv.rcon_password,
                command: cmd,
                isAutomated: true,
              })
              .catch(() => {});
          }
          if (task.nodeScriptCmd && srv.nodeId && this.deps.orchestrator) {
            // Best-effort node pre/post notification via audit
            this.pushAuditLog({
              serverId: String(srv.id),
              serverName: String(srv.name || srv.id),
              category: 'scheduler',
              action: 'command',
              playerName: '[Scheduler]',
              playerGuid: 'system',
              detail: `Серверная задача "${task.title}" выполнена`,
              commandExecuted: cmd,
            });
          }
        }

        const updatedTask: ScheduledTask = {
          ...task,
          lastExecuted: new Date().toISOString(),
          executionCount: (Number(task.executionCount) || 0) + 1,
        };
        await this.deps
          .mutateDb({ action: 'saveTask', payload: updatedTask })
          .catch(() => {});
        this.deps.broadcastEvent('task:mutation', {
          action: 'save',
          task: updatedTask,
        });
      }
    } catch {
      // ignore cycle error
    }
  }

  public async fetchRssHeadlines(feedUrl: string, limit = 3): Promise<{
    success: boolean;
    items: Array<{ key: string; title: string; link: string }>;
    error?: string;
  }> {
    const url = String(feedUrl || '').trim();
    if (!url) {
      return { success: false, items: [], error: 'URL RSS-ленты не указан.' };
    }
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!resp.ok) {
        return {
          success: false,
          items: [],
          error: `HTTP ${resp.status} при чтении RSS`,
        };
      }
      const xml = await resp.text();
      const items: Array<{ key: string; title: string; link: string }> = [];
      const itemBlocks =
        xml.match(/<(?:item|entry)\b[^>]*>[\s\S]*?<\/(?:item|entry)>/gi) || [];

      for (const block of itemBlocks.slice(0, limit)) {
        const titleMatch = block.match(
          /<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i
        );
        const linkMatch =
          block.match(/<link[^>]*href=["']([^"']+)["'][^>]*>/i) ||
          block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
        const guidMatch = block.match(/<(?:guid|id)[^>]*>([\s\S]*?)<\/(?:guid|id)>/i);
        const title = (titleMatch?.[1] || '')
          .replace(/<[^>]+>/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const link = (linkMatch?.[1] || '').trim();
        const key = (guidMatch?.[1] || title || link).trim();
        if (title) {
          items.push({ key, title, link });
        }
      }
      return { success: true, items };
    } catch (err: any) {
      return {
        success: false,
        items: [],
        error: err instanceof Error ? err.message : 'Ошибка загрузки RSS',
      };
    }
  }

  private async tickRssFeedLoop(): Promise<void> {
    const rss = this.config.global.rss;
    if (!this.config.global.enabled || !rss?.enabled || !rss.feedUrl) return;

    const nowMs = Date.now();
    const intervalMs = Math.max(5, Number(rss.intervalMinutes) || 30) * 60_000;
    if (nowMs - this.lastRssCheckAtMs < intervalMs) return;
    this.lastRssCheckAtMs = nowMs;

    const feedRes = await this.fetchRssHeadlines(
      rss.feedUrl,
      Math.max(1, Number(rss.maxItemsPerCycle) || 1)
    );
    if (!feedRes.success || feedRes.items.length === 0) return;

    const newest = feedRes.items[0];
    if (rss.lastSentItemKey && rss.lastSentItemKey === newest.key) return;

    const servers = await this.deps.getServers();
    const msg = `${rss.prefix || '[НОВОСТИ]'} ${newest.title}`;
    for (const srv of servers.filter((s) => s && s.isOnline !== false)) {
      await this.deps
        .executeRcon({
          serverId: String(srv.id),
          ip: srv.ip,
          port: srv.rconPort ?? srv.rcon_port,
          rconPassword: srv.rconPassword ?? srv.rcon_password,
          command: `say -1 ${msg}`,
          isAutomated: true,
        })
        .catch(() => {});
    }

    this.config.global.rss = {
      ...rss,
      lastSentItemKey: newest.key,
      lastCheckedAt: new Date().toISOString(),
    };
    this.persistConfigToDisk();

    this.pushAuditLog({
      serverId: 'all',
      serverName: 'Все серверы',
      category: 'rss',
      action: 'notify',
      playerName: '[RSS]',
      playerGuid: 'system',
      detail: msg,
    });
  }

  // ===========================================================================
  // 6. NATIVE BEC FILES EXPORTER (Config.cfg, Admins.xml, Commands.xml, etc.)
  // ===========================================================================
  public exportNativeBecFiles(params: {
    server?: any;
    forbiddenNickPatterns?: string[];
  }): Record<string, string> {
    const srv = params.server || {};
    const srvId = srv?.id ? String(srv.id) : undefined;
    const profile = this.getEffectiveProfile(srvId);
    const adminAccounts = this.resolveAdminAccounts();
    const state = this.deps.getCloudState();
    const scheduledTasks: ScheduledTask[] = Array.isArray(state?.scheduledTasks)
      ? state.scheduledTasks
      : [];

    const ip = String(srv.ip || '127.0.0.1');
    const port = Number(srv.port) || 2302;
    const bePath = String(srv.nodeConfig?.bePath || 'battleye');

    const configCfg = [
      '# Generated by Arma Commander BEC Engine',
      '[Bec]',
      `Ip = ${ip}`,
      `Port = ${port}`,
      `BePath = ${bePath}`,
      'Admins = Admins.xml',
      'Commands = Commands.xml',
      'Scheduler = Scheduler.xml',
      '',
      '[Misc]',
      `AsciiNickOnly = ${profile.nickValidation.asciiOnly ? 'True' : 'False'}`,
      `DisallowPlayerNameChars = ${profile.nickValidation.disallowChars || ''}`,
      `MinPlayerNameLength = ${profile.nickValidation.minLength}`,
      `MaxPlayerNameLength = ${profile.nickValidation.maxLength}`,
      `AsciiChatOnly = ${profile.badWords.asciiChatOnly ? 'True' : 'False'}`,
      `IgnoreChatChars = ${profile.badWords.ignoreChatChars}`,
      `Warnings = ${profile.badWords.maxWarnings}`,
      `FloodControl = ${
        profile.floodControl.enabled ? profile.floodControl.maxMessages : 0
      }`,
      `SlotLimit = ${
        profile.reservedSlots.enabled ? profile.reservedSlots.reservedCount : 0
      }`,
      `KickLobbyIdlers = ${
        profile.lobbyIdle.enabled ? profile.lobbyIdle.maxIdleSeconds : 0
      }`,
      `WordFilterFile = BadWords.txt`,
      `NickFilterFile = BadNames.txt`,
      `WhiteListFile = WhiteList.txt`,
      `ChatChannelFiles = ${profile.logging.chatChannelFiles ? 'True' : 'False'}`,
      '',
    ].join('\n');

    const adminNodes = [
      ...adminAccounts
        .filter((a) => a && a.playerGuid)
        .map((a) => {
          const lvl =
            a.role === 'master'
              ? 0
              : a.role === 'senior'
              ? 1
              : a.role === 'admin'
              ? 2
              : 3;
          return `  <admin id="${xmlEscape(a.id)}">\n    <name>${xmlEscape(
            a.nickname || a.login
          )}</name>\n    <guid>${xmlEscape(String(a.playerGuid))}</guid>\n    <group>${lvl}</group>\n  </admin>`;
        }),
      ...(profile.adminOverrides || []).map(
        (o) =>
          `  <admin id="${xmlEscape(o.id)}">\n    <name>${xmlEscape(
            o.name
          )}</name>\n    <guid>${xmlEscape(o.guid)}</guid>\n    <group>${
            o.level
          }</group>\n  </admin>`
      ),
    ];
    const adminsXml = `<?xml version="1.0" encoding="UTF-8"?>\n<BeAdmins>\n${adminNodes.join(
      '\n'
    )}\n</BeAdmins>\n`;

    const cmdNodes = (profile.commands || []).map(
      (c, idx) =>
        `  <command id="${idx}">\n    <name>${xmlEscape(
          c.command
        )}</name>\n    <group>${c.minLevel}</group>\n    <cmd>${xmlEscape(
          c.rconTemplate || c.responseTemplate || c.actionType
        )}</cmd>\n    <desc>${xmlEscape(c.description)}</desc>\n  </command>`
    );
    const commandsXml = `<?xml version="1.0" encoding="UTF-8"?>\n<BeCommands>\n${cmdNodes.join(
      '\n'
    )}\n</BeCommands>\n`;

    const jobNodes = scheduledTasks
      .filter((t) => !srvId || t.serverId === 'all' || t.serverId === srvId)
      .map((t, idx) => {
        const dayStr =
          Array.isArray(t.daysOfWeek) && t.daysOfWeek.length > 0
            ? t.daysOfWeek.join(',')
            : '1,2,3,4,5,6,7';
        const startStr =
          t.mode === 'exact_time' && t.exactTime
            ? `${t.exactTime}:00`
            : `00${String(t.intervalMinutes || 15).padStart(2, '0')}00`;
        const cmdText =
          t.type === 'command' ? t.content : `say -1 ${t.content}`;
        return `  <job id="${idx}">\n    <day>${dayStr}</day>\n    <start>${xmlEscape(
          startStr
        )}</start>\n    <runtime>000000</runtime>\n    <loop>${
          Number(t.maxLoops) || 0
        }</loop>\n    <cmd>${xmlEscape(cmdText)}</cmd>\n    <cmdtype>${
          t.nodeScriptCmd ? '1' : '0'
        }</cmdtype>\n    <text>${xmlEscape(t.title)}</text>\n  </job>`;
      });
    const schedulerXml = `<?xml version="1.0" encoding="UTF-8"?>\n<Scheduler>\n${jobNodes.join(
      '\n'
    )}\n</Scheduler>\n`;

    const badNamesTxt = (params.forbiddenNickPatterns || []).join('\n') + '\n';
    const badWordsTxt =
      (profile.badWords.rules || [])
        .filter((r) => r.enabled)
        .map((r) => r.pattern)
        .join('\n') + '\n';
    const whiteListTxt =
      (profile.whitelist.entries || [])
        .map((w) => `${w.guid} // ${w.note || w.addedBy || ''}`.trim())
        .join('\n') + '\n';

    return {
      'Config.cfg': configCfg,
      'Admins.xml': adminsXml,
      'Commands.xml': commandsXml,
      'Scheduler.xml': schedulerXml,
      'BadNames.txt': badNamesTxt,
      'BadWords.txt': badWordsTxt,
      'WhiteList.txt': whiteListTxt,
    };
  }
}
