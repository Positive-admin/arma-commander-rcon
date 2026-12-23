/**
 * Полная типизация встроенного серверного движка BattlEye Extended Controls (BattlEye).
 * Конфигурация синхронизируется с Управляющим Сервером, MariaDB и клиентами администраторов.
 */

export type ModerationAdminLevel = 0 | 1 | 2 | 3 | 99; // 0=Master, 1=Senior, 2=Admin, 3=Moderator, 99=All Players

export type ModerationMatchType = 'contains' | 'exact' | 'regex';

export interface ModerationNickValidationConfig {
  enabled: boolean;
  minLength: number;
  maxLength: number;
  asciiOnly: boolean;
  disallowChars: string;
  customLengthKickReason: string;
  customCharsKickReason: string;
  protectAdmins: boolean;
  announceInGlobalChat: boolean;
}

export interface ModerationBadWordRule {
  id: string;
  pattern: string;
  matchType: ModerationMatchType;
  enabled: boolean;
  note?: string;
}

export interface ModerationBadWordsConfig {
  enabled: boolean;
  asciiChatOnly: boolean;
  /** Разрешённые не-ASCII символы (например, кириллица и пунктуация для русскоязычных серверов) */
  ignoreChatChars: string;
  maxWarnings: number;
  warningExpiryMinutes: number;
  warningMessageTemplate: string;
  kickReasonTemplate: string;
  autoBanOnMaxWarnings: boolean;
  banMinutes: number;
  protectAdmins: boolean;
  announceInGlobalChat: boolean;
  rules: ModerationBadWordRule[];
}

export interface ModerationFloodControlConfig {
  enabled: boolean;
  maxMessages: number;
  windowSeconds: number;
  maxDuplicates: number;
  action: 'warn' | 'kick';
  warningMessage: string;
  kickReason: string;
  protectAdmins: boolean;
}

export interface ModerationWhitelistEntry {
  guid: string;
  note: string;
  addedAt: string;
  addedBy: string;
}

export interface ModerationWhitelistConfig {
  enabled: boolean;
  autoAllowAdmins: boolean;
  kickMessage: string;
  entries: ModerationWhitelistEntry[];
}

export interface ModerationVipSlotEntry {
  guid: string;
  note: string;
  addedAt: string;
}

export interface ModerationReservedSlotsConfig {
  enabled: boolean;
  reservedCount: number;
  kickMessage: string;
  autoExemptAdmins: boolean;
  vipEntries: ModerationVipSlotEntry[];
}

export interface ModerationLobbyIdleConfig {
  enabled: boolean;
  maxIdleSeconds: number;
  kickMessage: string;
  exemptAdmins: boolean;
  exemptVip: boolean;
}

export type ModerationCommandActionType =
  | 'builtin_help'
  | 'builtin_uptime'
  | 'builtin_admins'
  | 'builtin_players'
  | 'builtin_rules'
  | 'builtin_kick'
  | 'builtin_ban'
  | 'builtin_say'
  | 'builtin_lock'
  | 'builtin_unlock'
  | 'builtin_restart'
  | 'builtin_mission'
  | 'rcon_template'
  | 'reply_text';

export interface ModerationChatCommandRule {
  id: string;
  command: string; // напр. '!help'
  aliases: string[];
  description: string;
  actionType: ModerationCommandActionType;
  rconTemplate?: string;
  responseTemplate?: string;
  minLevel: ModerationAdminLevel;
  enabled: boolean;
  announceGlobal?: boolean;
}

export interface ModerationAdminGuidOverride {
  id: string;
  guid: string;
  name: string;
  level: 0 | 1 | 2 | 3;
  note?: string;
}

export interface ModerationTs3Config {
  enabled: boolean;
  host: string;
  queryPort: number;
  virtualServerId: number;
  username: string;
  password: string;
  nickname: string;
  channelId: string;
  notifyStartStop: boolean;
  notifyRestart: boolean;
  notifyCrash: boolean;
  notifyBans: boolean;
  notifyModeration: boolean;
}

export interface ModerationRssConfig {
  enabled: boolean;
  feedUrl: string;
  intervalMinutes: number;
  prefix: string;
  maxItemsPerCycle: number;
  lastSentItemKey?: string;
  lastCheckedAt?: string;
}

