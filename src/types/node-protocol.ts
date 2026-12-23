/**
 * WebSocket-протокол обмена данными между Управляющим Сервером (Hub)
 * и Удаленным Агентом (Node) в распределенной системе Electron + Node.js.
 */

export type NodeCommandAction =
  | 'start_server'
  | 'stop_server'
  | 'restart_server'
  | 'validate_paths'
  | 'update_mods'
  | 'update_game'
  | 'check_game_updates'
  | 'check_mods_updates'
  | 'apply_server_cfg'
  | 'read_server_cfg'
  | 'scan_missions'
  | 'scan_rpt_logs'
  | 'read_rpt_log'
  | 'delete_log_file'
  | 'collect_crash_dumps'
  | 'scan_local_mods'
  | 'sync_keys_strict'
  | 'inspect_workshop'
  | 'purge_mod_cache'
  | 'check_environment'
  | 'configure_firewall'
  | 'submit_steam_guard'
  | 'start_hc'
  | 'sync_start_servers'
  | 'scan_be_filter_logs';

/**
 * Официальные Creator DLC для Arma 3
 */
export interface ArmaCreatorDlcItem {
  folder: string;
  name: string;
  appId: string;
}

export const ARMA3_CREATOR_DLCS: ArmaCreatorDlcItem[] = [
  { folder: 'gm', name: 'Global Mobilization - Cold War Germany', appId: '1042220' },
  { folder: 'vn', name: 'S.O.G. Prairie Fire', appId: '1227700' },
  { folder: 'csla', name: 'CSLA Iron Curtain', appId: '1294440' },
  { folder: 'ws', name: 'Western Sahara', appId: '1681170' },
  { folder: 'spe', name: 'Spearhead 1944', appId: '1175380' },
  { folder: 'rf', name: 'Reaction Forces', appId: '2647760' },
  { folder: 'ef', name: 'Expeditionary Forces', appId: '2647830' },
];

/**
 * Подробные параметры сервера Arma (вкладки Server / Gameplay / Miscellaneous / Limits)
 */
export interface ArmaServerDetailedSettings {
  // --- Вкладка 1: Server ---
  serverName: string;
  serverPassword: string;
  adminPassword: string;
  commandPassword: string;
  rconPassword: string;
  serverAdmins: string;
  motd: string;
  motdInterval: number;
  playerLimit: number;
  loadMods: string;
  loadServerMods: string;
  clientMods: string;
  manageCfgs: boolean;
  serverRconIpBinding: boolean;
  disallowDuplicateGameIds: boolean;
  addonSignatureVerification: boolean;
  allowClientFilePatching: '0' | '1' | '2';
  clientFilePatchingExceptions: string;
  minimumClientVersion: string;
  forceLanMode: boolean;
  headlessClientsToLaunch: number;
  headlessClientsLaunchTimeLimit: number;
  headlessClientIps: string;
  useHeadlessClientStartupParamsFile: boolean;
  localHeadlessClientIps: string;
  fpsLimit: number;
  enableUpnp: boolean;
  additionalServerStartupParams: string;
  useServerStartupParamsFile: boolean;

  // --- Вкладка 2: Gameplay ---
  skipLobby: boolean;
  minPlayersForMissionSelection: number;
  minVotingThreshold: number;
  advancedFlightModel: '-1' | '1' | '2';
  disableVoiceChat: boolean;
  voiceChatCodec: '0' | '1';
  voiceChatQuality: number;
  startMissionImmediately: boolean;
  persistentMission: boolean;
  enableAutomaticMissionSelection: boolean;
  enableRandomMissionOrder: boolean;
  enableMapLinesMarkers: boolean;
  allowProfileGlasses: boolean;
  enforceDifficulty: 'Recruit' | 'Regular' | 'Veteran' | 'Custom';

  // --- Вкладка 3: Miscellaneous ---
  enableStatistics: boolean;
  allowedFileExtensions: string;
  allowedPreprocessFileExtensions: string;
  allowedHtmlExtensions: string;
  logTimeStampFormat: 'none' | 'short' | 'full';
  logPlayerInfo: boolean;
  runScriptOnUserConnected: string;
  runScriptOnUserDisconnected: string;
  runScriptOnDoubleIdDetected: string;
  runScriptOnUserKicked: string;
  runScriptOnUnsignedData: string;
  runScriptOnHackedData: string;
  runScriptOnDifferentData: string;
  compositionScriptLevel: '0' | '1' | '2';
  steamQueryPacketSize: number;
  callExtensionReportLimit: number;
  logObjectNotFound: boolean;
  skipDescriptionParsing: boolean;
  ignoreMissionLoadErrors: boolean;
  messageQueueSizeThreshold: number;

