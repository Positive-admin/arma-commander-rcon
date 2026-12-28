import type { ArmaServerNodeConfig } from './node-protocol';

export type GameType = 'Arma 3' | 'Arma Reforger' | 'Arma 2' | 'DayZ';
export type PlayerSide = 'BLUFOR' | 'OPFOR' | 'Independent' | 'Civilian';
export type ChatChannel = 'global' | 'side' | 'group' | 'direct' | 'vehicle' | 'command' | 'admin' | 'admin_team' | 'admin_dm';
export type CommentCategory = 'info' | 'warning' | 'suspect' | 'vip';
export type AdminRole = 'master' | 'senior' | 'admin' | 'moderator' | 'server';
export type ScheduleMode = 'interval' | 'exact_time';
export type ScheduledItemType = 'message' | 'command';
export type BanType = 'guid' | 'ip' | 'both';

export interface LaunchSettings {
  openAtLogin: boolean;
  startMinimized: boolean;
}

export interface ArmaServer {
  id: string;
  name: string;
  ip: string;
  port: number;
  queryPort?: number;
  rconPort: number;
  rconPassword?: string;
  hasRconPort?: boolean;
  hasRconPassword?: boolean;
  encryptedIp?: string;
  encryptedPort?: string;
  encryptedRconPort?: string;
  encryptedRconPassword?: string;
  gameType: GameType;
  currentMap: string;
  mission: string;
  playersOnline: number;
  maxPlayers: number;
  serverFps: number;
  uptime: string;
  isOnline: boolean;
  version?: string;
  battlEyeEnabled?: boolean;
  lastMapChange?: string;
  serverStartedAt?: string;
  missionStartedAt?: string;
  serverUptimeFormatted?: string;
  missionDurationFormatted?: string;
  serverUptimeSeconds?: number;
  missionElapsedSeconds?: number;
  weather?: string;
  timeOfDay?: string;
  queryLatencyMs?: number;
  lastQueryTime?: string;
  orderIndex?: number;
  chatRecordingEnabled?: boolean;
  enabled?: boolean;
  status?: 'online' | 'offline' | 'disabled';
  nodeId?: string;
  installPath?: string;
  modsPath?: string;
  isAutoStart?: boolean;
  nodeConfig?: ArmaServerNodeConfig;
}

export type ExecutionPriority = 1 | 2 | 3 | 4 | 5;

export type TransactionStatus =
  | 'queued'
  | 'running'
  | 'committed'
  | 'cancelled'
  | 'rolled_back'
  | 'failed';

export interface TransactionStepLog {
  stage: string;
  timestamp: number;
  detail?: string;
}

export interface TransactionTrace {
  txId: string;
  operationKey: string;
  dedupeKey: string;
  label: string;
  command: string;
  priority: ExecutionPriority;
  status: TransactionStatus;
  mergedCount: number;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  response?: any;
  error?: string;
  rolledBack?: boolean;
  steps: TransactionStepLog[];
}

export type SystemMessageSeverity = 'notice' | 'warning' | 'error';

export interface SystemMessage {
  id: string;
  dedupeKey: string;
  severity: SystemMessageSeverity;
  title: string;
  description: string;
  details?: string;
  source?: string;
  actionLabel?: string;
  onAction?: () => void;
  timestamp: number;
  occurrences: number;
  autoHideMs?: number;
  expiresAt?: number;
}

export type PlayerConnectionState = 'in_game' | 'lobby' | 'connecting';

export interface Player {
  id: string;
  slotId: number;
  name: string;
  ping: number;
  guid: string;
  steamId: string;
  side: PlayerSide;
  score: number;
  deaths: number;
  isAlive: boolean;
  connectionState?: PlayerConnectionState;
  ipAddress: string;
  allNicknames: string[];
  allIps: string[];
  country?: string;
  city?: string;
  firstSeen?: string;
  lastSeen?: string;
  totalPlayMinutes?: number;
  durationMinutes?: number;
  totalBans?: number;
  banHistory?: PlayerBanHistoryEntry[];
  isAdmin?: boolean;
  adminTitle?: string;
}