export interface ModerationLoggingConfig {
  chatChannelFiles: boolean;
  beFilterFileNames: string[];
}

export interface ModerationProfileConfig {
  enabled: boolean;
  nickValidation: ModerationNickValidationConfig;
  badWords: ModerationBadWordsConfig;
  floodControl: ModerationFloodControlConfig;
  whitelist: ModerationWhitelistConfig;
  reservedSlots: ModerationReservedSlotsConfig;
  lobbyIdle: ModerationLobbyIdleConfig;
  commands: ModerationChatCommandRule[];
  adminOverrides: ModerationAdminGuidOverride[];
  ts3: ModerationTs3Config;
  rss: ModerationRssConfig;
  logging: ModerationLoggingConfig;
}

export interface ModerationConfig {
  global: ModerationProfileConfig;
  perServerOverrides: Record<string, Partial<ModerationProfileConfig>>;
  updatedAt?: string;
  updatedBy?: string;
}

export interface ModerationAuditEntry {
  id: string;
  timestamp: number;
  createdAt: string;
  serverId: string;
  serverName: string;
  category:
    | 'nick_rule'
    | 'bad_word'
    | 'flood'
    | 'whitelist'
    | 'reserved_slot'
    | 'lobby_idle'
    | 'chat_command'
    | 'ts3'
    | 'rss'
    | 'scheduler';
  action: 'warn' | 'kick' | 'ban' | 'command' | 'notify' | 'blocked';
  playerName: string;
  playerGuid: string;
  detail: string;
  commandExecuted?: string;
}

export interface BeFilterLogFileInfo {
  name: string;
  fullPath: string;
  sizeBytes: number;
  updatedAt: string;
}

export const DEFAULT_BATTLEYE_FILTER_LOG_FILES = [
  'scripts.log',
  'remoteexec.log',
  'createvehicle.log',
  'publicvariable.log',
  'setpos.log',
  'addmagazinecargo.log',
  'addweaponcargo.log',
  'deletevehicle.log',
  'mpeventhandler.log',
  'selectplayer.log',
  'attachto.log',
  'teamswitch.log',
  'bans.txt',
];

export const DEFAULT_MODERATION_COMMANDS: ModerationChatCommandRule[] = [
  {
    id: 'cmd-help',
    command: '!help',
    aliases: ['!commands', '!помощь'],
    description: 'Показать список доступных чат-команд для вашего уровня доступа',
    actionType: 'builtin_help',
    minLevel: 99,
    enabled: true,
    announceGlobal: false,
  },
  {
    id: 'cmd-uptime',
    command: '!uptime',
    aliases: ['!время'],
    description: 'Показать время работы сервера и текущую миссию',
    actionType: 'builtin_uptime',
    minLevel: 99,
    enabled: true,
    announceGlobal: true,
  },
  {
    id: 'cmd-admins',
    command: '!admins',
    aliases: ['!админы'],
    description: 'Показать администраторов, находящихся сейчас на сервере',
    actionType: 'builtin_admins',
    minLevel: 99,
    enabled: true,
    announceGlobal: false,
  },
  {
    id: 'cmd-players',
    command: '!players',
    aliases: ['!онлайн'],
    description: 'Показать текущий онлайн и заполненность слотов',
    actionType: 'builtin_players',
    minLevel: 99,
    enabled: true,
    announceGlobal: false,
  },
  {
    id: 'cmd-rules',
    command: '!rules',
    aliases: ['!правила'],
    description: 'Вывести краткие правила сервера в игровой чат',
    actionType: 'builtin_rules',
    responseTemplate:
      '[ПРАВИЛА] Запрещены читы, оскорбления, мат в никнеймах и умышленный тимкилл. Уважайте игроков и администрацию!',
    minLevel: 99,
    enabled: true,
    announceGlobal: true,
  },
  {
    id: 'cmd-kick',
    command: '!kick',
    aliases: ['!кик'],
    description: 'Кикнуть игрока: !kick <Ник/Слот> [причина]',
    actionType: 'builtin_kick',
    minLevel: 3,
    enabled: true,
    announceGlobal: true,
  },
  {
    id: 'cmd-ban',
    command: '!ban',
    aliases: ['!бан'],
    description: 'Забанить игрока: !ban <Ник/Слот> <минут|0=навсегда> [причина]',
    actionType: 'builtin_ban',
    minLevel: 2,
    enabled: true,
    announceGlobal: true,
  },
  {
    id: 'cmd-say',
    command: '!say',
    aliases: ['!объявление'],
    description: 'Отправить глобальное объявление от имени сервера: !say <текст>',
    actionType: 'builtin_say',
    minLevel: 2,
    enabled: true,
    announceGlobal: true,
  },
  {
    id: 'cmd-lock',
    command: '!lock',
    aliases: [],
    description: 'Закрыть сервер на пароль/вход (#lock)',
    actionType: 'builtin_lock',
    minLevel: 1,
    enabled: true,
    announceGlobal: true,
  },
  {
    id: 'cmd-unlock',
    command: '!unlock',
    aliases: [],
    description: 'Открыть вход на сервер (#unlock)',
    actionType: 'builtin_unlock',
    minLevel: 1,
    enabled: true,
    announceGlobal: true,
  },
  {
    id: 'cmd-mission',
    command: '!mission',
    aliases: ['!миссия'],
    description: 'Сменить или перезагрузить миссию: !mission <имя_миссии>',
    actionType: 'builtin_mission',
    minLevel: 1,
    enabled: true,
    announceGlobal: true,
  },
  {
    id: 'cmd-restart',
    command: '!restart',
    aliases: ['!рестарт'],
    description: 'Отправить команду перезапуска миссии/сервера (#restart)',
    actionType: 'builtin_restart',
    minLevel: 0,
    enabled: true,
    announceGlobal: true,
  },
];