  // --- Вкладка 4: Limits ---
  disconnectTimeout: number;
  kickOnDisconnectTimeout: boolean;
  maximumDesync: number;
  kickOnMaximumDesync: boolean;
  maximumPing: number;
  kickOnMaximumPing: boolean;
  maximumPacketLoss: number;
  kickOnMaximumPacketLoss: boolean;
  manualKickWaittime: number;
  connectivityKickWaittime: number;
  battlEyeKickWaittime: number;
  harmlessKickWaittime: number;
  votingTimeout: string;
  roleSelectionTimeout: string;
  briefingTimeout: string;
  debriefingTimeout: string;
  lobbyIdleTimeout: number;
  armaUnitsDataTimeout: number;
}

export function createDefaultArmaDetailedSettings(
  overrides: Partial<ArmaServerDetailedSettings> = {}
): ArmaServerDetailedSettings {
  return {
    // Server
    serverName: '[RU] Arma Server',
    serverPassword: '',
    adminPassword: '',
    commandPassword: '',
    rconPassword: '',
    serverAdmins: '',
    motd: '"Добро пожаловать на сервер!"',
    motdInterval: 300,
    playerLimit: 64,
    loadMods: '',
    loadServerMods: '',
    clientMods: '',
    manageCfgs: true,
    serverRconIpBinding: true,
    disallowDuplicateGameIds: true,
    addonSignatureVerification: true,
    allowClientFilePatching: '0',
    clientFilePatchingExceptions: '',
    minimumClientVersion: '',
    forceLanMode: false,
    headlessClientsToLaunch: 0,
    headlessClientsLaunchTimeLimit: 180,
    headlessClientIps: '"127.0.0.1"',
    useHeadlessClientStartupParamsFile: false,
    localHeadlessClientIps: '"127.0.0.1"',
    fpsLimit: 120,
    enableUpnp: true,
    additionalServerStartupParams: '-enableHT',
    useServerStartupParamsFile: false,

    // Gameplay
    skipLobby: false,
    minPlayersForMissionSelection: 1,
    minVotingThreshold: 0.33,
    advancedFlightModel: '-1',
    disableVoiceChat: false,
    voiceChatCodec: '1',
    voiceChatQuality: 30,
    startMissionImmediately: true,
    persistentMission: true,
    enableAutomaticMissionSelection: true,
    enableRandomMissionOrder: false,
    enableMapLinesMarkers: true,
    allowProfileGlasses: true,
    enforceDifficulty: 'Regular',

    // Miscellaneous
    enableStatistics: true,
    allowedFileExtensions: '"hpp","sqs","sqf","fsm","cpp","paa","txt","xml","inc","ext","sqm","ods","fxy","lip","csv","kb","bik","bikb","html","htm","biedi"',
    allowedPreprocessFileExtensions: '"hpp","sqs","sqf","fsm","cpp","paa","txt","xml","inc","ext","sqm","ods","fxy","lip","csv","kb","bik","bikb","html","htm","biedi"',
    allowedHtmlExtensions: '"htm","html","xml","txt"',
    logTimeStampFormat: 'none',
    logPlayerInfo: true,
    runScriptOnUserConnected: '',
    runScriptOnUserDisconnected: '',
    runScriptOnDoubleIdDetected: '',
    runScriptOnUserKicked: '',
    runScriptOnUnsignedData: '',
    runScriptOnHackedData: '',
    runScriptOnDifferentData: '',
    compositionScriptLevel: '1',
    steamQueryPacketSize: 1024,
    callExtensionReportLimit: 1000,
    logObjectNotFound: true,
    skipDescriptionParsing: false,
    ignoreMissionLoadErrors: false,
    messageQueueSizeThreshold: 1000000,

    // Limits
    disconnectTimeout: 90,
    kickOnDisconnectTimeout: true,
    maximumDesync: 150,
    kickOnMaximumDesync: true,
    maximumPing: 300,
    kickOnMaximumPing: true,
    maximumPacketLoss: 50,
    kickOnMaximumPacketLoss: true,
    manualKickWaittime: -1,
    connectivityKickWaittime: 180,
    battlEyeKickWaittime: 180,
    harmlessKickWaittime: 180,
    votingTimeout: '60,90',
    roleSelectionTimeout: '90,120',
    briefingTimeout: '60,90',
    debriefingTimeout: '60,60',
    lobbyIdleTimeout: 300,
    armaUnitsDataTimeout: 30,
    ...overrides,
  };
}