export interface PlayerBanHistoryEntry {
  id: string;
  reason: string;
  bannedBy: string;
  adminId?: string;
  bannedAt: string;
  expiresAt?: string;
  duration: string;
  banType?: BanType;
  serverId?: string;
  serverName?: string;
  playerName?: string;
  targetGuid?: string;
  targetIp?: string;
  active?: boolean;
  unbanType?: 'admin' | 'expired';
  unbanReason?: string;
  unbannedBy?: string;
  unbannedByAdminId?: string;
  unbannedAt?: string;
}

export interface PlayerDossier {
  id: string;
  playerGuid: string;
  steamId: string;
  currentNickname: string;
  allNicknames: { name: string; lastUsed: string }[];
  allIps: { ip: string; lastUsed: string; country?: string }[];
  lastIp: string;
  country: string;
  firstSeen: string;
  lastSeen: string; // ISO date string
  totalSessions: number;
  totalPlayMinutes: number;
  totalBans?: number;
  banCountResetAt?: string;
  banHistory?: PlayerBanHistoryEntry[];
  kills: number;
  deaths: number;
  score: number;
  serverId?: string;
  serverName?: string;
  isOnlineNow?: boolean;
  connectionState?: PlayerConnectionState;
  side?: PlayerSide;
  ping?: number;
  slotId?: number;
  serversPlayed?: { serverId: string; serverName: string; lastSeen: string }[];
  isAdmin?: boolean;
  adminTitle?: string;
}

export interface ServerTelemetryPoint {
  id: string;
  serverId: string;
  timestamp: number;
  playersOnline: number;
  maxPlayers: number;
  serverFps: number;
  latencyMs: number;
  isOnline: boolean;
  currentMap: string;
  createdAt?: string;
}

export interface PlayerComment {
  id: string;
  playerGuid: string;
  steamId: string;
  playerName: string;
  comment: string;
  adminId?: string;
  adminName: string;
  adminEmail?: string;
  category: CommentCategory;
  createdAt: string;
  updatedAt?: string;
  serverId?: string;
}

export interface BanRecord {
  id: string;
  playerGuid: string;
  steamId: string;
  playerName: string;
  banType: BanType; // 'guid' | 'ip' | 'both'
  targetGuid?: string;
  targetIp?: string;
  ipAddress?: string;
  serverName?: string;
  reason: string;
  duration: string;
  adminId?: string;
  bannedBy: string;
  bannedAt: string;
  expiresAt: string;
  serverId: string;
  active: boolean;
  unbanType?: 'admin' | 'expired';
  unbanReason?: string;
  unbannedBy?: string;
  unbannedByAdminId?: string;
  unbannedAt?: string;
}

export interface ChatMessage {
  id: string;
  serverId: string;
  serverName: string;
  channel: ChatChannel;
  senderName: string;
  senderGuid: string;
  message: string;
  timestamp: number; // unix ms
  createdAt: string;
  recipientId?: string;
  recipientName?: string;
  rconLatencyMs?: number;
  masterOnly?: boolean;
}

export interface AdminAccount {
  id: string;
  login: string;
  passwordHash: string;
  nickname: string;
  role: AdminRole;
  isActive: boolean;
  createdAt: string;
  lastLogin?: string;
  lastActiveAt?: string;
  mustChangeCredentials?: boolean;
  invitedBy?: string;
  trustedDeviceId?: string;
  trustedHardwareSig?: string;
  trustedDeviceLabel?: string;
  trustedIp?: string;
  rememberToken?: string;
  lastLoginIp?: string;
  lastLoginDevice?: string;

  // Granular server access
  allowedServerIds?: string[]; // If undefined/empty/['all'] -> all servers, otherwise specific server IDs

  // Granular function permissions (Global defaults)
  canManageServers?: boolean;
  canKickPlayers?: boolean;
  canBanPlayers?: boolean;
  canUnbanPlayers?: boolean;
  canResetBanCounter?: boolean;
  canChangeMission?: boolean;
  canManageTasks?: boolean;
  canSendRconCommands?: boolean;
  canSendDirectMessages?: boolean;
  canManageNotes?: boolean;
  enableAutomatedTasks?: boolean;
  canViewChat?: boolean;
  canSendChatMessages?: boolean;
  canExportChatHistory?: boolean;
  canViewStats?: boolean;
  canManageBackups?: boolean;
  canViewPlayers?: boolean;
  canViewDossiers?: boolean;
  canViewBans?: boolean;
  canViewNotes?: boolean;
  canViewSchedule?: boolean;
  canQueryServer?: boolean;
  canControlNodes?: boolean;
  canManageNodeConfig?: boolean;