export function createDefaultModerationProfile(
  overrides: Partial<ModerationProfileConfig> = {}
): ModerationProfileConfig {
  const base: ModerationProfileConfig = {
    enabled: true,
    nickValidation: {
      enabled: true,
      minLength: 2,
      maxLength: 28,
      asciiOnly: false,
      disallowChars: '{}[]%$<>`~',
      customLengthKickReason:
        'Длина никнейма должна быть от {min} до {max} символов. Измените ник в профиле Arma.',
      customCharsKickReason:
        'Никнейм содержит запрещённые спецсимволы ({chars}). Уберите их в профиле игры.',
      protectAdmins: true,
      announceInGlobalChat: true,
    },
    badWords: {
      enabled: false,
      asciiChatOnly: false,
      ignoreChatChars:
        'абвгдеёжзийклмнопрстуфхцчшщъыьэюяАБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ!@#$%^&*()_+-=[]{}|;:\'",.<>/?\\`~№ ',
      maxWarnings: 3,
      warningExpiryMinutes: 30,
      warningMessageTemplate:
        '[Предупреждение {warn}/{max}] {player}, соблюдайте культуру общения в чате!',
      kickReasonTemplate:
        'Превышен лимит предупреждений ({max}/{max}) за ненормативную лексику / нарушения в чате',
      autoBanOnMaxWarnings: false,
      banMinutes: 60,
      protectAdmins: true,
      announceInGlobalChat: true,
      rules: [],
    },
    floodControl: {
      enabled: false,
      maxMessages: 5,
      windowSeconds: 10,
      maxDuplicates: 3,
      action: 'warn',
      warningMessage: '[Антифлуд] {player}, не спамьте в игровой чат!',
      kickReason: '[Антифлуд] Кик за флуд / повторяющиеся сообщения в чате',
      protectAdmins: true,
    },
    whitelist: {
      enabled: false,
      autoAllowAdmins: true,
      kickMessage: 'Доступ на сервер ограничен белым списком (Whitelist).',
      entries: [],
    },
    reservedSlots: {
      enabled: false,
      reservedCount: 2,
      kickMessage:
        'Последние слоты зарезервированы для VIP и администрации сервера.',
      autoExemptAdmins: true,
      vipEntries: [],
    },
    lobbyIdle: {
      enabled: false,
      maxIdleSeconds: 300,
      kickMessage:
        'Вы были отключены за длительное бездействие в лобби (>{seconds} сек).',
      exemptAdmins: true,
      exemptVip: true,
    },
    commands: DEFAULT_MODERATION_COMMANDS.map((c) => ({ ...c, aliases: [...c.aliases] })),
    adminOverrides: [],
    ts3: {
      enabled: false,
      host: '127.0.0.1',
      queryPort: 10011,
      virtualServerId: 1,
      username: 'serveradmin',
      password: '',
      nickname: 'ArmaCommander-TS3',
      channelId: '1',
      notifyStartStop: true,
      notifyRestart: true,
      notifyCrash: true,
      notifyBans: true,
      notifyModeration: false,
    },
    rss: {
      enabled: false,
      feedUrl: '',
      intervalMinutes: 30,
      prefix: '[НОВОСТИ]',
      maxItemsPerCycle: 1,
    },
    logging: {
      chatChannelFiles: false,
      beFilterFileNames: [...DEFAULT_BATTLEYE_FILTER_LOG_FILES],
    },
  };

  if (!overrides || typeof overrides !== 'object') {
    return base;
  }

  return {
    ...base,
    ...overrides,
    enabled: typeof overrides.enabled === 'boolean' ? overrides.enabled : base.enabled,
    nickValidation: {
      ...base.nickValidation,
      ...(overrides.nickValidation && typeof overrides.nickValidation === 'object' ? overrides.nickValidation : {}),
    },
    badWords: {
      ...base.badWords,
      ...(overrides.badWords && typeof overrides.badWords === 'object' ? overrides.badWords : {}),
      rules: Array.isArray(overrides.badWords?.rules) ? overrides.badWords.rules : base.badWords.rules,
    },
    floodControl: {
      ...base.floodControl,
      ...(overrides.floodControl && typeof overrides.floodControl === 'object' ? overrides.floodControl : {}),
    },
    whitelist: {
      ...base.whitelist,
      ...(overrides.whitelist && typeof overrides.whitelist === 'object' ? overrides.whitelist : {}),
      entries: Array.isArray(overrides.whitelist?.entries) ? overrides.whitelist.entries : base.whitelist.entries,
    },
    reservedSlots: {
      ...base.reservedSlots,
      ...(overrides.reservedSlots && typeof overrides.reservedSlots === 'object' ? overrides.reservedSlots : {}),
      vipEntries: Array.isArray(overrides.reservedSlots?.vipEntries)
        ? overrides.reservedSlots.vipEntries
        : base.reservedSlots.vipEntries,
    },
    lobbyIdle: {
      ...base.lobbyIdle,
      ...(overrides.lobbyIdle && typeof overrides.lobbyIdle === 'object' ? overrides.lobbyIdle : {}),
    },
    commands: Array.isArray(overrides.commands) ? overrides.commands : base.commands,
    adminOverrides: Array.isArray(overrides.adminOverrides) ? overrides.adminOverrides : base.adminOverrides,
    ts3: {
      ...base.ts3,
      ...(overrides.ts3 && typeof overrides.ts3 === 'object' ? overrides.ts3 : {}),
    },
    rss: {
      ...base.rss,
      ...(overrides.rss && typeof overrides.rss === 'object' ? overrides.rss : {}),
    },
    logging: {
      ...base.logging,
      ...(overrides.logging && typeof overrides.logging === 'object' ? overrides.logging : {}),
      beFilterFileNames: Array.isArray(overrides.logging?.beFilterFileNames)
        ? overrides.logging.beFilterFileNames
        : base.logging.beFilterFileNames,
    },
  };
}

export function createDefaultModerationConfig(
  overrides: Partial<ModerationConfig> = {}
): ModerationConfig {
  const normalizedOverrides: Record<string, ModerationProfileConfig> = {};
  if (overrides?.perServerOverrides && typeof overrides.perServerOverrides === 'object') {
    for (const [srvId, prof] of Object.entries(overrides.perServerOverrides)) {
      if (prof && typeof prof === 'object') {
        normalizedOverrides[srvId] = createDefaultModerationProfile(prof);
      }
    }
  }
  return {
    global: createDefaultModerationProfile(overrides?.global),
    perServerOverrides: normalizedOverrides,
    updatedAt: overrides?.updatedAt || new Date().toISOString(),
    updatedBy: overrides?.updatedBy || 'System',
  };
}