/**
 * Сетевые и производительные настройки basic.cfg (FASTER Basic Config)
 */
export interface ArmaBasicCfgSettings {
  language: string;
  adapter: number;
  performance3D: number;
  resolutionW: number;
  resolutionH: number;
  resolutionBpp: number;
  windowed: number;
  minBandwidth: number;
  maxBandwidth: number;
  maxMsgSend: number;
  maxSizeGuaranteed: number;
  maxSizeNonguaranteed: number;
  minErrorToSend: number;
  minErrorToSendNear: number;
  maxCustomFileSize: number;
  maxPacketSize: number;
}

export function createDefaultArmaBasicCfgSettings(
  overrides: Partial<ArmaBasicCfgSettings> = {}
): ArmaBasicCfgSettings {
  return {
    language: 'Russian',
    adapter: -1,
    performance3D: 1.0,
    resolutionW: 800,
    resolutionH: 600,
    resolutionBpp: 32,
    windowed: 1,
    minBandwidth: 10000000,
    maxBandwidth: 100000000,
    maxMsgSend: 256,
    maxSizeGuaranteed: 512,
    maxSizeNonguaranteed: 256,
    minErrorToSend: 0.002,
    minErrorToSendNear: 0.02,
    maxCustomFileSize: 160000,
    maxPacketSize: 1400,
    ...overrides,
  };
}

/**
 * Настройки пользовательской сложности *.Arma3Profile (FASTER Difficulty)
 */
export interface ArmaDifficultyProfileSettings {
  profileName: string;
  skillAI: number;
  precisionAI: number;
  reducedDamage: boolean;
  groupIndicators: '0' | '1' | '2';
  friendlyTags: '0' | '1' | '2';
  enemyTags: '0' | '1' | '2';
  detectedMines: '0' | '1' | '2';
  commands: '0' | '1' | '2';
  waypoints: '0' | '1' | '2';
  tacticalPing: '0' | '1' | '2';
  weaponInfo: '0' | '1' | '2';
  stanceIndicator: '0' | '1' | '2';
  staminaBar: boolean;
  weaponCrosshair: boolean;
  visionAid: boolean;
  thirdPersonView: '0' | '1' | '2';
  cameraShake: boolean;
  scoreTable: boolean;
  deathMessages: boolean;
  vonID: boolean;
  mapContent: boolean;
  mapContentFriendly: boolean;
  mapContentEnemy: boolean;
  mapContentMines: boolean;
  autoReport: boolean;
  multipleSaves: boolean;
  squadRadar: boolean;
}

export function createDefaultArmaDifficultySettings(
  overrides: Partial<ArmaDifficultyProfileSettings> = {}
): ArmaDifficultyProfileSettings {
  return {
    profileName: 'Arma3Server',
    skillAI: 0.65,
    precisionAI: 0.45,
    reducedDamage: false,
    groupIndicators: '1',
    friendlyTags: '1',
    enemyTags: '0',
    detectedMines: '1',
    commands: '1',
    waypoints: '1',
    tacticalPing: '1',
    weaponInfo: '2',
    stanceIndicator: '2',
    staminaBar: true,
    weaponCrosshair: false,
    visionAid: false,
    thirdPersonView: '1',
    cameraShake: true,
    scoreTable: true,
    deathMessages: true,
    vonID: true,
    mapContent: true,
    mapContentFriendly: true,
    mapContentEnemy: false,
    mapContentMines: false,
    autoReport: false,
    multipleSaves: false,
    squadRadar: false,
    ...overrides,
  };
}

/**
 * Элемент ротации миссий (FASTER Missions / class Missions)
 */