  // In-Game Identity & Player Highlighting
  playerGuid?: string;
  steamId?: string;
  protectMyNickname?: boolean; // Protect this admin's nickname from fake admins
  notificationSettings?: AdminNotificationSettings;

  // Personal Dossier Card & Contacts (synchronized in database)
  realName?: string;
  age?: number;
  birthDate?: string;
  phone?: string;
  discord?: string;
  socialLink?: string;
  telegram?: string;
  bio?: string;

  // Individual per-server permission overrides: serverId -> AdminServerPermissions
  serverPermissions?: Record<string, AdminServerPermissions>;

  customMainTabOrder?: string[];
  customSettingsTabOrder?: string[];
}

export interface AdminNotificationSettings {
  soundEnabled: boolean;
  browserPushEnabled: boolean;
  notifyOnNewBans: boolean;
  notifyOnDirectMessages: boolean;
  notifyOnPlayerConnect: boolean;
  soundVolume?: number; // 0 - 100
}

export interface AdminServerPermissions {
  canKickPlayers?: boolean;
  canBanPlayers?: boolean;
  canUnbanPlayers?: boolean;
  canResetBanCounter?: boolean;
  canChangeMission?: boolean;
  canManageTasks?: boolean;
  canSendRconCommands?: boolean;
  canSendDirectMessages?: boolean;
  canManageNotes?: boolean;
  canViewChat?: boolean;
  canSendChatMessages?: boolean;
  canExportChatHistory?: boolean;
  canViewStats?: boolean;
  canManageServers?: boolean;
  canManageBackups?: boolean;
  canViewPlayers?: boolean;
  canViewDossiers?: boolean;
  canViewBans?: boolean;
  canViewNotes?: boolean;
  canViewSchedule?: boolean;
  canQueryServer?: boolean;
  canControlNodes?: boolean;
  canManageNodeConfig?: boolean;
}

export interface ScheduledTask {
  id: string;
  serverId: string;
  serverName?: string;
  /** Список ID целевых серверов для выборочного запуска (если пусто — используется serverId) */
  targetServerIds?: string[];
  type: ScheduledItemType;
  title: string;
  content: string;
  channel: ChatChannel;
  mode: ScheduleMode;
  intervalMinutes?: number;
  exactTime?: string;
  enabled: boolean;
  lastExecuted?: string;
  executionCount?: number;
  /** Планировщик расписания: дни недели (1=Пн .. 7=Вс); если пусто/undefined — каждый день */
  daysOfWeek?: number[];
  /** Планировщик расписания: задержка после старта сервера (в минутах) */
  delayFromStartMinutes?: number;
  /** Планировщик расписания: максимум повторов (loop); 0 или undefined — бесконечно */
  maxLoops?: number;
  /** Исполнитель: серверный движок BattlEye (24/7) или клиент-лидер */
  executionMode?: 'server_engine' | 'client_leader';
  /** Внешняя команда/скрипт на привязанной ноде (Внешняя команда) */
  nodeScriptCmd?: string;
}

export interface MySQLBackupNode {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  password?: string;
  hasUser?: boolean;
  hasPassword?: boolean;
  encryptedUser?: string;
  encryptedPassword?: string;
  database: string;
  ssl: boolean;
  enabled: boolean;
  priority: number;
  isConnected?: boolean;
  isOnline?: boolean;
  addedBy?: string;
  addedAt?: string;
  lastChecked?: string;
  lastError?: string;
  latencyMs?: number;
  version?: string;
}

export interface ServerUpnpMappingEntry {
  description?: string;
  protocol?: string;
  publicPort?: number;
  privatePort?: number;
  ttl?: number;
  enabled?: boolean;
}

export interface ServerUpnpStatus {
  enabled: boolean;
  mapped: boolean;
  protocol: 'UPnP' | 'NAT-PMP' | 'NONE' | string;
  internalPort: number;
  externalPort: number;
  externalIp?: string;
  localIp?: string;
  gateway?: string;
  udpMapped?: boolean;
  description?: string;
  leaseTtlSec?: number;
  activeMappings?: ServerUpnpMappingEntry[];
  inFlight?: boolean;
  lastAttemptAt?: number | null;
  lastSuccessAt?: number | null;
  error?: string | null;
  natPmpError?: string | null;
  connectUrlExternal?: string;
  connectUrlLocal?: string;
}

export interface ServerRuntimeSettings {
  listenPort: number;
  bindHost: string;
  upnpEnabled: boolean;
  upnpTcpEnabled: boolean;
  upnpUdpEnabled: boolean;
  upnpLeaseTtlSec: number;
  upnpAutoRenew: boolean;
  upnpDescription: string;
  upnpAdditionalPorts: number[];
  rconPollTimeoutMs: number;
  rconMaintainerIntervalMs: number;
  sqlRefreshIntervalMs: number;
  autoCloudBackupEnabled: boolean;
  autoCloudBackupIntervalMs: number;
  requireTrustedDeviceForAutoLogin: boolean;
  allowRemoteClients: boolean;
}

export interface ServerRuntimeMetrics {
  version: string;
  pid: number;
  hostname: string;
  platform: string;
  nodeVersion: string;
  uptimeSec: number;
  memoryRssMb: number;
  memoryHeapMb: number;
  listeningPort: number;
  localIp: string;
  externalIp: string;
  activeWsClients: number;
  activeSseClients: number;
  rconActiveSessions: number;
  sqlConnected: boolean;
  adminsCount: number;
  serversCount: number;
  queue?: {
    inFlight?: any;
    queuedCount: number;
    hasPriority5PendingOrRunning?: boolean;
    queued?: any[];
    recentHistory?: any[];
  };
}

export interface MasterServerConfigResponse {
  success: boolean;
  runtime: ServerRuntimeSettings;
  sql: {
    host: string;
    port: number;
    database: string;
    user: string;
    hasUser?: boolean;
    hasPassword: boolean;
    yandexDiskUrl: string;
    allowLocalOfflineMode: boolean;
    forceLocalOfflineMode: boolean;
    backupDatabases: Array<{
      id: string;
      name: string;
      host: string;
      port: number;
      database: string;
      user: string;
      hasUser?: boolean;
      hasPassword: boolean;
      ssl: boolean;
      enabled: boolean;
      priority: number;
      isConnected: boolean;
      lastError?: string;
      latencyMs?: number;
    }>;
  };
  upnp: ServerUpnpStatus;
  haLeader?: {
    isLeader: boolean;
    role: string;
    selfInstanceId: string;
    selfHost: string;
    activeLeaderId: string;
    activeLeaderHost: string;
    leaseTtlSec: number;
    lastCheckedAt: string;
  };
  metrics: ServerRuntimeMetrics;
  sqlTestResult?: any;
  upnpStatus?: ServerUpnpStatus;
  restartRequiredForPort?: boolean;
  timestamp: number;
  error?: string;
}

export interface MySQLConfig {
  host: string;
  port: number;
  user: string;
  password?: string;
  encryptedUser?: string;
  encryptedPassword?: string;
  database: string;
  ssl: boolean;
  isConnected?: boolean;
  lastChecked?: string;
  yandexDiskUrl?: string;
  yandexOAuthToken?: string;
  backupDatabases?: MySQLBackupNode[];
  allowLocalOfflineMode?: boolean;
  forceLocalOfflineMode?: boolean;
  activeDatabaseNodeId?: string;
  activeDatabaseNodeLabel?: string;
  updateServerUrl?: string;
  currentVersion?: string;
  changelog?: string;
  announcedVersion?: string;
  announcedAt?: string;
  announcedBy?: string;
  updateSourceType?: 'server' | 'github' | 'yandex';
  githubReleaseUrl?: string;
}

export interface NetworkNode {
  node_id: string;
  role: 'master' | 'worker' | 'admin';
  ip_address: string;
  port: number;
  status: 'ONLINE' | 'OFFLINE' | 'WAITING';
  last_ping_ms: number;
  hostname?: string;
  admin_nickname?: string;
  firewall_rule_active?: boolean;
  updated_at?: string;
}