export interface ArmaMissionEntry {
  id: string;
  template: string;
  difficulty: 'Recruit' | 'Regular' | 'Veteran' | 'Custom';
  enabled: boolean;
  params: Array<{ key: string; value: string }>;
}

/**
 * Интерактивные CLI-флаги запуска Arma 3 (FASTER Server Parameters)
 */
export interface ArmaCliFlags {
  hugePages: boolean;
  enableHT: boolean;
  filePatching: boolean;
  loadMissionToMemory: boolean;
  netlog: boolean;
  noSound: boolean;
  worldEmpty: boolean;
  malloc: string;
  cpuCount: number;
  exThreads: number;
  maxMem: number;
  rankingFile: string;
}

export function createDefaultArmaCliFlags(
  overrides: Partial<ArmaCliFlags> = {}
): ArmaCliFlags {
  return {
    hugePages: true,
    enableHT: true,
    filePatching: false,
    loadMissionToMemory: true,
    netlog: false,
    noSound: true,
    worldEmpty: false,
    malloc: 'tbb4malloc_bi_x64',
    cpuCount: 0,
    exThreads: 7,
    maxMem: 0,
    rankingFile: '',
    ...overrides,
  };
}

/**
 * Ручные Raw-переопределения конфигов (FASTER Raw Config Mode)
 */
export interface ArmaRawCfgOverrides {
  useRawServerCfg: boolean;
  serverCfgText: string;
  useRawBasicCfg: boolean;
  basicCfgText: string;
  useRawProfileCfg: boolean;
  profileCfgText: string;
}

export function createDefaultArmaRawCfgOverrides(
  overrides: Partial<ArmaRawCfgOverrides> = {}
): ArmaRawCfgOverrides {
  return {
    useRawServerCfg: false,
    serverCfgText: '',
    useRawBasicCfg: false,
    basicCfgText: '',
    useRawProfileCfg: false,
    profileCfgText: '',
    ...overrides,
  };
}

/**
 * Расписание авторестартов, RCON-предупреждений, Pre/Post скриптов и BattlEye
 */
export interface ArmaSchedulerConfig {
  enabled: boolean;
  mode: 'times' | 'interval';
  cronTimes: string[]; // Например ['04:00', '12:00', '20:00']
  intervalHours: number;
  warnMinutes: number[]; // Например [15, 5, 1]
  warnMessageTemplate: string;
  preStartScript: string;
  postStopScript: string;
  autoModEnabled: boolean;
  autoModPath: string;
}

export function createDefaultArmaSchedulerConfig(
  overrides: Partial<ArmaSchedulerConfig> = {}
): ArmaSchedulerConfig {
  return {
    enabled: false,
    mode: 'times',
    cronTimes: ['04:00', '16:00'],
    intervalHours: 6,
    warnMinutes: [15, 5, 1],
    warnMessageTemplate:
      '[SERVER] Плановая перезагрузка сервера через {minutes} мин. Просьба занять безопасные позиции.',
    preStartScript: '',
    postStopScript: '',
    autoModEnabled: false,
    autoModPath: '',
    ...overrides,
  };
}

/**
 * Уведомления Discord Webhook
 */
export interface DiscordWebhookConfig {
  enabled: boolean;
  webhookUrl: string;
  notifyCrash: boolean;
  notifyRestart: boolean;
  notifyModUpdates: boolean;
  notifyStartStop: boolean;
}

export function createDefaultDiscordWebhookConfig(
  overrides: Partial<DiscordWebhookConfig> = {}
): DiscordWebhookConfig {
  return {
    enabled: false,
    webhookUrl: '',
    notifyCrash: true,
    notifyRestart: true,
    notifyModUpdates: true,
    notifyStartStop: false,
    ...overrides,
  };
}

export type WindowsProcessPriority = 'Normal' | 'AboveNormal' | 'High' | 'Realtime';

/**
 * Полная конфигурация сервера для управления через Удаленного Агента (Ноду) и FASTER
 */