export type ForbiddenNicknameMatchType = 'contains' | 'exact' | 'regex';
export type ForbiddenNicknameCategory =
  | 'offensive'
  | 'politics'
  | 'impersonation'
  | 'unacceptable'
  | 'advertising'
  | 'other';

export interface ForbiddenNicknameRule {
  id: string;
  pattern: string;
  matchType: ForbiddenNicknameMatchType;
  category: ForbiddenNicknameCategory;
  customReason?: string;
  note?: string;
  enabled: boolean;
  addedBy: string;
  createdAt: string;
  updatedAt?: string;
  kickCount?: number;
  lastTriggeredAt?: string;
  lastTriggeredPlayer?: string;
}

export interface ForbiddenNicknameKickLogEntry {
  id: string;
  playerName: string;
  playerGuid: string;
  ipAddress?: string;
  serverId: string;
  serverName: string;
  matchedRuleId: string;
  matchedPattern: string;
  kickReason: string;
  reason?: string;
  timestamp: number;
  createdAt: string;
}

export interface ForbiddenNicknamesConfig {
  autoKickEnabled: boolean;
  defaultKickReason: string;
  announceInGlobalChat: boolean;
  protectAdminsFromAutoKick: boolean;
  ignoreSquadTagsOnExactMatch: boolean;
  rules: ForbiddenNicknameRule[];
  recentKickLogs: ForbiddenNicknameKickLogEntry[];
  builtinSeedVersion?: number;
  updatedAt?: string;
  updatedBy?: string;
}

export type ChatVisibilityFilterMatchType = 'contains' | 'exact' | 'regex';

export interface ChatVisibilityFilterRule {
  id: string;
  pattern: string;
  matchType: ChatVisibilityFilterMatchType;
  enabled: boolean;
  note?: string;
  addedBy?: string;
  createdAt?: string;
}

export interface ChatVisibilityFilterConfig {
  enabled: boolean;
  rules: ChatVisibilityFilterRule[];
  updatedAt?: string;
  updatedBy?: string;
}

declare global {
  const __APP_VERSION__: string | undefined;

  interface Window {
    electronAPI: {
      isElectron: boolean;
      platform: string;
      version: string;
      getAppVersion?: () => Promise<string>;
      setMinimizeToTray: (enabled: boolean) => Promise<any>;
      getMinimizeToTray: () => Promise<any>;
      hideToTrayNow: () => Promise<any>;
      trimMemory: () => Promise<any>;
      setAutoStart: (enabled: boolean) => Promise<any>;
      getAutoStart: () => Promise<any>;
      getLaunchSettings?: () => Promise<{
        success?: boolean;
        openAtLogin?: boolean;
        startMinimized?: boolean;
        executablePath?: string;
        registryKey?: string;
        error?: string;
      }>;
      setLaunchSettings?: (settings: LaunchSettings) => Promise<{
        success?: boolean;
        openAtLogin?: boolean;
        startMinimized?: boolean;
        executablePath?: string;
        registryKey?: string;
        error?: string;
      }>;
      getUserRole: () => Promise<any>;
      updateUserRole: (newRole: string) => Promise<any>;
      getUpdaterCapabilities?: () => Promise<{
        canAutoUpdate: boolean;
        isPackaged: boolean;
        isPortable: boolean;
        supportsBlockmapDelta: boolean;
        channel?: 'latest' | 'server';
        appMode?: 'client' | 'server';
        reason?: string;
      }>;
      setUpdateUrl: (url: string) => Promise<any>;
      checkForUpdates?: (url?: string, fallbackUrl?: string) => Promise<any>;
      downloadUpdate?: (url?: string, fallbackUrl?: string) => Promise<any>;
      installUpdate?: (params?: { version?: string; fileName?: string; localPath?: string; url?: string; applyDownloaded?: boolean }) => Promise<any>;
      onUpdateEvent: (channel: string, callback: (...args: any[]) => void) => void;
      openExternalUrl?: (url: string) => Promise<any>;
      getAppMode?: () => Promise<{ mode: 'client' | 'server'; directSqlAllowed: boolean; directRconAllowed: boolean }>;
      restartApp?: () => Promise<any>;
    };
  }
}