export interface ArmaServerNodeConfig {
  nodeId?: string;
  gameType?: GameProfileKey;
  installPath?: string;
  modsPath?: string;
  additionalModPaths?: string[];
  modLinkMode?: 'junction' | 'copy';
  cleanupUnusedKeys?: boolean;
  creatorDlcs?: string[];
  processPriority?: WindowsProcessPriority;
  serverCpuAffinity?: string; // Список ядер через запятую, напр. "0,1,2,3"
  hcCpuAffinity?: string;     // Список ядер для HC, напр. "4,5,6,7"
  port?: number;
  queryPort?: number;
  rconPort?: number;
  rconPassword?: string;
  configFile?: string;
  basicCfgFile?: string;
  profilesPath?: string;
  bePath?: string;
  mods?: string[];
  serverMods?: string[];
  extraArgs?: string[];
  headlessClientsCount?: number;
  hcMods?: string[];
  isAutoStart?: boolean;
  autoRestart?: boolean;
  maxPlayers?: number;
  map?: string;
  mission?: string;
  steamBranch?: 'public' | 'creatordlc' | 'profiling';
  steamBranchPassword?: string;
  steamValidateFiles?: boolean;
  detailedSettings?: ArmaServerDetailedSettings;
  basicCfgSettings?: ArmaBasicCfgSettings;
  difficultySettings?: ArmaDifficultyProfileSettings;
  missions?: ArmaMissionEntry[];
  cliFlags?: ArmaCliFlags;
  rawOverrides?: ArmaRawCfgOverrides;
  scheduler?: ArmaSchedulerConfig;
  discordWebhook?: DiscordWebhookConfig;
}

/**
 * Сохраненный профиль / пресет FASTER (для клонирования и быстрого переключения)
 */
export interface FasterServerPreset {
  id: string;
  name: string;
  description?: string;
  gameType: GameProfileKey;
  createdAt: string;
  nodeConfig: ArmaServerNodeConfig;
}

/**
 * Событие реального времени от Удаленного Агента (SteamCMD консоль, 2FA, краши)
 */
export interface NodeEventMessage {
  type: 'node_event';
  nodeId: string;
  event: 'steamcmd_log' | 'steam_guard_required' | 'server_crash' | 'process_info';
  serverId?: string;
  line?: string;
  percent?: number;
  guardType?: 'email' | 'mobile' | 'unknown';
  message?: string;
  timestamp: string;
}

/**
 * Сообщение регистрации Удаленного Агента (Node -> Hub)
 */
export interface NodeRegisterMessage {
  type: 'register';
  nodeId: string;
  token: string;
}

/**
 * Команда от Управляющего Сервера к Удаленному Агенту (Hub -> Node)
 */
export interface NodeCommandMessage<TPayload = any> {
  type: 'command';
  commandId: string;
  action: NodeCommandAction;
  payload: TPayload;
}

/**
 * Телеметрия и статус Удаленного Агента (Node -> Hub)
 */
export interface NodeStatusMessage {
  type: 'status';
  nodeId: string;
  uptime: number;
  cpuLoad: number;
  ramUsage: number;
  activeServers: string[];
}

/**
 * Результат выполнения команды Удаленным Агентом (Node -> Hub)
 */
export interface NodeResultMessage<TData = any> {
  type: 'result';
  commandId: string;
  success: boolean;
  message?: string;
  data?: TData;
}

/**
 * Пакет синхронизации адресов кластера Основной/Резервный (Hub -> Node)
 */
export interface NodeClusterSyncMessage {
  type: 'cluster_sync';
  primaryUrl: string;
  failoverUrls: string[];
  revision?: number;
}

/**
 * Пакетный запрос синхронизации Нода -> Сервер по HTTP API (POST /api/nodes/sync-batch)
 */
export interface NodeBatchSyncRequest {
  nodeId: string;
  token: string;
  telemetry?: {
    uptime: number;
    cpuLoad: number;
    ramUsage: number;
    activeServers: string[];
  };
  results?: Array<{
    commandId: string;
    success: boolean;
    message?: string;
    data?: any;
  }>;
  events?: Array<Omit<NodeEventMessage, 'type' | 'nodeId'>>;
  initialSync?: boolean;
}

/**
 * Ответ Управляющего Сервера на пакетный запрос ноды (POST /api/nodes/sync-batch)
 */
export interface NodeBatchSyncResponse {
  success: boolean;
  commands: NodeCommandMessage[];
  cluster?: {
    primaryUrl: string;
    failoverUrls: string[];
    revision: number;
  };
  message?: string;
}

/**
 * Объединенные типы сообщений протокола
 */
export type NodeToHubMessage =
  | NodeRegisterMessage
  | NodeStatusMessage
  | NodeResultMessage
  | NodeEventMessage;

export type HubToNodeMessage = NodeCommandMessage | NodeClusterSyncMessage;

export type NodeProtocolMessage = NodeToHubMessage | HubToNodeMessage;

/**
 * Профиль игры для запуска выделенного сервера и Headless Client (HC)
 */
export interface GameProfile {
  serverExe: string;
  hcExe: string;
  steamAppId: number;
  supportsWorkshop: boolean;
}

export type GameProfileKey = 'arma3' | 'arma2oa';

/**
 * Предустановленные профили серверов Arma 3 и Arma 2: Operation Arrowhead
 */
export const GAME_PROFILES: Record<GameProfileKey, GameProfile> = {
  arma3: {
    serverExe: 'arma3server_x64.exe',
    hcExe: 'arma3client_x64.exe',
    steamAppId: 233780,
    supportsWorkshop: true,
  },
  arma2oa: {
    serverExe: 'arma2oaserver.exe',
    hcExe: 'arma2oa.exe',
    steamAppId: 33930,
    supportsWorkshop: false,
  },
};

/**
 * Вспомогательные type-guard функции для валидации входящих пакетов по WebSocket
 */
export function isNodeRegisterMessage(msg: unknown): msg is NodeRegisterMessage {
  if (!msg || typeof msg !== 'object') return false;
  const candidate = msg as Record<string, unknown>;
  return (
    candidate.type === 'register' &&
    typeof candidate.nodeId === 'string' &&
    typeof candidate.token === 'string'
  );
}

export function isNodeCommandMessage(msg: unknown): msg is NodeCommandMessage {
  if (!msg || typeof msg !== 'object') return false;
  const candidate = msg as Record<string, unknown>;
  return (
    candidate.type === 'command' &&
    typeof candidate.commandId === 'string' &&
    typeof candidate.action === 'string' &&
    [
      'start_server',
      'stop_server',
      'restart_server',
      'validate_paths',
      'update_mods',
      'update_game',
      'check_game_updates',
      'check_mods_updates',
      'apply_server_cfg',
      'read_server_cfg',
      'scan_missions',
      'scan_rpt_logs',
      'read_rpt_log',
      'delete_log_file',
      'collect_crash_dumps',
      'scan_local_mods',
      'sync_keys_strict',
      'inspect_workshop',
      'purge_mod_cache',
      'check_environment',
      'configure_firewall',
      'submit_steam_guard',
      'start_hc',
      'sync_start_servers',
      'scan_be_filter_logs',
    ].includes(candidate.action) &&
    'payload' in candidate
  );
}

export function isNodeStatusMessage(msg: unknown): msg is NodeStatusMessage {
  if (!msg || typeof msg !== 'object') return false;
  const candidate = msg as Record<string, unknown>;
  return (
    candidate.type === 'status' &&
    typeof candidate.nodeId === 'string' &&
    typeof candidate.uptime === 'number' &&
    typeof candidate.cpuLoad === 'number' &&
    typeof candidate.ramUsage === 'number' &&
    Array.isArray(candidate.activeServers)
  );
}

export function isNodeResultMessage(msg: unknown): msg is NodeResultMessage {
  if (!msg || typeof msg !== 'object') return false;
  const candidate = msg as Record<string, unknown>;
  return (
    candidate.type === 'result' &&
    typeof candidate.commandId === 'string' &&
    typeof candidate.success === 'boolean'
  );
}

export function isNodeEventMessage(msg: unknown): msg is NodeEventMessage {
  if (!msg || typeof msg !== 'object') return false;
  const candidate = msg as Record<string, unknown>;
  return (
    candidate.type === 'node_event' &&
    typeof candidate.nodeId === 'string' &&
    typeof candidate.event === 'string'
  );
}

export function isNodeClusterSyncMessage(msg: unknown): msg is NodeClusterSyncMessage {
  if (!msg || typeof msg !== 'object') return false;
  const candidate = msg as Record<string, unknown>;
  return (
    candidate.type === 'cluster_sync' &&
    typeof candidate.primaryUrl === 'string' &&
    Array.isArray(candidate.failoverUrls)
  );
}

