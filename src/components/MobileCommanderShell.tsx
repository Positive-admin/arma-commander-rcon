import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_MOBILE_ALERT_SETTINGS,
  VIBRATION_PATTERNS,
  ANDROID_ALERT_EVENTS,
  getAndroidNativeStatus,
  requestAndroidNotificationPermission,
  requestAndroidIgnoreBatteryOptimizations,
  openAndroidSystemNotificationSettings,
  triggerAndroidVibration,
  triggerAndroidShadeAlert,
  type MobileAlertSettings,
  type AndroidNativeStatus,
  type VibrationPatternId,
  type VibrationIntensity,
} from '../services/androidNativeBridge';
import {
  Server,
  Users,
  MessageSquare,
  ShieldAlert,
  Menu,
  RefreshCw,
  Send,
  Search,
  LogOut,
  Monitor,
  Copy,
  Check,
  Terminal,
  Shield,
  Clock,
  FileText,
  BarChart3,
  Crown,
  Settings,
  Ban,
  UserX,
  Mail,
  Info,
  ArrowLeft,
  Filter,
  Volume2,
  VolumeX,
  Bell,
  Palette,
  Trash2,
  ChevronDown,
  Download,
  Sparkles,
  RotateCcw,
  Lock,
  Fingerprint,
  Map as MapIcon,
  Plus,
  Play,
  Power,
  Unlock,
  Megaphone,
  AlertTriangle,
  Smartphone,
  BatteryCharging,
  Moon,
  Vibrate,
  Activity,
} from 'lucide-react';
import type {
  ArmaServer,
  Player,
  ChatMessage,
  BanRecord,
  PlayerDossier,
  PlayerComment,
  ScheduledTask,
  AdminAccount,
  ServerTelemetryPoint,
  ForbiddenNicknamesConfig,
} from '../types/arma';
import type { UiThemeConfig, UiAnimationsConfig } from '../services/uiThemeService';
import {
  UI_THEME_PRESETS,
  DEFAULT_UI_ANIMATIONS,
  normalizeUiAnimations,
} from '../services/uiThemeService';
import {
  AnimatedNumber,
  ServerSparkline,
  FpsHealthBadge,
  analyzePlayerRisk,
  findWatchlistMatch,
} from './ModernUiWidgets';
import { WebhookAndTemplatesPanel } from './WebhookAndTemplatesPanel';
import { TeamOpsWorkspace } from './TeamOpsWorkspace';
import {
  DEFAULT_TEAM_QUICK_TEMPLATES,
  triggerDeviceNotification,
  isDevicePinEnabled,
  setDevicePin,
  clearDevicePin,
  verifyDevicePin,
  type TeamQuickTemplates,
} from '../services/teamTemplatesService';
import {
  fetchChatWindowChunkFromMariaDB,
  fetchBansByCursorFromMariaDB,
  fetchCommentsByCursorFromMariaDB,
  searchPlayerDossiersInMySQL,
  toggleScheduledTask,
  saveScheduledTask,
  deleteScheduledTask,
  saveForbiddenNicknamesConfig,
  deletePlayerComment,
  logChatMessage,
} from '../services/armaDb';
import {
  buildClientServerApiUrl,
  getActiveAdminAuthHeaders,
} from '../services/clientServerConfig';
import { formatMoscowChatMessageTime, getMoscowDateKey, shiftMoscowDateKey } from '../utils/moscowTime';

export type MobileTabId = 'servers' | 'players' | 'chat' | 'bans_dossiers' | 'more';
export type MobileSubScreen =
  | null
  | 'missions_control'
  | 'team_ops'
  | 'moderation'
  | 'schedule'
  | 'forbidden_nicks'
  | 'servers_admin'
  | 'comments'
  | 'stats'
  | 'admin_chat'
  | 'settings'
  | 'master';

const CHAT_CHANNELS: { id: string; label: string; themeKey?: keyof UiThemeConfig; defaultColor?: string }[] = [
  { id: 'ALL', label: 'Все' },
  { id: 'global', label: 'Общий', themeKey: 'chatGlobalColor', defaultColor: '#3b82f6' },
  { id: 'side', label: 'Фракция', themeKey: 'chatSideColor', defaultColor: '#0ea5e9' },
  { id: 'command', label: 'Командный', themeKey: 'chatCommandColor', defaultColor: '#eab308' },
  { id: 'group', label: 'Группа', themeKey: 'chatGroupColor', defaultColor: '#10b981' },
  { id: 'vehicle', label: 'Транспорт', themeKey: 'chatVehicleColor', defaultColor: '#f97316' },
  { id: 'direct', label: 'Прямой', themeKey: 'chatDirectColor', defaultColor: '#94a3b8' },
  { id: 'system', label: 'Система', themeKey: 'chatSystemColor', defaultColor: '#f43f5e' },
  { id: 'auto_dispatch', label: 'Авто-сообщения', defaultColor: '#38bdf8' },
];

const MOBILE_CHAT_COLOR_ITEMS: {
  key: 'chatGlobalColor' | 'chatSideColor' | 'chatCommandColor' | 'chatGroupColor' | 'chatVehicleColor' | 'chatDirectColor' | 'chatSystemColor';
  channelId: string;
  label: string;
  sampleSender: string;
  sampleText: string;
  defaultColor: string;
}[] = [
  { key: 'chatGlobalColor', channelId: 'global', label: 'Общий (Global)', sampleSender: 'Soldier_RU', sampleText: 'Всем привет на сервере!', defaultColor: '#3b82f6' },
  { key: 'chatSideColor', channelId: 'side', label: 'Фракция (Side)', sampleSender: 'Alpha-1', sampleText: 'Техника на севере от базы', defaultColor: '#0ea5e9' },
  { key: 'chatCommandColor', channelId: 'command', label: 'Командный (Command)', sampleSender: 'Командир', sampleText: 'Отряд 2, выдвигайтесь к точке B', defaultColor: '#eab308' },
  { key: 'chatGroupColor', channelId: 'group', label: 'Группа (Group)', sampleSender: 'Medic', sampleText: 'Прикройте, перевязываю бойца', defaultColor: '#10b981' },
  { key: 'chatVehicleColor', channelId: 'vehicle', label: 'Транспорт (Vehicle)', sampleSender: 'Водитель', sampleText: 'Вертушка на подлёте, 30 секунд', defaultColor: '#f97316' },
  { key: 'chatDirectColor', channelId: 'direct', label: 'Прямой (Direct)', sampleSender: 'Sniper', sampleText: 'Тихо, противник рядом', defaultColor: '#94a3b8' },
  { key: 'chatSystemColor', channelId: 'system', label: 'Система / RCON (System)', sampleSender: '[BATTLEYE]', sampleText: 'Плановый рестарт через 15 минут', defaultColor: '#f43f5e' },
];

function hexToRgbaSafe(hex: string, alpha: number): string {
  const clean = String(hex || '').replace('#', '').trim();
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  return `rgba(148, 163, 184, ${alpha})`;
}

function getMobileChannelVisual(
  rawChannel: string | undefined,
  theme: UiThemeConfig
): { label: string; color: string } {
  const ch = String(rawChannel || 'global').toLowerCase().trim();
  if (ch === 'global' || ch === 'общий') {
    return { label: 'Общий', color: theme?.chatGlobalColor || '#3b82f6' };
  }
  if (ch === 'side' || ch === 'фракция' || ch === 'сторона') {
    return { label: 'Фракция', color: theme?.chatSideColor || '#0ea5e9' };
  }
  if (ch === 'command' || ch === 'командный') {
    return { label: 'Командный', color: theme?.chatCommandColor || '#eab308' };
  }
  if (ch === 'group' || ch === 'группа') {
    return { label: 'Группа', color: theme?.chatGroupColor || '#10b981' };
  }
  if (ch === 'vehicle' || ch === 'транспорт') {
    return { label: 'Транспорт', color: theme?.chatVehicleColor || '#f97316' };
  }
  if (ch === 'direct' || ch === 'прямой') {
    return { label: 'Прямой', color: theme?.chatDirectColor || '#94a3b8' };
  }
  if (ch === 'auto_dispatch' || ch === 'auto_message' || ch === 'auto') {
    return { label: 'Авто', color: '#38bdf8' };
  }
  if (ch === 'system' || ch === 'система' || ch === 'rcon' || ch === 'admin') {
    return { label: ch === 'rcon' ? 'RCON' : 'Система', color: theme?.chatSystemColor || '#f43f5e' };
  }
  return { label: rawChannel || 'Чат', color: theme?.chatGlobalColor || '#3b82f6' };
}

function classifyMobileMessageChannelKey(m: ChatMessage): string {
  const ch = String(m.channel || 'global').toLowerCase().trim();
  const guid = String(m.senderGuid || '').toLowerCase();
  const sender = String(m.senderName || '').toLowerCase();
  if (
    ch === 'auto_dispatch' ||
    ch === 'auto_message' ||
    ch === 'auto' ||
    guid === 'auto-dispatch' ||
    sender.includes('авто-сообщение') ||
    sender.includes('авто-команда')
  ) {
    return 'auto_dispatch';
  }
  if (ch === 'admin' || ch === 'system' || ch === 'rcon') return 'system';
  return ch;
}

const BUTTON_COLORS: { id: string; label: string; hex: string }[] = [
  { id: 'amber', label: 'Янтарь', hex: '#f59e0b' },
  { id: 'cyan', label: 'Циан', hex: '#06b6d4' },
  { id: 'emerald', label: 'Изумруд', hex: '#10b981' },
  { id: 'purple', label: 'Фиолет', hex: '#a855f7' },
  { id: 'rose', label: 'Рубин', hex: '#f43f5e' },
  { id: 'blue', label: 'Синий', hex: '#3b82f6' },
];

const SERVER_BADGE_PALETTE = [
  '#f59e0b', // amber (#1)
  '#06b6d4', // cyan (#2)
  '#10b981', // emerald (#3)
  '#a855f7', // purple (#4)
  '#f43f5e', // rose (#5)
  '#3b82f6', // blue (#6)
];

function resolveMobileChatServerBadge(
  msg: ChatMessage,
  servers: ArmaServer[]
): { label: string; color: string; serverId: string; serverName: string } {
  const idxById = msg.serverId ? servers.findIndex((s) => s.id === msg.serverId) : -1;
  const idx =
    idxById >= 0
      ? idxById
      : msg.serverName
      ? servers.findIndex(
          (s) => s.name.trim().toLowerCase() === String(msg.serverName || '').trim().toLowerCase()
        )
      : -1;
  if (idx >= 0) {
    const srv = servers[idx];
    return {
      label: `#${idx + 1} ${srv.name}`,
      color: SERVER_BADGE_PALETTE[idx % SERVER_BADGE_PALETTE.length],
      serverId: srv.id,
      serverName: srv.name,
    };
  }
  const fallbackName = String(msg.serverName || '').trim() || 'Сервер';
  return {
    label: fallbackName,
    color: '#64748b',
    serverId: msg.serverId || '',
    serverName: fallbackName,
  };
}

function extractMobileChatPlayerName(msg: ChatMessage): string {
  const rawSender = String(msg.senderName || '').trim();
  const rawGuid = String(msg.senderGuid || '').trim().toLowerCase();
  const isSystemSender =
    !rawSender ||
    rawSender === '[СИСТЕМА СЕРВЕРА]' ||
    rawSender === '[СИСТЕМА]' ||
    rawSender === '[BATTLEYE СЕРВЕР]' ||
    rawSender === '[АВТО-СООБЩЕНИЕ]' ||
    rawSender === '[АВТО-КОМАНДА]' ||
    rawSender.startsWith('[ОТВЕТ') ||
    rawSender.startsWith('[ОШИБКА') ||
    rawGuid === 'system' ||
    rawGuid === 'rcon-engine' ||
    rawGuid === 'admin-rcon';

  if (!isSystemSender) {
    return rawSender;
  }

  const text = String(msg.message || '');
  const joinMatch =
    text.match(/Никнейм:\s*([^|()]+)/i) || text.match(/\[ВХОД\]\s*([^|()]+)/i);
  if (joinMatch && joinMatch[1]) return joinMatch[1].trim();

  const leaveMatch =
    text.match(/\[ИГРОК ОТКЛЮЧИЛСЯ\]\s*Игрок\s+(.+?)\s*\(IP:/i) ||
    text.match(/\[ВЫХОД\]\s*(.+?)\s*\(IP:/i);
  if (leaveMatch && leaveMatch[1]) return leaveMatch[1].trim();

  const kickBanMatch =
    text.match(/\[KICK\]\s*Игрок\s+(.+?)\s*\(/i) ||
    text.match(/\[BAN\]\s*(.+?)\s+заблокирован/i);
  if (kickBanMatch && kickBanMatch[1]) return kickBanMatch[1].trim();

  const beGuidMatch = text.match(/Player\s+#\d+\s+(.+?)\s+-\s+BE\s+GUID:/i);
  if (beGuidMatch && beGuidMatch[1]) return beGuidMatch[1].trim();

  return '';
}

const SOUND_TONES: { id: string; label: string }[] = [
  { id: 'soft_chime', label: 'Мягкий звон' },
  { id: 'tactical_ping', label: 'Тактический пинг' },
  { id: 'radar_blip', label: 'Радар' },
  { id: 'subtle_click', label: 'Тихий клик' },
];

export interface MobileCommanderShellProps {
  currentUser: AdminAccount;
  servers: ArmaServer[];
  currentServer: ArmaServer | null;
  activePlayers: Player[];
  customServerPlayers?: Record<string, Player[]>;
  chatLogs: ChatMessage[];
  bans: BanRecord[];
  dossiers: PlayerDossier[];
  comments: PlayerComment[];
  scheduledTasks: ScheduledTask[];
  adminAccounts: AdminAccount[];
  quickTemplates?: TeamQuickTemplates;
  serverSparklineMap?: Record<string, number[]>;
  telemetryHistory?: ServerTelemetryPoint[];
  isRefreshing: boolean;
  isMasterAdmin: boolean;
  appVersion: string;
  remoteVersion: string;
  isNewerUpdateAvailable: boolean;
  uiTheme: UiThemeConfig;
  buttonColorTheme: string;
  logFontFamily: 'mono' | 'sans' | 'consolas';
  adminNotificationSettings: any;
  mobileAlertSettings?: MobileAlertSettings;
  onUpdateMobileAlerts?: (
    updater:
      | Partial<MobileAlertSettings>
      | ((prev: MobileAlertSettings) => MobileAlertSettings)
  ) => void;
  serverMissionsMap?: Record<string, string[]>;
  forbiddenNicksConfig?: ForbiddenNicknamesConfig;
  onFetchServerMissions?: (server: ArmaServer) => Promise<string[]>;
  onExecuteScheduledTask?: (task: ScheduledTask) => Promise<void>;
  onScanForbiddenOnline?: () => void;
  onToggleServerEnabled?: (server: ArmaServer) => Promise<void>;
  onDeleteServer?: (serverId: string, serverName: string) => void;
  onAddServer?: (input: {
    name: string;
    ip: string;
    port: number;
    queryPort?: number;
    rconPort: number;
    rconPassword: string;
    gameType: 'Arma 2' | 'Arma 3' | 'Arma Reforger';
  }) => Promise<void>;
  onOpenCommandPalette?: () => void;
  onTemplatesUpdated?: (next: TeamQuickTemplates) => void;
  getServerOnlineCount: (srv: ArmaServer) => number;
  getPlayerBanCount: (player: Player) => number;
  onSelectServer: (serverId: string) => void;
  onRefreshAll: () => void;
  onOpenPlayerInfo: (player: Player) => void;
  onOpenPlayerDm: (player: Player) => void;
  onOpenPlayerKick: (player: Player) => void;
  onOpenPlayerBan: (player: Player) => void;
  onOpenChatPlayer?: (msg: ChatMessage) => void;
  onSendChatOrRcon: (server: ArmaServer, text: string, isRawCommand: boolean) => Promise<void>;
  onUnbanRecord: (ban: BanRecord) => void;
  onOpenDossierByGuid: (dossier: PlayerDossier) => void;
  onOpenChatVisibilityFilter: () => void;
  onOpenUpdateModal: () => void;
  onSelectTheme: (theme: UiThemeConfig) => void;
  onSelectButtonColor: (color: string) => void;
  onSelectLogFont: (font: 'mono' | 'sans' | 'consolas') => void;
  onUpdateNotifications: (patch: any) => void;
  onTestNotificationSound: () => void;
  onSwitchToDesktopView: () => void;
  onShowToast: (msg: string) => void;
  onLogout: () => void;
}

export const MobileCommanderShell: React.FC<MobileCommanderShellProps> = ({
  currentUser,
  servers,
  currentServer,
  activePlayers,
  customServerPlayers = {},
  chatLogs,
  bans,
  dossiers,
  comments,
  scheduledTasks,
  adminAccounts,
  quickTemplates = DEFAULT_TEAM_QUICK_TEMPLATES,
  serverSparklineMap = {},
  telemetryHistory = [],
  isRefreshing,
  isMasterAdmin,
  appVersion,
  remoteVersion,
  isNewerUpdateAvailable,
  uiTheme,
  buttonColorTheme,
  logFontFamily,
  adminNotificationSettings,
  mobileAlertSettings = DEFAULT_MOBILE_ALERT_SETTINGS,
  onUpdateMobileAlerts,
  serverMissionsMap = {},
  forbiddenNicksConfig,
  onFetchServerMissions,
  onExecuteScheduledTask,
  onScanForbiddenOnline,
  onToggleServerEnabled,
  onDeleteServer,
  onAddServer,
  onOpenCommandPalette,
  onTemplatesUpdated,
  getServerOnlineCount,
  getPlayerBanCount,
  onSelectServer,
  onRefreshAll,
  onOpenPlayerInfo,
  onOpenPlayerDm,
  onOpenPlayerKick,
  onOpenPlayerBan,
  onOpenChatPlayer,
  onSendChatOrRcon,
  onUnbanRecord,
  onOpenDossierByGuid,
  onOpenChatVisibilityFilter,
  onOpenUpdateModal,
  onSelectTheme,
  onSelectButtonColor,
  onSelectLogFont,
  onUpdateNotifications,
  onTestNotificationSound,
  onSwitchToDesktopView,
  onShowToast,
  onLogout,
}) => {
  const [tab, setTab] = useState<MobileTabId>('servers');
  const [subScreen, setSubScreen] = useState<MobileSubScreen>(null);

  // Players state
  const [playerQuery, setPlayerQuery] = useState('');
  const [copiedKey, setCopiedKey] = useState('');

  // Mobile chat tapped player action menu
  const [chatActionTarget, setChatActionTarget] = useState<{
    msg: ChatMessage;
    playerName: string;
    serverId: string;
    serverName: string;
    serverColor: string;
    serverLabel: string;
    onlinePlayer: Player | null;
  } | null>(null);

  const openChatPlayerActionMenu = useCallback(
    (msg: ChatMessage) => {
      const playerName = extractMobileChatPlayerName(msg);
      if (!playerName) return;
      const badge = resolveMobileChatServerBadge(msg, servers);
      const targetLower = playerName.replace(/^\[Админ\s+|\].*$/gi, '').trim().toLowerCase();
      const targetGuid = String(msg.senderGuid || '').trim().toLowerCase();
      const validGuid =
        targetGuid &&
        targetGuid !== 'system' &&
        targetGuid !== 'admin-console' &&
        targetGuid !== 'admin-rcon' &&
        targetGuid !== 'rcon-broadcast'
          ? targetGuid
          : '';

      const pool: Player[] = [
        ...(badge.serverId ? customServerPlayers[badge.serverId] || [] : []),
        ...activePlayers,
        ...Object.values(customServerPlayers).flat(),
      ];

      const onlinePlayer =
        pool.find(
          (p) =>
            (validGuid && String(p?.guid || '').toLowerCase() === validGuid) ||
            String(p?.name || '').trim().toLowerCase() === playerName.toLowerCase() ||
            String(p?.name || '').trim().toLowerCase() === targetLower
        ) || null;

      setChatActionTarget({
        msg,
        playerName,
        serverId: badge.serverId,
        serverName: badge.serverName,
        serverColor: badge.color,
        serverLabel: badge.label,
        onlinePlayer,
      });
    },
    [servers, customServerPlayers, activePlayers]
  );

  // Chat DB archive + multi-select filters state (full PC parity)
  const [chatServerMode, setChatServerMode] = useState<'active' | 'all' | 'custom'>('active');
  const [selectedChatServerIds, setSelectedChatServerIds] = useState<string[]>([]);
  const [disabledChatChannels, setDisabledChatChannels] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(`arma_mobile_chat_disabled_ch_${currentUser?.id || 'default'}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map(String);
      }
    } catch {}
    return [];
  });
  const [chatDatePreset, setChatDatePreset] = useState<'all' | 'today' | 'yesterday' | '3days' | '7days' | 'custom'>('all');
  const [chatCustomStartDate, setChatCustomStartDate] = useState('');
  const [chatCustomEndDate, setChatCustomEndDate] = useState('');
  const [chatSortOrder, setChatSortOrder] = useState<'newest' | 'oldest'>('newest');
  const [chatSearchQuery, setChatSearchQuery] = useState('');
  const [chatFiltersOpen, setChatFiltersOpen] = useState(false);

  const toggleMobileChatChannel = useCallback(
    (chId: string) => {
      if (chId === 'ALL') {
        setDisabledChatChannels([]);
        try {
          localStorage.setItem(`arma_mobile_chat_disabled_ch_${currentUser?.id || 'default'}`, '[]');
        } catch {}
        return;
      }
      setDisabledChatChannels((prev) => {
        const next = prev.includes(chId) ? prev.filter((x) => x !== chId) : [...prev, chId];
        try {
          localStorage.setItem(
            `arma_mobile_chat_disabled_ch_${currentUser?.id || 'default'}`,
            JSON.stringify(next)
          );
        } catch {}
        return next;
      });
    },
    [currentUser?.id]
  );

  const toggleMobileChatServer = useCallback((srvId: string) => {
    setChatServerMode('custom');
    setSelectedChatServerIds((prev) => {
      if (prev.includes(srvId)) {
        const next = prev.filter((id) => id !== srvId);
        if (next.length === 0) {
          setChatServerMode('active');
        }
        return next;
      }
      return [...prev, srvId];
    });
  }, []);
  const [dbChats, setDbChats] = useState<ChatMessage[]>([]);
  const [dbChatLoading, setDbChatLoading] = useState(false);
  const [dbChatHasMore, setDbChatHasMore] = useState(false);
  const [dbChatTotal, setDbChatTotal] = useState<number>(0);
  const [dbChatCursor, setDbChatCursor] = useState<number>(0);
  const [chatInput, setChatInput] = useState('');
  const [chatMode, setChatMode] = useState<'say' | 'rcon'>('say');
  const [isSendingChat, setIsSendingChat] = useState(false);

  // Bans & Dossiers DB archive state
  const [banSubTab, setBanSubTab] = useState<'bans' | 'dossiers'>('bans');
  const [banActiveOnly, setBanActiveOnly] = useState(true);
  const [banSearch, setBanSearch] = useState('');
  const [dbBans, setDbBans] = useState<BanRecord[]>([]);
  const [dbBansLoading, setDbBansLoading] = useState(false);
  const [dbBansHasMore, setDbBansHasMore] = useState(false);
  const [dbDossiers, setDbDossiers] = useState<PlayerDossier[]>([]);
  const [dbDossiersTotal, setDbDossiersTotal] = useState<number>(0);
  const [dbDossiersLoading, setDbDossiersLoading] = useState(false);

  // Comments DB archive state
  const [commentSearch, setCommentSearch] = useState('');
  const [dbComments, setDbComments] = useState<PlayerComment[]>([]);
  const [dbCommentsLoading, setDbCommentsLoading] = useState(false);
  const [dbCommentsHasMore, setDbCommentsHasMore] = useState(false);

  // Admin Team Chat state
  const [adminChatItems, setAdminChatItems] = useState<ChatMessage[]>([]);
  const [adminChatLoading, setAdminChatLoading] = useState(false);
  const [adminChatText, setAdminChatText] = useState('');

  // BattlEye Moderation mobile state
  const [modServerId, setModServerId] = useState<string>('');
  const [modConfig, setModConfig] = useState<any>(null);
  const [modAuditLogs, setModAuditLogs] = useState<any[]>([]);
  const [modLoading, setModLoading] = useState(false);
  const [modSaving, setModSaving] = useState(false);
  const [mobileChatAnimNonce, setMobileChatAnimNonce] = useState(0);

  // Missions / Map Switcher & Quick RCON Controls state
  const [missionSearch, setMissionSearch] = useState('');
  const [customMissionName, setCustomMissionName] = useState('');
  const [loadingMissions, setLoadingMissions] = useState(false);
  const [globalBroadcastText, setGlobalBroadcastText] = useState('');
  const [sendingGlobalBroadcast, setSendingGlobalBroadcast] = useState(false);

  // Mobile Auto-Message Creator state
  const [showAddTaskForm, setShowAddTaskForm] = useState(false);
  const [newTaskType, setNewTaskType] = useState<'message' | 'command'>('message');
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskContent, setNewTaskContent] = useState('');
  const [newTaskMode, setNewTaskMode] = useState<'interval' | 'exact_time'>('interval');
  const [newTaskIntervalMin, setNewTaskIntervalMin] = useState(30);
  const [newTaskExactTime, setNewTaskExactTime] = useState('06:00');
  const [newTaskDays, setNewTaskDays] = useState<number[]>([1, 2, 3, 4, 5, 6, 7]);
  const [newTaskAllServers, setNewTaskAllServers] = useState(true);
  const [newTaskServerIds, setNewTaskServerIds] = useState<string[]>([]);
  const [savingTask, setSavingTask] = useState(false);

  // Mobile Forbidden Nicks Creator state
  const [newForbPattern, setNewForbPattern] = useState('');
  const [newForbMatchType, setNewForbMatchType] = useState<'contains' | 'exact' | 'regex'>('contains');
  const [newForbReason, setNewForbReason] = useState('');

  // Mobile Server Admin Creator state
  const [showAddSrvForm, setShowAddSrvForm] = useState(false);
  const [newSrvName, setNewSrvName] = useState('');
  const [newSrvIp, setNewSrvIp] = useState('');
  const [newSrvPort, setNewSrvPort] = useState('2302');
  const [newSrvQueryPort, setNewSrvQueryPort] = useState('');
  const [newSrvRconPort, setNewSrvRconPort] = useState('2306');
  const [newSrvRconPass, setNewSrvRconPass] = useState('');
  const [newSrvGameType, setNewSrvGameType] = useState<'Arma 3' | 'Arma 2' | 'Arma Reforger'>('Arma 3');
  const [savingSrv, setSavingSrv] = useState(false);

  // Pull-to-refresh state
  const mainScrollRef = useRef<HTMLElement | null>(null);
  const pullStartYRef = useRef<number | null>(null);
  const [pullDistance, setPullDistance] = useState(0);

  // Swipe-to-act on player cards
  const swipeStartRef = useRef<{ key: string; x: number; y: number } | null>(null);
  const [swipedPlayerKey, setSwipedPlayerKey] = useState<{ key: string; dir: 'left' | 'right' } | null>(null);

  // Device PIN / Biometric Lock state
  const [pinEnabled, setPinEnabled] = useState<boolean>(() => isDevicePinEnabled());
  const [isPinLocked, setIsPinLocked] = useState<boolean>(() => isDevicePinEnabled());
  const [pinEntry, setPinEntry] = useState('');
  const [pinError, setPinError] = useState('');
  const [newPinDraft, setNewPinDraft] = useState('');

  // Native Android Background Service / Permissions live status
  const [androidStatus, setAndroidStatus] = useState<AndroidNativeStatus>(() =>
    getAndroidNativeStatus()
  );

  useEffect(() => {
    if (subScreen !== 'settings') return;
    setAndroidStatus(getAndroidNativeStatus());
    const t = window.setInterval(() => {
      setAndroidStatus(getAndroidNativeStatus());
    }, 2500);
    return () => window.clearInterval(t);
  }, [subScreen, mobileAlertSettings]);

  const patchMobileAlerts = useCallback(
    (patch: Partial<MobileAlertSettings>) => {
      if (onUpdateMobileAlerts) {
        onUpdateMobileAlerts(patch);
      }
    },
    [onUpdateMobileAlerts]
  );

  const handlePinDigit = async (digit: string) => {
    const next = (pinEntry + digit).slice(0, 4);
    setPinEntry(next);
    setPinError('');
    if (next.length === 4) {
      const ok = await verifyDevicePin(next);
      if (ok) {
        setIsPinLocked(false);
        setPinEntry('');
        setPinError('');
      } else {
        setPinError('Неверный PIN-код');
        setPinEntry('');
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          navigator.vibrate([120, 50, 120]);
        }
      }
    }
  };

  const handlePullTouchStart = (e: React.TouchEvent<HTMLElement>) => {
    const el = mainScrollRef.current;
    if (el && el.scrollTop <= 0 && e.touches.length === 1) {
      pullStartYRef.current = e.touches[0].clientY;
    } else {
      pullStartYRef.current = null;
    }
  };

  const handlePullTouchMove = (e: React.TouchEvent<HTMLElement>) => {
    if (pullStartYRef.current === null || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - pullStartYRef.current;
    if (dy > 0) {
      setPullDistance(Math.min(84, Math.round(dy * 0.55)));
    } else {
      setPullDistance(0);
    }
  };

  const handlePullTouchEnd = () => {
    if (pullDistance >= 54) {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(25);
      }
      onRefreshAll();
      if (tab === 'chat' && subScreen === null) void loadChatsFromDb(false);
      if (tab === 'bans_dossiers' && subScreen === null) {
        if (banSubTab === 'bans') void loadBansFromDb(false);
        else void loadDossiersFromDb(false);
      }
      onShowToast('Данные обновлены');
    }
    pullStartYRef.current = null;
    setPullDistance(0);
  };

  const uiAnim = useMemo(
    () => normalizeUiAnimations(uiTheme?.animations),
    [uiTheme?.animations]
  );

  const updateMobileUiAnim = useCallback(
    (patch: Partial<UiAnimationsConfig>) => {
      const merged = normalizeUiAnimations({ ...uiAnim, ...patch });
      onSelectTheme({ ...uiTheme, animations: merged });
    },
    [uiAnim, uiTheme, onSelectTheme]
  );

  const totalOnline = useMemo(
    () => servers.reduce((acc, s) => acc + (s.enabled === false ? 0 : getServerOnlineCount(s)), 0),
    [servers, getServerOnlineCount]
  );

  // Compute date bounds for chat DB queries
  const getDateRange = useCallback(
    (preset: typeof chatDatePreset) => {
      const today = getMoscowDateKey(new Date());
      if (preset === 'today') return { startDate: today, endDate: today };
      if (preset === 'yesterday') {
        const y = shiftMoscowDateKey(-1);
        return { startDate: y, endDate: y };
      }
      if (preset === '3days') return { startDate: shiftMoscowDateKey(-2), endDate: today };
      if (preset === '7days') return { startDate: shiftMoscowDateKey(-6), endDate: today };
      if (preset === 'custom') {
        return { startDate: chatCustomStartDate.trim(), endDate: chatCustomEndDate.trim() };
      }
      return { startDate: '', endDate: '' };
    },
    [chatCustomStartDate, chatCustomEndDate]
  );

  const buildMobileChatQueryTarget = useCallback(() => {
    if (chatServerMode === 'all') {
      return { serverId: 'all', serverName: '', serverIds: undefined as string[] | undefined, serverNames: undefined as string[] | undefined };
    }
    if (chatServerMode === 'custom' && selectedChatServerIds.length > 0) {
      const matched = servers.filter((s) => selectedChatServerIds.includes(s.id));
      if (matched.length === 1) {
        return { serverId: matched[0].id, serverName: matched[0].name, serverIds: undefined, serverNames: undefined };
      }
      return {
        serverId: 'all',
        serverName: '',
        serverIds: matched.map((s) => s.id),
        serverNames: matched.map((s) => s.name),
      };
    }
    const activeId = currentServer?.id || 'all';
    const activeSrv = servers.find((s) => s.id === activeId);
    return { serverId: activeId, serverName: activeSrv?.name || '', serverIds: undefined, serverNames: undefined };
  }, [chatServerMode, selectedChatServerIds, currentServer?.id, servers]);

  // Load real chat archive from MariaDB with request sequence guard to prevent stale filter races
  const mobileChatReqSeqRef = useRef(0);
  const [dbChatCursorId, setDbChatCursorId] = useState<string>('');

  const loadChatsFromDb = useCallback(
    async (append: boolean) => {
      const seq = append ? mobileChatReqSeqRef.current : ++mobileChatReqSeqRef.current;
      setDbChatLoading(true);
      try {
        const srvTarget = buildMobileChatQueryTarget();
        const { startDate, endDate } = getDateRange(chatDatePreset);
        const res = await fetchChatWindowChunkFromMariaDB({
          cursor: append ? dbChatCursor : 0,
          cursorId: append ? dbChatCursorId : '',
          pageSize: 80,
          direction: 'older',
          serverId: srvTarget.serverId,
          serverName: srvTarget.serverName,
          serverIds: srvTarget.serverIds,
          serverNames: srvTarget.serverNames,
          channel: 'all',
          excludeChannels: disabledChatChannels.length > 0 ? disabledChatChannels : undefined,
          search: chatSearchQuery.trim(),
          startDate,
          endDate,
          excludeAdminHub: true,
        });
        if (seq !== mobileChatReqSeqRef.current) return;
        const items = Array.isArray(res?.items) ? res.items : [];
        if (append) {
          setDbChats((prev) => {
            const seen = new Set(prev.map((m) => m.id));
            return [...prev, ...items.filter((m) => !seen.has(m.id))];
          });
        } else {
          setDbChats(items);
        }
        setDbChatHasMore(Boolean(res?.hasMoreOlder));
        setDbChatTotal(Number(res?.totalCount >= 0 ? res.totalCount : items.length));
        const oldestItem = items.length > 0 ? items[items.length - 1] : null;
        const oldestTs = oldestItem ? Number(oldestItem.timestamp || 0) : 0;
        if (oldestTs > 0) {
          setDbChatCursor(oldestTs);
          setDbChatCursorId(oldestItem?.id || '');
        }
      } finally {
        if (seq === mobileChatReqSeqRef.current) {
          setDbChatLoading(false);
        }
      }
    },
    [
      buildMobileChatQueryTarget,
      chatDatePreset,
      disabledChatChannels,
      chatSearchQuery,
      dbChatCursor,
      dbChatCursorId,
      getDateRange,
    ]
  );

  // Trigger DB chat load whenever Chat tab or filters change
  useEffect(() => {
    if (tab !== 'chat' || subScreen !== null) return;
    const t = setTimeout(() => {
      void loadChatsFromDb(false);
    }, 120);
    return () => clearTimeout(t);
  }, [
    tab,
    subScreen,
    chatServerMode,
    selectedChatServerIds,
    disabledChatChannels,
    chatDatePreset,
    chatCustomStartDate,
    chatCustomEndDate,
    chatSearchQuery,
    currentServer?.id,
  ]);

  // Silent 8-second auto-sync for newest chat messages on Android/mobile while viewing Chat tab
  useEffect(() => {
    if (tab !== 'chat' || subScreen !== null) return;
    if (chatDatePreset !== 'all' && chatDatePreset !== 'today') return;
    const timer = setInterval(async () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const seq = mobileChatReqSeqRef.current;
      try {
        const srvTarget = buildMobileChatQueryTarget();
        const { startDate, endDate } = getDateRange(chatDatePreset);
        const res = await fetchChatWindowChunkFromMariaDB({
          cursor: 0,
          pageSize: 40,
          direction: 'older',
          serverId: srvTarget.serverId,
          serverName: srvTarget.serverName,
          serverIds: srvTarget.serverIds,
          serverNames: srvTarget.serverNames,
          channel: 'all',
          excludeChannels: disabledChatChannels.length > 0 ? disabledChatChannels : undefined,
          search: chatSearchQuery.trim(),
          startDate,
          endDate,
          excludeAdminHub: true,
          includeBounds: false,
        });
        if (seq !== mobileChatReqSeqRef.current) return;
        const freshItems = Array.isArray(res?.items) ? res.items : [];
        if (freshItems.length > 0) {
          setDbChats((prev) => {
            const byId = new Map<string, ChatMessage>();
            for (const m of freshItems) byId.set(m.id, m);
            for (const m of prev) {
              if (!byId.has(m.id)) byId.set(m.id, m);
            }
            return Array.from(byId.values())
              .sort(
                (a, b) =>
                  Number(b.timestamp || (b as any).timestampMs || 0) -
                  Number(a.timestamp || (a as any).timestampMs || 0)
              )
              .slice(0, 400);
          });
        }
      } catch {
        // silent background refresh
      }
    }, 8000);
    return () => clearInterval(timer);
  }, [
    tab,
    subScreen,
    buildMobileChatQueryTarget,
    disabledChatChannels,
    chatDatePreset,
    chatSearchQuery,
    getDateRange,
  ]);

  // Load real bans from MariaDB
  const loadBansFromDb = useCallback(
    async (append: boolean) => {
      setDbBansLoading(true);
      try {
        const offset = append ? dbBans.length : 0;
        const res = await fetchBansByCursorFromMariaDB({
          limit: 60,
          offset,
          search: banSearch.trim(),
          statusFilter: banActiveOnly ? 'active' : 'all',
        });
        const items = Array.isArray(res?.items) ? res.items : [];
        if (append) {
          setDbBans((prev) => {
            const seen = new Set(prev.map((b) => b.id));
            return [...prev, ...items.filter((b) => !seen.has(b.id))];
          });
        } else {
          setDbBans(items);
        }
        setDbBansHasMore(Boolean(res?.hasMore));
      } finally {
        setDbBansLoading(false);
      }
    },
    [banSearch, banActiveOnly, dbBans.length]
  );

  // Load real dossiers from MariaDB
  const loadDossiersFromDb = useCallback(
    async (append: boolean) => {
      setDbDossiersLoading(true);
      try {
        const offset = append ? dbDossiers.length : 0;
        const res = await searchPlayerDossiersInMySQL({
          query: banSearch.trim(),
          timeRange: 'all',
          sortBy: 'lastSeen',
          limit: 60,
          offset,
        });
        const items = Array.isArray(res?.dossiers) ? res.dossiers : [];
        if (append) {
          setDbDossiers((prev) => {
            const seen = new Set(prev.map((d) => d.playerGuid || d.id));
            return [...prev, ...items.filter((d) => !seen.has(d.playerGuid || d.id))];
          });
        } else {
          setDbDossiers(items);
        }
        setDbDossiersTotal(Number(res?.totalMatching || items.length));
      } finally {
        setDbDossiersLoading(false);
      }
    },
    [banSearch, dbDossiers.length]
  );

  useEffect(() => {
    if (tab !== 'bans_dossiers' || subScreen !== null) return;
    const t = setTimeout(() => {
      if (banSubTab === 'bans') {
        void loadBansFromDb(false);
      } else {
        void loadDossiersFromDb(false);
      }
    }, 200);
    return () => clearTimeout(t);
  }, [tab, subScreen, banSubTab, banSearch, banActiveOnly]);

  // Load real comments from MariaDB
  const loadCommentsFromDb = useCallback(
    async (append: boolean) => {
      setDbCommentsLoading(true);
      try {
        const offset = append ? dbComments.length : 0;
        const res = await fetchCommentsByCursorFromMariaDB({
          limit: 60,
          offset,
          search: commentSearch.trim(),
        });
        const items = Array.isArray(res?.items) ? res.items : [];
        if (append) {
          setDbComments((prev) => {
            const seen = new Set(prev.map((c) => c.id));
            return [...prev, ...items.filter((c) => !seen.has(c.id))];
          });
        } else {
          setDbComments(items);
        }
        setDbCommentsHasMore(Boolean(res?.hasMore));
      } finally {
        setDbCommentsLoading(false);
      }
    },
    [commentSearch, dbComments.length]
  );

  useEffect(() => {
    if (subScreen !== 'comments') return;
    const t = setTimeout(() => {
      void loadCommentsFromDb(false);
    }, 180);
    return () => clearTimeout(t);
  }, [subScreen, commentSearch]);

  // Load Admin Team Chat from MariaDB
  const loadAdminChatFromDb = useCallback(async () => {
    setAdminChatLoading(true);
    try {
      const res = await fetchChatWindowChunkFromMariaDB({
        cursor: 0,
        pageSize: 80,
        direction: 'older',
        serverId: 'all',
        channel: 'admin_team',
        excludeAdminHub: false,
      });
      setAdminChatItems(Array.isArray(res?.items) ? res.items : []);
    } finally {
      setAdminChatLoading(false);
    }
  }, []);

  useEffect(() => {
    if (subScreen === 'admin_chat') {
      void loadAdminChatFromDb();
    }
  }, [subScreen, loadAdminChatFromDb]);

  // Auto-fetch mission list via RCON when opening «Карты, сценарии и RCON»
  useEffect(() => {
    if (subScreen !== 'missions_control' || !currentServer || !onFetchServerMissions) return;
    if ((serverMissionsMap[currentServer.id] || []).length > 0) return;
    let cancelled = false;
    setLoadingMissions(true);
    void onFetchServerMissions(currentServer).finally(() => {
      if (!cancelled) setLoadingMissions(false);
    });
    return () => {
      cancelled = true;
    };
  }, [subScreen, currentServer?.id]);

  // Merge DB admin chat messages with live incoming SSE/WS admin_team messages
  const mergedAdminChatItems = useMemo(() => {
    const map = new Map<string, ChatMessage>();
    for (const m of adminChatItems) {
      if (m && m.id) map.set(m.id, m);
    }
    for (const m of chatLogs) {
      if (m && m.id && m.channel === 'admin_team' && !map.has(m.id)) {
        map.set(m.id, m);
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0)
    );
  }, [adminChatItems, chatLogs]);

  // Load BattlEye Moderation config from Server
  const loadModerationConfig = useCallback(async () => {
    setModLoading(true);
    try {
      const headers = getActiveAdminAuthHeaders();
      const resp = await fetch(buildClientServerApiUrl('/api/moderation/config'), { headers });
      if (resp.ok) {
        const data = await resp.json();
        const fullCfg = data?.config || {};
        const profiles = data?.profiles || fullCfg.profiles || {};
        setModConfig({ ...fullCfg, profiles });
        setModAuditLogs(Array.isArray(data?.auditLogs) ? data.auditLogs : []);
      }
    } catch {
      // ignore
    } finally {
      setModLoading(false);
    }
  }, []);

  useEffect(() => {
    if (subScreen === 'moderation') {
      if (!modServerId && currentServer?.id) setModServerId(currentServer.id);
      void loadModerationConfig();
    }
  }, [subScreen, currentServer?.id, modServerId, loadModerationConfig]);

  // Real-time moderation sync on Mobile when any admin updates settings on PC or another phone
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onModRealtime = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      if (detail?.type === 'moderation:config_updated' && detail?.data) {
        const fullCfg = detail.data.config || {};
        const profiles = detail.data.profiles || fullCfg.profiles || {};
        setModConfig({ ...fullCfg, profiles });
      }
    };
    window.addEventListener('arma:moderation_realtime', onModRealtime);
    return () => window.removeEventListener('arma:moderation_realtime', onModRealtime);
  }, []);

  const toggleModerationRule = async (
    srvId: string,
    section: string | null,
    nextVal: boolean
  ) => {
    if (!modConfig || modSaving) return;
    const profiles = { ...(modConfig.profiles || {}) };
    const globalBase = modConfig.global || {};
    const prevProf = { ...globalBase, ...(profiles[srvId] || {}) };
    if (section === null) {
      prevProf.enabled = nextVal;
    } else {
      prevProf[section] = { ...(prevProf[section] || {}), enabled: nextVal };
    }
    profiles[srvId] = prevProf;
    const nextConfig = { ...modConfig, profiles };
    setModConfig(nextConfig);
    setModSaving(true);
    try {
      const headers = { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() };
      const resp = await fetch(buildClientServerApiUrl('/api/moderation/config'), {
        method: 'PUT',
        headers,
        body: JSON.stringify({ profiles: { [srvId]: prevProf } }),
      });
      const data = await resp.json().catch(() => null);
      if (resp.ok && data?.success) {
        if (data.config || data.profiles) {
          setModConfig({ ...(data.config || {}), profiles: data.profiles || profiles });
        }
        onShowToast('Настройки BattlEye модерации сохранены и синхронизированы');
      } else {
        onShowToast('Ошибка сохранения настроек модерации');
      }
    } finally {
      setModSaving(false);
    }
  };

  // Merge DB archive chats + fresh RAM chats (respecting multi-select servers & channels)
  const mergedChats = useMemo(() => {
    const disabledSet = new Set(disabledChatChannels.map((c) => c.toLowerCase()));
    const matchesServer = (srvId?: string) => {
      if (chatServerMode === 'all') return true;
      if (chatServerMode === 'custom' && selectedChatServerIds.length > 0) {
        return Boolean(srvId && selectedChatServerIds.includes(srvId));
      }
      return !currentServer?.id || srvId === currentServer.id;
    };
    const normalizeTs = (m: any) =>
      Number(m.timestamp || m.timestampMs) || (m.createdAt ? new Date(m.createdAt).getTime() : 0);
    const map = new Map<string, ChatMessage>();
    for (const m of dbChats) {
      if (disabledSet.size > 0 && disabledSet.has(classifyMobileMessageChannelKey(m))) continue;
      map.set(m.id, { ...m, timestamp: normalizeTs(m) });
    }
    // Also merge brand-new incoming RAM messages when no search/old-date filter is active
    if (!chatSearchQuery.trim() && (chatDatePreset === 'all' || chatDatePreset === 'today')) {
      for (const m of chatLogs) {
        if (m.channel === 'admin_team' || m.channel === 'admin_dm') continue;
        if (!matchesServer(m.serverId)) continue;
        if (disabledSet.size > 0 && disabledSet.has(classifyMobileMessageChannelKey(m))) continue;
        if (!map.has(m.id)) {
          map.set(m.id, { ...m, timestamp: normalizeTs(m) });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      chatSortOrder === 'oldest' ? normalizeTs(a) - normalizeTs(b) : normalizeTs(b) - normalizeTs(a)
    );
  }, [
    dbChats,
    chatLogs,
    chatServerMode,
    selectedChatServerIds,
    currentServer?.id,
    chatSearchQuery,
    chatDatePreset,
    disabledChatChannels,
    chatSortOrder,
  ]);

  const effectiveBans = dbBans.length > 0 || banSearch.trim() ? dbBans : bans.filter((b) => !banActiveOnly || b.active !== false);
  const effectiveDossiers = dbDossiers.length > 0 || banSearch.trim() ? dbDossiers : dossiers;
  const effectiveComments = dbComments.length > 0 || commentSearch.trim() ? dbComments : comments;

  const filteredPlayers = useMemo(() => {
    const q = playerQuery.trim().toLowerCase();
    if (!q) return activePlayers;
    return activePlayers.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.guid || '').toLowerCase().includes(q) ||
        (p.ipAddress || '').toLowerCase().includes(q)
    );
  }, [activePlayers, playerQuery]);

  const copyText = (key: string, val: string) => {
    try {
      navigator.clipboard?.writeText(val);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1400);
    } catch {
      // ignore
    }
  };

  const handleChatSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentServer || !chatInput.trim() || isSendingChat) return;
    setIsSendingChat(true);
    try {
      await onSendChatOrRcon(currentServer, chatInput.trim(), chatMode === 'rcon');
      setChatInput('');
      setTimeout(() => {
        void loadChatsFromDb(false);
      }, 600);
    } finally {
      setIsSendingChat(false);
    }
  };

  const handleSendAdminTeamMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = adminChatText.trim();
    if (!text) return;
    setAdminChatText('');
    await logChatMessage({
      serverId: 'admin-hub',
      serverName: 'Чат администраторов',
      channel: 'admin_team',
      senderName: currentUser.nickname,
      senderGuid: currentUser.id,
      message: text,
      timestamp: Date.now(),
      createdAt: new Date().toISOString(),
    });
    await loadAdminChatFromDb();
  };

  const fontClass =
    logFontFamily === 'sans'
      ? 'font-sans'
      : logFontFamily === 'consolas'
      ? 'font-mono tracking-tight'
      : 'font-mono';

  const activeModSrvId = modServerId || currentServer?.id || servers[0]?.id || '';
  const activeModProfile = (modConfig?.profiles && modConfig.profiles[activeModSrvId]) || {};

  return (
    <div className="fixed inset-0 z-[45] flex flex-col bg-[#020617] text-slate-100 select-none overflow-hidden">
      {/* Sticky Top Header (Safe-Area Aware) */}
      <header className="pt-safe shrink-0 bg-slate-900/95 border-b border-slate-800 px-3 py-2.5 flex items-center justify-between gap-2 backdrop-blur-md">
        {subScreen ? (
          <button
            type="button"
            onClick={() => setSubScreen(null)}
            className="flex items-center gap-2 text-sm font-bold text-amber-400 active:opacity-80"
          >
            <ArrowLeft className="w-5 h-5" />
            <span>
              {subScreen === 'missions_control' && 'Карты, сценарии и RCON'}
              {subScreen === 'team_ops' && 'Жалобы, смена и ивенты'}
              {subScreen === 'moderation' && 'BattlEye модерация'}
              {subScreen === 'schedule' && 'Автосообщения и задачи'}
              {subScreen === 'forbidden_nicks' && 'Запрещённые никнеймы'}
              {subScreen === 'servers_admin' && 'Управление серверами'}
              {subScreen === 'comments' && 'Заметки игроков'}
              {subScreen === 'stats' && 'Статистика серверов'}
              {subScreen === 'admin_chat' && 'Чат админов'}
              {subScreen === 'settings' && 'Внешний вид и звуки'}
              {subScreen === 'master' && 'Мастер-Админ'}
            </span>
          </button>
        ) : (
          <div className="min-w-0 flex items-center gap-2">
            <div className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
            <div className="min-w-0">
              <div className="text-xs font-extrabold tracking-wide uppercase text-white truncate">
                ARMA <span className="text-amber-400">COMMANDER</span>
              </div>
              <div className="text-[11px] text-slate-400 truncate">
                {currentServer
                  ? `${currentServer.name} (${getServerOnlineCount(currentServer)}/${currentServer.maxPlayers})`
                  : `Онлайн всего: ${totalOnline}`}
              </div>
            </div>
          </div>
        )}

        <div className="flex items-center gap-1.5 shrink-0">
          {isNewerUpdateAvailable && (
            <button
              type="button"
              onClick={onOpenUpdateModal}
              className="px-2.5 py-1.5 rounded-xl bg-amber-500 text-slate-950 text-[11px] font-extrabold flex items-center gap-1 animate-pulse"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Обновить</span>
            </button>
          )}
          {onOpenCommandPalette && (
            <button
              type="button"
              onClick={onOpenCommandPalette}
              className="p-2 rounded-xl bg-slate-800 active:bg-slate-700 border border-slate-700 text-sky-300"
              title="Быстрый поиск по серверам, игрокам и БД"
            >
              <Search className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={onRefreshAll}
            disabled={isRefreshing}
            className="p-2 rounded-xl bg-slate-800 active:bg-slate-700 border border-slate-700 text-amber-400"
            title="Обновить"
          >
            <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      {/* Main Mobile Content Area (with Pull-to-Refresh) */}
      <main
        ref={mainScrollRef}
        onTouchStart={handlePullTouchStart}
        onTouchMove={handlePullTouchMove}
        onTouchEnd={handlePullTouchEnd}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 space-y-3"
      >
        {pullDistance > 8 && (
          <div
            className="flex items-center justify-center gap-1.5 text-[11px] font-bold text-amber-300 transition-all"
            style={{ height: Math.min(40, pullDistance * 0.6) }}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${pullDistance >= 54 ? 'animate-spin' : ''}`} />
            <span>{pullDistance >= 54 ? 'Отпустите для обновления' : 'Потяните вниз для обновления...'}</span>
          </div>
        )}
        {/* ================= NATIVE MOBILE SUB-SCREENS ================= */}
        {subScreen === 'missions_control' && (
          <div className="arma-tab-stage space-y-3 pb-4">
            {/* Server Selector */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {servers.map((srv) => {
                const active = currentServer?.id === srv.id;
                return (
                  <button
                    key={srv.id}
                    type="button"
                    onClick={() => onSelectServer(srv.id)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 ${
                      active
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-slate-900 text-slate-300 border-slate-800'
                    }`}
                  >
                    {srv.name}
                  </button>
                );
              })}
            </div>

            {currentServer && (
              <>
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-white truncate">{currentServer.name}</div>
                      <div className="text-[11px] text-slate-400 truncate">
                        Карта: <strong className="text-amber-300">{currentServer.currentMap || '—'}</strong> •{' '}
                        Сценарий: <strong className="text-sky-300">{currentServer.mission || '—'}</strong>
                      </div>
                    </div>
                  </div>

                  {/* Quick RCON Server Controls */}
                  <div className="pt-1 space-y-1.5">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      Быстрые RCON-команды сервера
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      <button
                        type="button"
                        onClick={() => void onSendChatOrRcon(currentServer, '#lock', true)}
                        className="py-2 px-2 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[11px] font-bold flex items-center justify-center gap-1"
                      >
                        <Lock className="w-3.5 h-3.5" /> #lock
                      </button>
                      <button
                        type="button"
                        onClick={() => void onSendChatOrRcon(currentServer, '#unlock', true)}
                        className="py-2 px-2 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] font-bold flex items-center justify-center gap-1"
                      >
                        <Unlock className="w-3.5 h-3.5" /> #unlock
                      </button>
                      <button
                        type="button"
                        onClick={() => void onSendChatOrRcon(currentServer, '#missions', true)}
                        className="py-2 px-2 rounded-xl bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[11px] font-bold"
                      >
                        #missions
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (window.confirm(`Перезапустить миссию (#restart) на «${currentServer.name}»?`)) {
                            void onSendChatOrRcon(currentServer, '#restart', true);
                          }
                        }}
                        className="py-2 px-2 rounded-xl bg-orange-500/15 border border-orange-500/40 text-orange-300 text-[11px] font-bold"
                      >
                        #restart
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (window.confirm(`Вернуть всех в лобби (#reassign) на «${currentServer.name}»?`)) {
                            void onSendChatOrRcon(currentServer, '#reassign', true);
                          }
                        }}
                        className="py-2 px-2 rounded-xl bg-indigo-500/15 border border-indigo-500/40 text-indigo-300 text-[11px] font-bold"
                      >
                        #reassign
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (window.confirm(`Остановить/перезагрузить процесс (#shutdown) на «${currentServer.name}»?`)) {
                            void onSendChatOrRcon(currentServer, '#shutdown', true);
                          }
                        }}
                        className="py-2 px-2 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-[11px] font-bold"
                      >
                        #shutdown
                      </button>
                    </div>
                  </div>

                  {/* Quick Restart Warning Broadcasts */}
                  <div className="pt-1 space-y-1.5">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                      Быстрые объявления в чат
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {[
                        { label: '📢 Рестарт 15м', text: 'Внимание! Плановый рестарт сервера через 15 минут!' },
                        { label: '📢 Рестарт 5м', text: 'Внимание! Плановый рестарт сервера через 5 минут!' },
                        { label: '📢 Рестарт 1м', text: 'Внимание! Рестарт сервера через 1 минуту!' },
                        { label: '⚖️ Правила', text: 'Напоминаем: тимкилл на базе, оскорбления и саботаж запрещены!' },
                      ].map((p) => (
                        <button
                          key={p.label}
                          type="button"
                          onClick={() => void onSendChatOrRcon(currentServer, p.text, false)}
                          className="py-2 px-2.5 rounded-xl bg-slate-950 active:bg-amber-500/20 border border-slate-800 text-[11px] font-bold text-slate-200 text-left"
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Mission / Scenario Switcher */}
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-white">
                      <MapIcon className="w-4 h-4 text-amber-400" />
                      <span>Смена сценария / карты (#mission)</span>
                    </div>
                    <button
                      type="button"
                      disabled={loadingMissions || !onFetchServerMissions}
                      onClick={async () => {
                        if (!onFetchServerMissions) return;
                        setLoadingMissions(true);
                        try {
                          const list = await onFetchServerMissions(currentServer);
                          onShowToast(
                            list.length > 0
                              ? `Загружено сценариев с сервера: ${list.length}`
                              : 'Сервер не вернул список миссий (проверьте RCON)'
                          );
                        } finally {
                          setLoadingMissions(false);
                        }
                      }}
                      className="px-2.5 py-1.5 rounded-xl bg-amber-500 text-slate-950 text-[11px] font-extrabold flex items-center gap-1 disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3 h-3 ${loadingMissions ? 'animate-spin' : ''}`} />
                      <span>Загрузить список</span>
                    </button>
                  </div>

                  {/* Manual #mission input */}
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={customMissionName}
                      onChange={(e) => setCustomMissionName(e.target.value)}
                      placeholder="Имя сценария вручную (без .pbo)..."
                      className="flex-1 px-2.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500"
                    />
                    <button
                      type="button"
                      disabled={!customMissionName.trim()}
                      onClick={() => {
                        const mName = customMissionName.trim();
                        if (!mName) return;
                        if (window.confirm(`Запустить сценарий «${mName}» на сервере «${currentServer.name}»?`)) {
                          void onSendChatOrRcon(currentServer, `#mission ${mName}`, true);
                          setCustomMissionName('');
                        }
                      }}
                      className="px-3 py-2 rounded-xl bg-emerald-600 text-white text-xs font-extrabold disabled:opacity-40 shrink-0"
                    >
                      Запуск
                    </button>
                  </div>

                  {/* Loaded Server Missions List */}
                  {(() => {
                    const missions = serverMissionsMap[currentServer.id] || [];
                    const filtered = missionSearch.trim()
                      ? missions.filter((m) => m.toLowerCase().includes(missionSearch.trim().toLowerCase()))
                      : missions;
                    return (
                      <div className="space-y-2">
                        {missions.length > 0 && (
                          <div className="relative">
                            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                            <input
                              type="text"
                              value={missionSearch}
                              onChange={(e) => setMissionSearch(e.target.value)}
                              placeholder={`Поиск среди ${missions.length} сценариев...`}
                              className="w-full pl-8 pr-2.5 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                            />
                          </div>
                        )}
                        {filtered.length === 0 ? (
                          <div className="text-[11px] text-slate-400 text-center py-4 bg-slate-950/60 rounded-xl border border-slate-800/70">
                            Нажмите «Загрузить список», чтобы получить все сценарии (.pbo) с сервера по RCON.
                          </div>
                        ) : (
                          <div className="max-h-72 overflow-y-auto space-y-1.5">
                            {filtered.map((mName) => (
                              <div
                                key={mName}
                                className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800"
                              >
                                <span className="text-xs font-mono text-slate-100 truncate">{mName}</span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (
                                      window.confirm(
                                        `Сменить карту/сценарий на «${mName}» на сервере «${currentServer.name}»?`
                                      )
                                    ) {
                                      void onSendChatOrRcon(currentServer, `#mission ${mName}`, true);
                                    }
                                  }}
                                  className="px-2.5 py-1 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[11px] font-bold shrink-0"
                                >
                                  Выбрать
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {/* Global Broadcast to ALL Servers */}
                <div className="rounded-2xl bg-slate-900 border border-amber-500/30 p-3.5 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-amber-300">
                    <Megaphone className="w-4 h-4" />
                    <span>Объявление на ВСЕ активные серверы сразу</span>
                  </div>
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={globalBroadcastText}
                      onChange={(e) => setGlobalBroadcastText(e.target.value)}
                      placeholder="Текст глобального объявления..."
                      className="flex-1 px-2.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                    />
                    <button
                      type="button"
                      disabled={sendingGlobalBroadcast || !globalBroadcastText.trim()}
                      onClick={async () => {
                        const txt = globalBroadcastText.trim();
                        if (!txt) return;
                        setSendingGlobalBroadcast(true);
                        try {
                          const eligible = servers.filter(
                            (s) =>
                              s.enabled !== false &&
                              !String(s.gameType || '').toLowerCase().includes('reforger')
                          );
                          await Promise.allSettled(
                            eligible.map((s) => onSendChatOrRcon(s, txt, false))
                          );
                          setGlobalBroadcastText('');
                          onShowToast(`Объявление отправлено на ${eligible.length} серв.`);
                        } finally {
                          setSendingGlobalBroadcast(false);
                        }
                      }}
                      className="px-3 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-extrabold disabled:opacity-40 shrink-0"
                    >
                      Всем
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {subScreen === 'team_ops' && (
          <div className="arma-tab-stage pb-4">
            <TeamOpsWorkspace
              servers={servers}
              telemetryHistory={telemetryHistory}
              isMasterAdmin={isMasterAdmin}
              onShowToast={onShowToast}
              compact={true}
            />
          </div>
        )}

        {subScreen === 'moderation' && (
          <div className="space-y-3 pb-4">
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {servers.map((srv) => (
                <button
                  key={srv.id}
                  type="button"
                  onClick={() => setModServerId(srv.id)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 ${
                    activeModSrvId === srv.id
                      ? 'bg-amber-500 text-slate-950 border-amber-400'
                      : 'bg-slate-900 text-slate-300 border-slate-800'
                  }`}
                >
                  {srv.name}
                </button>
              ))}
            </div>

            {modLoading ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                Загрузка правил BattlEye модерации...
              </div>
            ) : (
              <>
                {[
                  { key: null, title: 'BattlEye модерация сервера', desc: 'Главный переключатель для выбранного сервера' },
                  { key: 'nickValidation', title: 'Фильтр никнеймов', desc: 'Проверка длины, символов и запрещённых слов в нике' },
                  { key: 'badWords', title: 'Мат-фильтр и предупреждения', desc: 'Предупреждения в чате с авто-киком или баном' },
                  { key: 'floodControl', title: 'Анти-флуд в чате', desc: 'Защита от спама сообщениями в игровом чате' },
                  { key: 'whitelist', title: 'Белый список (Whitelist)', desc: 'Доступ на сервер только разрешённым GUID' },
                  { key: 'reservedSlots', title: 'Резерв VIP-слотов', desc: 'Освобождение слота для VIP и администраторов' },
                  { key: 'lobbyIdle', title: 'Кик за простой в лобби', desc: 'Предупреждение и кик AFK-игроков в лобби' },
                  { key: 'chatCommands', title: 'Команды в чате (!players, !time)', desc: 'Автоматические ответы на команды игроков' },
                ].map((item) => {
                  const enabled =
                    item.key === null
                      ? Boolean(activeModProfile.enabled)
                      : Boolean(activeModProfile[item.key]?.enabled);
                  return (
                    <div
                      key={item.key || 'master'}
                      className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-white">{item.title}</div>
                        <div className="text-[11px] text-slate-400 mt-0.5">{item.desc}</div>
                      </div>
                      <button
                        type="button"
                        disabled={modSaving}
                        onClick={() => void toggleModerationRule(activeModSrvId, item.key, !enabled)}
                        className={`px-3 py-1.5 rounded-xl text-xs font-extrabold shrink-0 border transition-colors ${
                          enabled
                            ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/50'
                            : 'bg-slate-950 text-slate-400 border-slate-700'
                        }`}
                      >
                        {enabled ? 'ВКЛ' : 'ВЫКЛ'}
                      </button>
                    </div>
                  );
                })}

                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3 space-y-2">
                  <div className="text-xs font-bold text-amber-400">
                    Последние срабатывания ({modAuditLogs.length})
                  </div>
                  {modAuditLogs.length === 0 ? (
                    <div className="text-xs text-slate-500">Срабатываний пока нет.</div>
                  ) : (
                    modAuditLogs.slice(0, 20).map((entry: any, idx: number) => (
                      <div key={entry.id || idx} className="text-[11px] border-t border-slate-800 pt-1.5">
                        <span className="text-amber-300 font-bold">{entry.rule}</span> •{' '}
                        <span className="text-white">{entry.playerName || '—'}</span>:{' '}
                        <span className="text-slate-400">{entry.details || entry.action}</span>
                      </div>
                    ))
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {subScreen === 'schedule' && (
          <div className="arma-tab-stage space-y-3 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs text-slate-400">
                Задач: <strong className="text-white">{scheduledTasks.length}</strong>
              </div>
              <button
                type="button"
                onClick={() => setShowAddTaskForm((v) => !v)}
                className="px-3 py-1.5 rounded-xl bg-amber-500 text-slate-950 text-xs font-extrabold flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{showAddTaskForm ? 'Скрыть форму' : 'Новая задача'}</span>
              </button>
            </div>

            {showAddTaskForm && (
              <div className="rounded-2xl bg-slate-900 border border-amber-500/40 p-3.5 space-y-2.5">
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => setNewTaskType('message')}
                    className={`py-2 rounded-xl text-xs font-bold border ${
                      newTaskType === 'message'
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-slate-950 text-slate-300 border-slate-800'
                    }`}
                  >
                    Авто-сообщение
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewTaskType('command')}
                    className={`py-2 rounded-xl text-xs font-bold border ${
                      newTaskType === 'command'
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-slate-950 text-slate-300 border-slate-800'
                    }`}
                  >
                    RCON-команда
                  </button>
                </div>

                {/* Target Servers Multi-Select */}
                <div className="space-y-1">
                  <div className="text-[11px] text-slate-400 font-semibold">Целевые серверы</div>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setNewTaskAllServers(true);
                        setNewTaskServerIds([]);
                      }}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
                        newTaskAllServers
                          ? 'bg-amber-500 text-slate-950 border-amber-400'
                          : 'bg-slate-950 text-slate-400 border-slate-800'
                      }`}
                    >
                      Все серверы
                    </button>
                    {servers.map((s) => {
                      const picked = !newTaskAllServers && newTaskServerIds.includes(s.id);
                      return (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => {
                            setNewTaskAllServers(false);
                            setNewTaskServerIds((prev) =>
                              prev.includes(s.id) ? prev.filter((id) => id !== s.id) : [...prev, s.id]
                            );
                          }}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
                            picked
                              ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400'
                              : 'bg-slate-950 text-slate-300 border-slate-800'
                          }`}
                        >
                          {s.name} {picked ? '✓' : ''}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <input
                  type="text"
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                  placeholder="Название задачи (напр. Рестарт 6:00)"
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
                <textarea
                  rows={2}
                  value={newTaskContent}
                  onChange={(e) => setNewTaskContent(e.target.value)}
                  placeholder={
                    newTaskType === 'command'
                      ? 'RCON-команда (напр. #shutdown или #restart)'
                      : 'Текст сообщения в игровой чат...'
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />

                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => setNewTaskMode('interval')}
                    className={`py-2 rounded-xl text-xs font-bold border ${
                      newTaskMode === 'interval'
                        ? 'bg-sky-500 text-slate-950 border-sky-400'
                        : 'bg-slate-950 text-slate-300 border-slate-800'
                    }`}
                  >
                    Интервал (мин)
                  </button>
                  <button
                    type="button"
                    onClick={() => setNewTaskMode('exact_time')}
                    className={`py-2 rounded-xl text-xs font-bold border ${
                      newTaskMode === 'exact_time'
                        ? 'bg-sky-500 text-slate-950 border-sky-400'
                        : 'bg-slate-950 text-slate-300 border-slate-800'
                    }`}
                  >
                    Точное время МСК
                  </button>
                </div>

                {newTaskMode === 'interval' ? (
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <input
                      type="number"
                      min={1}
                      max={1440}
                      value={newTaskIntervalMin}
                      onChange={(e) => setNewTaskIntervalMin(Math.max(1, Number(e.target.value) || 30))}
                      className="w-24 px-2.5 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                    />
                    {[15, 30, 60, 120].map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setNewTaskIntervalMin(m)}
                        className={`px-2 py-1 rounded-lg text-[11px] font-bold border ${
                          newTaskIntervalMin === m
                            ? 'bg-amber-500/20 text-amber-300 border-amber-400'
                            : 'bg-slate-950 text-slate-400 border-slate-800'
                        }`}
                      >
                        {m >= 60 ? `${m / 60}ч` : `${m}м`}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-slate-300">Время (МСК):</span>
                    <input
                      type="time"
                      value={newTaskExactTime}
                      onChange={(e) => setNewTaskExactTime(e.target.value)}
                      className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                    />
                  </div>
                )}

                {/* Days of week */}
                <div className="flex items-center gap-1 flex-wrap">
                  {[
                    [1, 'Пн'],
                    [2, 'Вт'],
                    [3, 'Ср'],
                    [4, 'Чт'],
                    [5, 'Пт'],
                    [6, 'Сб'],
                    [7, 'Вс'],
                  ].map(([dayNum, label]) => {
                    const num = dayNum as number;
                    const active = newTaskDays.includes(num);
                    return (
                      <button
                        key={num}
                        type="button"
                        onClick={() =>
                          setNewTaskDays((prev) =>
                            prev.includes(num) ? prev.filter((x) => x !== num) : [...prev, num].sort()
                          )
                        }
                        className={`px-2 py-1 rounded-lg text-[11px] font-bold border ${
                          active
                            ? 'bg-amber-500 text-slate-950 border-amber-400'
                            : 'bg-slate-950 text-slate-500 border-slate-800'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  disabled={savingTask || !newTaskTitle.trim() || !newTaskContent.trim()}
                  onClick={async () => {
                    setSavingTask(true);
                    try {
                      const useAll = newTaskAllServers || newTaskServerIds.length === 0;
                      const chosenSrvs = servers.filter((s) => newTaskServerIds.includes(s.id));
                      const srvId = useAll
                        ? 'all'
                        : chosenSrvs.length === 1
                        ? chosenSrvs[0].id
                        : chosenSrvs.map((s) => s.id).join(',');
                      const srvName = useAll
                        ? 'Все серверы'
                        : chosenSrvs.map((s) => s.name).join(', ');
                      const task: ScheduledTask = {
                        id: `task-${Date.now()}`,
                        serverId: srvId,
                        serverName: srvName,
                        targetServerIds: useAll ? undefined : chosenSrvs.map((s) => s.id),
                        type: newTaskType,
                        title: newTaskTitle.trim(),
                        content: newTaskContent.trim(),
                        channel: 'global',
                        mode: newTaskMode,
                        intervalMinutes: newTaskMode === 'interval' ? newTaskIntervalMin : undefined,
                        exactTime: newTaskMode === 'exact_time' ? newTaskExactTime : undefined,
                        enabled: true,
                        executionCount: 0,
                        daysOfWeek:
                          newTaskDays.length > 0 && newTaskDays.length < 7 ? newTaskDays : undefined,
                      };
                      await saveScheduledTask(task);
                      setNewTaskTitle('');
                      setNewTaskContent('');
                      setShowAddTaskForm(false);
                      onShowToast(`Задача «${task.title}» сохранена`);
                    } finally {
                      setSavingTask(false);
                    }
                  }}
                  className="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold disabled:opacity-40"
                >
                  {savingTask ? 'Сохранение...' : 'Сохранить задачу в БД'}
                </button>
              </div>
            )}

            {scheduledTasks.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                Нет настроенных автосообщений.
              </div>
            ) : (
              scheduledTasks.map((task) => (
                <div
                  key={task.id}
                  className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-bold text-sm text-white truncate">{task.title}</div>
                      <div className="text-[11px] text-slate-400 mt-0.5">
                        {task.serverId === 'all' ? 'Все серверы' : task.serverName || task.serverId} •{' '}
                        {task.mode === 'exact_time'
                          ? `МСК ${task.exactTime}`
                          : `Каждые ${task.intervalMinutes || 30} мин`}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void toggleScheduledTask(task.id, !task.enabled).then(() =>
                          onShowToast(`Задача «${task.title}» ${!task.enabled ? 'включена' : 'выключена'}`)
                        );
                      }}
                      className={`px-3 py-1.5 rounded-xl text-xs font-extrabold border shrink-0 ${
                        task.enabled
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : 'bg-slate-950 text-slate-400 border-slate-700'
                      }`}
                    >
                      {task.enabled ? 'ВКЛ' : 'ВЫКЛ'}
                    </button>
                  </div>
                  <div className="text-xs text-slate-300 bg-slate-950/80 rounded-xl p-2 break-words">
                    {task.content}
                  </div>
                  <div className="flex items-center justify-end gap-1.5 pt-0.5">
                    {onExecuteScheduledTask && (
                      <button
                        type="button"
                        onClick={() => {
                          void onExecuteScheduledTask(task);
                          onShowToast(`Отправка задачи «${task.title}»...`);
                        }}
                        className="px-2.5 py-1.5 rounded-xl bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[11px] font-bold flex items-center gap-1"
                      >
                        <Play className="w-3 h-3" /> Выполнить
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm(`Удалить задачу «${task.title}»?`)) {
                          void deleteScheduledTask(task.id).then(() =>
                            onShowToast(`Задача «${task.title}» удалена`)
                          );
                        }
                      }}
                      className="px-2.5 py-1.5 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-[11px] font-bold flex items-center gap-1"
                    >
                      <Trash2 className="w-3 h-3" /> Удалить
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {subScreen === 'forbidden_nicks' && forbiddenNicksConfig && (
          <div className="arma-tab-stage space-y-3 pb-4">
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-bold text-white">Авто-кик за запрещённый ник</div>
                <div className="text-[11px] text-slate-400">
                  Правил: {forbiddenNicksConfig.rules?.length || 0}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {onScanForbiddenOnline && (
                  <button
                    type="button"
                    onClick={onScanForbiddenOnline}
                    className="px-2.5 py-1.5 rounded-xl bg-sky-500/15 border border-sky-500/40 text-sky-300 text-[11px] font-bold"
                  >
                    Проверить
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const next = {
                      ...forbiddenNicksConfig,
                      autoKickEnabled: !forbiddenNicksConfig.autoKickEnabled,
                    };
                    void saveForbiddenNicknamesConfig(next, currentUser.nickname).then(() =>
                      onShowToast(
                        next.autoKickEnabled ? 'Авто-кик ников ВКЛЮЧЁН' : 'Авто-кик ников ВЫКЛЮЧЕН'
                      )
                    );
                  }}
                  className={`px-3 py-1.5 rounded-xl text-xs font-extrabold border ${
                    forbiddenNicksConfig.autoKickEnabled
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                      : 'bg-slate-950 text-slate-400 border-slate-700'
                  }`}
                >
                  {forbiddenNicksConfig.autoKickEnabled ? 'ВКЛ' : 'ВЫКЛ'}
                </button>
              </div>
            </div>

            {/* Add Rule Form */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-2">
              <div className="text-xs font-bold text-white">Добавить запрещённый ник / слово</div>
              <input
                type="text"
                value={newForbPattern}
                onChange={(e) => setNewForbPattern(e.target.value)}
                placeholder="Никнейм или слово..."
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              />
              <div className="grid grid-cols-3 gap-1">
                {(
                  [
                    ['contains', 'Содержит'],
                    ['exact', 'Точное'],
                    ['regex', 'RegExp'],
                  ] as const
                ).map(([mId, lbl]) => (
                  <button
                    key={mId}
                    type="button"
                    onClick={() => setNewForbMatchType(mId)}
                    className={`py-1.5 rounded-lg text-[11px] font-bold border ${
                      newForbMatchType === mId
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-slate-950 text-slate-400 border-slate-800'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <input
                type="text"
                value={newForbReason}
                onChange={(e) => setNewForbReason(e.target.value)}
                placeholder="Причина кика (необязательно)"
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              />
              <button
                type="button"
                disabled={!newForbPattern.trim()}
                onClick={async () => {
                  const pat = newForbPattern.trim();
                  if (!pat) return;
                  const next = {
                    ...forbiddenNicksConfig,
                    rules: [
                      {
                        id: `fn-${Date.now()}`,
                        pattern: pat,
                        matchType: newForbMatchType,
                        category: 'other' as const,
                        customReason: newForbReason.trim(),
                        note: '',
                        enabled: true,
                        addedBy: currentUser.nickname,
                        createdAt: new Date().toISOString(),
                        kickCount: 0,
                      },
                      ...(forbiddenNicksConfig.rules || []),
                    ],
                  };
                  await saveForbiddenNicknamesConfig(next, currentUser.nickname);
                  setNewForbPattern('');
                  setNewForbReason('');
                  onShowToast(`Добавлено правило «${pat}»`);
                }}
                className="w-full py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-extrabold disabled:opacity-40"
              >
                + Добавить правило
              </button>
            </div>

            {/* Rules List */}
            <div className="space-y-1.5">
              {(forbiddenNicksConfig.rules || []).map((rule) => (
                <div
                  key={rule.id}
                  className="rounded-xl bg-slate-900 border border-slate-800 px-3 py-2.5 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-white truncate">{rule.pattern}</div>
                    <div className="text-[10px] text-slate-400">
                      {rule.matchType === 'exact'
                        ? 'Точное'
                        : rule.matchType === 'regex'
                        ? 'RegExp'
                        : 'Содержит'}{' '}
                      {rule.customReason ? `• ${rule.customReason}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        const next = {
                          ...forbiddenNicksConfig,
                          rules: forbiddenNicksConfig.rules.map((r) =>
                            r.id === rule.id ? { ...r, enabled: !r.enabled } : r
                          ),
                        };
                        void saveForbiddenNicknamesConfig(next, currentUser.nickname);
                      }}
                      className={`px-2 py-1 rounded-lg text-[10px] font-bold border ${
                        rule.enabled !== false
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : 'bg-slate-950 text-slate-500 border-slate-800'
                      }`}
                    >
                      {rule.enabled !== false ? 'ВКЛ' : 'ВЫКЛ'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const next = {
                          ...forbiddenNicksConfig,
                          rules: forbiddenNicksConfig.rules.filter((r) => r.id !== rule.id),
                        };
                        void saveForbiddenNicknamesConfig(next, currentUser.nickname);
                      }}
                      className="p-1.5 rounded-lg bg-rose-500/15 text-rose-300"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {subScreen === 'servers_admin' && (
          <div className="arma-tab-stage space-y-3 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs text-slate-400">
                Серверов в БД: <strong className="text-white">{servers.length}</strong>
              </div>
              {onAddServer && (
                <button
                  type="button"
                  onClick={() => setShowAddSrvForm((v) => !v)}
                  className="px-3 py-1.5 rounded-xl bg-amber-500 text-slate-950 text-xs font-extrabold flex items-center gap-1"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{showAddSrvForm ? 'Скрыть' : 'Добавить сервер'}</span>
                </button>
              )}
            </div>

            {showAddSrvForm && onAddServer && (
              <div className="rounded-2xl bg-slate-900 border border-amber-500/40 p-3.5 space-y-2">
                <input
                  type="text"
                  value={newSrvName}
                  onChange={(e) => setNewSrvName(e.target.value)}
                  placeholder="Название сервера"
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
                <div className="grid grid-cols-3 gap-1">
                  {(['Arma 3', 'Arma 2', 'Arma Reforger'] as const).map((gt) => (
                    <button
                      key={gt}
                      type="button"
                      onClick={() => {
                        setNewSrvGameType(gt);
                        if (gt === 'Arma Reforger') {
                          if (newSrvPort === '2302' || !newSrvPort) setNewSrvPort('2001');
                          if (newSrvRconPort === '2306' || !newSrvRconPort) setNewSrvRconPort('19999');
                          if (!newSrvQueryPort) setNewSrvQueryPort('17777');
                        } else {
                          if (newSrvPort === '2001') setNewSrvPort('2302');
                          if (newSrvRconPort === '19999') setNewSrvRconPort('2306');
                          if (newSrvQueryPort === '17777') setNewSrvQueryPort('');
                        }
                      }}
                      className={`py-1.5 rounded-lg text-[11px] font-bold border ${
                        newSrvGameType === gt
                          ? 'bg-amber-500 text-slate-950 border-amber-400'
                          : 'bg-slate-950 text-slate-400 border-slate-800'
                      }`}
                    >
                      {gt}
                    </button>
                  ))}
                </div>
                <input
                  type="text"
                  value={newSrvIp}
                  onChange={(e) => setNewSrvIp(e.target.value)}
                  placeholder="IP адрес сервера"
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
                <div className="grid grid-cols-3 gap-1.5">
                  <input
                    type="number"
                    value={newSrvPort}
                    onChange={(e) => setNewSrvPort(e.target.value)}
                    placeholder={newSrvGameType === 'Arma Reforger' ? 'Игра (2001)' : 'Игра (2302)'}
                    className="px-2.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                  />
                  <input
                    type="number"
                    value={newSrvQueryPort}
                    onChange={(e) => setNewSrvQueryPort(e.target.value)}
                    placeholder={newSrvGameType === 'Arma Reforger' ? 'A2S (17777)' : 'A2S (авто)'}
                    title="A2S Query порт (UDP)"
                    className="px-2.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                  />
                  <input
                    type="number"
                    value={newSrvRconPort}
                    onChange={(e) => setNewSrvRconPort(e.target.value)}
                    placeholder={newSrvGameType === 'Arma Reforger' ? 'RCON (19999)' : 'RCON (2306)'}
                    className="px-2.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                  />
                </div>
                <input
                  type="password"
                  value={newSrvRconPass}
                  onChange={(e) => setNewSrvRconPass(e.target.value)}
                  placeholder="RCON пароль (шифруется AES-256)"
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
                <button
                  type="button"
                  disabled={savingSrv || !newSrvName.trim() || !newSrvIp.trim()}
                  onClick={async () => {
                    setSavingSrv(true);
                    try {
                      const parsedQueryPort = Number(newSrvQueryPort);
                      const effectiveQueryPort =
                        Number.isFinite(parsedQueryPort) && parsedQueryPort > 0
                          ? parsedQueryPort
                          : newSrvGameType === 'Arma Reforger'
                            ? 17777
                            : undefined;
                      await onAddServer({
                        name: newSrvName,
                        ip: newSrvIp,
                        port: Number(newSrvPort) || (newSrvGameType === 'Arma Reforger' ? 2001 : 2302),
                        ...(effectiveQueryPort ? { queryPort: effectiveQueryPort } : {}),
                        rconPort: Number(newSrvRconPort) || (newSrvGameType === 'Arma Reforger' ? 19999 : 2306),
                        rconPassword: newSrvRconPass,
                        gameType: newSrvGameType,
                      });
                      setNewSrvName('');
                      setNewSrvIp('');
                      setNewSrvQueryPort('');
                      setNewSrvRconPass('');
                      setShowAddSrvForm(false);
                    } finally {
                      setSavingSrv(false);
                    }
                  }}
                  className="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-xs font-extrabold disabled:opacity-40"
                >
                  {savingSrv ? 'Сохранение...' : 'Сохранить сервер'}
                </button>
              </div>
            )}

            {servers.map((srv) => (
              <div
                key={srv.id}
                className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-sm font-bold text-white truncate">{srv.name}</div>
                  <div className="text-[11px] text-slate-400">
                    {srv.gameType || 'Arma 3'} • {srv.currentMap || '—'}
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {onToggleServerEnabled && (
                    <button
                      type="button"
                      onClick={() => void onToggleServerEnabled(srv)}
                      className={`px-2.5 py-1.5 rounded-xl text-[11px] font-extrabold border flex items-center gap-1 ${
                        srv.enabled !== false
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : 'bg-slate-950 text-slate-400 border-slate-700'
                      }`}
                    >
                      <Power className="w-3 h-3" />
                      {srv.enabled !== false ? 'ВКЛ' : 'ВЫКЛ'}
                    </button>
                  )}
                  {onDeleteServer && isMasterAdmin && (
                    <button
                      type="button"
                      onClick={() => onDeleteServer(srv.id, srv.name)}
                      className="p-2 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {subScreen === 'comments' && (
          <div className="space-y-2.5 pb-4">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={commentSearch}
                onChange={(e) => setCommentSearch(e.target.value)}
                placeholder="Поиск заметок в БД по игроку, тексту или админу..."
                className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500"
              />
            </div>

            {dbCommentsLoading && effectiveComments.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                Загрузка заметок из базы данных...
              </div>
            ) : effectiveComments.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                Заметок не найдено.
              </div>
            ) : (
              <>
                {effectiveComments.map((c) => (
                  <div key={c.id} className="rounded-2xl bg-slate-900 border border-slate-800 p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-sm text-white truncate">{c.playerName}</span>
                      <span className="px-2 py-0.5 rounded bg-slate-800 text-amber-300 text-[10px] font-bold uppercase shrink-0">
                        {c.category || 'info'}
                      </span>
                    </div>
                    <div className="text-xs text-slate-200 break-words">{c.comment}</div>
                    <div className="flex items-center justify-between text-[11px] text-slate-400 pt-1">
                      <span>Админ: {c.adminName}</span>
                      <button
                        type="button"
                        onClick={() => {
                          void deletePlayerComment(c.id).then(() => {
                            setDbComments((prev) => prev.filter((x) => x.id !== c.id));
                            onShowToast('Заметка удалена');
                          });
                        }}
                        className="p-1.5 rounded-lg bg-rose-500/15 text-rose-300"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
                {dbCommentsHasMore && (
                  <button
                    type="button"
                    disabled={dbCommentsLoading}
                    onClick={() => void loadCommentsFromDb(true)}
                    className="w-full py-2.5 rounded-xl bg-slate-800 text-amber-300 text-xs font-bold"
                  >
                    {dbCommentsLoading ? 'Загрузка...' : 'Загрузить ещё заметки из БД'}
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {subScreen === 'stats' && (
          <div className="space-y-3 pb-4">
            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5">
                <div className="text-[11px] text-slate-400">Игроков онлайн</div>
                <div className="text-2xl font-extrabold text-emerald-400 font-mono mt-1">{totalOnline}</div>
              </div>
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5">
                <div className="text-[11px] text-slate-400">Серверов онлайн</div>
                <div className="text-2xl font-extrabold text-amber-400 font-mono mt-1">
                  {servers.filter((s) => s.enabled !== false && s.status === 'online').length}/{servers.length}
                </div>
              </div>
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5">
                <div className="text-[11px] text-slate-400">Досье в базе</div>
                <div className="text-xl font-extrabold text-sky-400 font-mono mt-1">
                  {Math.max(dossiers.length, dbDossiersTotal)}
                </div>
              </div>
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5">
                <div className="text-[11px] text-slate-400">Активных банов</div>
                <div className="text-xl font-extrabold text-rose-400 font-mono mt-1">
                  {bans.filter((b) => b.active !== false).length}
                </div>
              </div>
            </div>

            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-2.5">
              <div className="text-xs font-bold text-white">Загрузка серверов</div>
              {servers.map((s) => {
                const cur = s.enabled === false ? 0 : getServerOnlineCount(s);
                const max = Math.max(1, Number(s.maxPlayers) || 64);
                const pct = Math.min(100, Math.round((cur / max) * 100));
                return (
                  <div key={s.id} className="space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="text-slate-200 font-semibold truncate">{s.name}</span>
                      <span className="font-mono text-amber-300 shrink-0">
                        {cur}/{max} • {s.queryLatencyMs || 0} мс
                      </span>
                    </div>
                    <div className="relative h-2.5 rounded-full bg-slate-950 overflow-hidden border border-slate-800/80">
                      <div
                        className="arma-server-bar-fill relative h-full rounded-full bg-gradient-to-r from-emerald-500 via-amber-400 to-orange-500"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {subScreen === 'admin_chat' && (
          <div className="flex flex-col h-full space-y-2.5">
            <div className="flex-1 min-h-0 overflow-y-auto space-y-2 pb-2">
              {adminChatLoading ? (
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                  Загрузка чата администраторов...
                </div>
              ) : mergedAdminChatItems.length === 0 ? (
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                  Сообщений в чате администраторов пока нет.
                </div>
              ) : (
                mergedAdminChatItems.map((m) => (
                  <div
                    key={m.id}
                    className="arma-chat-msg-animated rounded-xl bg-slate-900 border border-slate-800 px-3 py-2 text-xs space-y-0.5"
                  >
                    <div className="flex justify-between text-[10px] text-slate-400">
                      <span className="font-bold text-purple-300">{m.senderName}</span>
                      <span className="font-mono">{formatMoscowChatMessageTime(m.timestamp)}</span>
                    </div>
                    <div className="text-slate-100 break-words">{m.message}</div>
                  </div>
                ))
              )}
            </div>
            <form onSubmit={handleSendAdminTeamMessage} className="shrink-0 flex items-center gap-2 bg-slate-900 border border-slate-800 rounded-2xl p-2">
              <input
                type="text"
                value={adminChatText}
                onChange={(e) => setAdminChatText(e.target.value)}
                placeholder="Написать команде администраторов..."
                className="flex-1 px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-purple-500"
              />
              <button
                type="submit"
                disabled={!adminChatText.trim()}
                className="p-2.5 rounded-xl bg-purple-500 text-white disabled:opacity-40"
              >
                <Send className="w-4 h-4" />
              </button>
            </form>
          </div>
        )}

        {subScreen === 'settings' && (
          <div className="arma-tab-stage space-y-3 pb-4">
            {/* Theme Presets */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-2.5">
              <div className="flex items-center gap-2 text-xs font-bold text-white">
                <Palette className="w-4 h-4 text-amber-400" />
                <span>Тема оформления (сохраняется в личный профиль)</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {UI_THEME_PRESETS.map((preset) => {
                  const active = uiTheme?.presetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        onSelectTheme({
                          ...uiTheme,
                          ...preset.config,
                          presetId: preset.id,
                          animations: uiAnim,
                        });
                        onShowToast(`Тема «${preset.name}» применена`);
                      }}
                      className={`p-2.5 rounded-xl border text-left text-xs font-bold transition-all ${
                        active
                          ? 'border-amber-400 bg-amber-500/15 text-amber-300'
                          : 'border-slate-800 bg-slate-950 text-slate-300'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span
                          className="w-3.5 h-3.5 rounded-full border border-white/20 shrink-0"
                          style={{ backgroundColor: preset.config.accentPrimary || '#f59e0b' }}
                        />
                        <span className="truncate">{preset.name}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Button Accent & Font */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
              <div className="text-xs font-bold text-white">Цвет акцента кнопок</div>
              <div className="grid grid-cols-3 gap-2">
                {BUTTON_COLORS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => onSelectButtonColor(c.id)}
                    className={`py-2 px-2.5 rounded-xl border text-xs font-bold flex items-center gap-2 ${
                      buttonColorTheme === c.id
                        ? 'border-white bg-slate-800 text-white'
                        : 'border-slate-800 bg-slate-950 text-slate-400'
                    }`}
                  >
                    <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: c.hex }} />
                    <span className="truncate">{c.label}</span>
                  </button>
                ))}
              </div>

              <div className="text-xs font-bold text-white pt-1">Шрифт чата и логов</div>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { id: 'mono', label: 'Mono' },
                    { id: 'sans', label: 'Sans' },
                    { id: 'consolas', label: 'Consolas' },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => onSelectLogFont(f.id)}
                    className={`py-2 rounded-xl border text-xs font-bold ${
                      logFontFamily === f.id
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-slate-950 text-slate-300 border-slate-800'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Chat Channel Colors Personalization */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-white">
                  <MessageSquare className="w-4 h-4 text-sky-400" />
                  <span>Цвета каналов игрового чата</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onSelectTheme({
                      ...uiTheme,
                      chatGlobalColor: '#3b82f6',
                      chatSideColor: '#0ea5e9',
                      chatCommandColor: '#eab308',
                      chatGroupColor: '#10b981',
                      chatVehicleColor: '#f97316',
                      chatDirectColor: '#94a3b8',
                      chatSystemColor: '#f43f5e',
                    });
                    onShowToast('Цвета каналов чата сброшены к стандартным');
                  }}
                  className="text-[11px] font-bold text-amber-400 active:text-amber-300"
                >
                  Сбросить
                </button>
              </div>
              <p className="text-[11px] text-slate-400 leading-snug">
                Настройте свой цвет для каждого канала (Фракция, Транспорт, Общий, Группа, Командный, Прямой, Система) — сохраняется индивидуально для вашего профиля.
              </p>

              <div className="space-y-2">
                {MOBILE_CHAT_COLOR_ITEMS.map((item) => {
                  const curColor = (uiTheme?.[item.key] as string) || item.defaultColor;
                  return (
                    <div
                      key={item.key}
                      className="rounded-xl bg-slate-950 border border-slate-800 p-2.5 flex items-center justify-between gap-2.5"
                      style={{ borderLeftWidth: '3px', borderLeftColor: curColor }}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="px-1.5 py-0.5 rounded text-[9px] font-extrabold uppercase shrink-0"
                            style={{
                              backgroundColor: hexToRgbaSafe(curColor, 0.2),
                              color: curColor,
                              border: `1px solid ${hexToRgbaSafe(curColor, 0.45)}`,
                            }}
                          >
                            {item.label}
                          </span>
                        </div>
                        <div className="text-[11px] truncate">
                          <span className="font-bold mr-1" style={{ color: curColor }}>
                            {item.sampleSender}:
                          </span>
                          <span className="text-slate-200">{item.sampleText}</span>
                        </div>
                      </div>
                      <label className="shrink-0 flex items-center gap-1.5 px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 cursor-pointer">
                        <input
                          type="color"
                          value={curColor}
                          onChange={(e) =>
                            onSelectTheme({
                              ...uiTheme,
                              [item.key]: e.target.value,
                            })
                          }
                          className="w-6 h-6 rounded border-0 bg-transparent cursor-pointer p-0"
                        />
                        <span className="text-[10px] font-mono text-slate-300 uppercase">
                          {curColor}
                        </span>
                      </label>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Animations & Modern UI Motion */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-white">
                  <Sparkles className="w-4 h-4 text-amber-400" />
                  <span>Анимации и плавность UI</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    updateMobileUiAnim({ enabled: !uiAnim.enabled });
                    onShowToast(!uiAnim.enabled ? 'Анимации включены' : 'Анимации отключены');
                  }}
                  className={`px-3 py-1 rounded-lg text-[11px] font-extrabold border ${
                    uiAnim.enabled
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                      : 'bg-slate-950 text-slate-400 border-slate-700'
                  }`}
                >
                  {uiAnim.enabled ? 'ВКЛ' : 'ВЫКЛ'}
                </button>
              </div>

              {/* Live Preview Box on Smartphone */}
              <div className="rounded-xl bg-slate-950 border border-slate-800 p-2.5 space-y-2">
                <div className="flex items-center justify-between text-[10px]">
                  <div className="flex items-center gap-1.5 font-bold text-amber-300">
                    <span className="arma-online-dot w-2 h-2 rounded-full bg-emerald-400 shrink-0" />
                    <span>Arma 3 Main • 24/32</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setMobileChatAnimNonce((n) => n + 1)}
                    className="text-sky-300 font-bold"
                  >
                    ▶ Тест чата
                  </button>
                </div>
                <div className="relative h-2.5 w-full rounded-full bg-slate-900 overflow-hidden border border-slate-800">
                  <div
                    className="arma-server-bar-fill relative h-full rounded-full bg-gradient-to-r from-emerald-500 via-amber-400 to-orange-500"
                    style={{ width: '75%' }}
                  />
                </div>
                <div
                  key={`m-preview-${mobileChatAnimNonce}-${uiAnim.chatMessageAnim}`}
                  className="arma-chat-msg-animated rounded-lg bg-slate-900 border border-sky-500/30 px-2.5 py-1.5 text-[11px] text-slate-200 flex items-center gap-1.5"
                >
                  <span className="text-[9px] px-1 py-0.5 rounded bg-sky-500/20 text-sky-300 font-bold uppercase">
                    SIDE
                  </span>
                  <span className="font-bold text-amber-300">Admin:</span>
                  <span className="truncate">Пример анимации сообщения</span>
                </div>
              </div>

              {/* Speed */}
              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-300 font-semibold">Скорость анимаций</div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'slow', label: 'Плавная' },
                      { id: 'normal', label: 'Стандарт' },
                      { id: 'fast', label: 'Быстрая' },
                    ] as const
                  ).map((sp) => (
                    <button
                      key={sp.id}
                      type="button"
                      onClick={() => updateMobileUiAnim({ speed: sp.id })}
                      className={`py-1.5 rounded-xl border text-[11px] font-bold ${
                        uiAnim.speed === sp.id
                          ? 'bg-amber-500 text-slate-950 border-amber-400'
                          : 'bg-slate-950 text-slate-300 border-slate-800'
                      }`}
                    >
                      {sp.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Server Occupancy Bar Style */}
              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-300 font-semibold">Полоски заполненности серверов</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      { id: 'shimmer', label: '✨ Живой блик' },
                      { id: 'stripes', label: '🪖 Такт. полосы' },
                      { id: 'pulse', label: '💫 Неон-пульс' },
                      { id: 'wave', label: '🌊 Волна цвета' },
                      { id: 'none', label: '⏹ Статичная' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => updateMobileUiAnim({ serverBarStyle: opt.id })}
                      className={`py-1.5 px-2 rounded-xl border text-[11px] font-bold ${
                        uiAnim.serverBarStyle === opt.id
                          ? 'bg-amber-500/20 text-amber-200 border-amber-400'
                          : 'bg-slate-950 text-slate-300 border-slate-800'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Chat Message Animation Style */}
              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-300 font-semibold">Появление сообщений в чате</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      { id: 'slide', label: '⬆️ Плавный выезд' },
                      { id: 'fade', label: '🌫️ Проявление' },
                      { id: 'pop', label: '🎯 Упругий Pop' },
                      { id: 'none', label: '⏹ Выключено' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        updateMobileUiAnim({ chatMessageAnim: opt.id });
                        setMobileChatAnimNonce((n) => n + 1);
                      }}
                      className={`py-1.5 px-2 rounded-xl border text-[11px] font-bold ${
                        uiAnim.chatMessageAnim === opt.id
                          ? 'bg-sky-500/20 text-sky-200 border-sky-400'
                          : 'bg-slate-950 text-slate-300 border-slate-800'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Micro-interactions toggles */}
              <div className="space-y-1 pt-1 border-t border-slate-800/80">
                {(
                  [
                    { key: 'onlineStatusPulse', label: 'Пульсация онлайн-индикатора' },
                    { key: 'cardHoverEffects', label: 'Отклик карточек при нажатии' },
                    { key: 'tabTransitions', label: 'Плавные переходы экранов' },
                    { key: 'ambientGlow', label: 'Подсветка активного сервера' },
                    { key: 'glassmorphism', label: 'Эффект «Матовое стекло»' },
                    { key: 'mobilePushNotifications', label: 'Системные уведомления и вибро' },
                  ] as const
                ).map((row) => {
                  const val = Boolean(uiAnim[row.key]);
                  return (
                    <div key={row.key} className="flex items-center justify-between py-1">
                      <span className="text-xs text-slate-300">{row.label}</span>
                      <button
                        type="button"
                        onClick={() => updateMobileUiAnim({ [row.key]: !val })}
                        className={`px-2.5 py-1 rounded-lg text-[10px] font-extrabold border ${
                          val
                            ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                            : 'bg-slate-950 text-slate-400 border-slate-700'
                        }`}
                      >
                        {val ? 'ВКЛ' : 'ВЫКЛ'}
                      </button>
                    </div>
                  );
                })}
              </div>

              {/* Corner Radius Style */}
              <div className="space-y-1.5 pt-1 border-t border-slate-800/80">
                <div className="text-[11px] text-slate-300 font-semibold">Скругление углов интерфейса</div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'sharp', label: '🪖 Острый' },
                      { id: 'normal', label: '⚖️ Стандарт' },
                      { id: 'soft', label: '🫧 Мягкий' },
                    ] as const
                  ).map((rad) => (
                    <button
                      key={rad.id}
                      type="button"
                      onClick={() => updateMobileUiAnim({ borderRadiusStyle: rad.id })}
                      className={`py-1.5 rounded-xl border text-[11px] font-bold ${
                        uiAnim.borderRadiusStyle === rad.id
                          ? 'bg-amber-500/20 text-amber-200 border-amber-400'
                          : 'bg-slate-950 text-slate-300 border-slate-800'
                      }`}
                    >
                      {rad.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Personal Chat Watchlist */}
              <div className="space-y-1.5 pt-1 border-t border-slate-800/80">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-amber-300">👁 Личный Watchlist чата</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => updateMobileUiAnim({ watchlistEnabled: !uiAnim.watchlistEnabled })}
                      className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                        uiAnim.watchlistEnabled
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : 'bg-slate-950 text-slate-500 border-slate-700'
                      }`}
                    >
                      {uiAnim.watchlistEnabled ? 'ВКЛ' : 'ВЫКЛ'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void triggerDeviceNotification(
                          'Arma Commander',
                          'Тестовое системное уведомление смартфона!'
                        ).then(() => onShowToast('Тест уведомления и вибро выполнен'))
                      }
                      className="px-2 py-0.5 rounded text-[10px] font-bold border bg-sky-500/20 text-sky-300 border-sky-500/40"
                    >
                      Тест Push
                    </button>
                  </div>
                </div>
                <input
                  type="text"
                  value={uiAnim.watchlistKeywords.join(', ')}
                  onChange={(e) =>
                    updateMobileUiAnim({
                      watchlistKeywords: e.target.value
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                  placeholder="админ, читер, тимкилл, !report"
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-amber-400"
                />
              </div>

              {/* Device PIN / Biometric Security Lock */}
              <div className="space-y-2 pt-2 border-t border-slate-800/80">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-white">
                    <Lock className="w-3.5 h-3.5 text-amber-400" />
                    <span>Защита входа по PIN-коду</span>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                      pinEnabled ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-950 text-slate-500'
                    }`}
                  >
                    {pinEnabled ? 'АКТИВНА' : 'ВЫКЛ'}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={4}
                    value={newPinDraft}
                    onChange={(e) => setNewPinDraft(e.target.value.replace(/\D/g, '').slice(0, 4))}
                    placeholder="Новый 4-значный PIN"
                    className="flex-1 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-white"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      if (newPinDraft.length !== 4) {
                        onShowToast('Введите ровно 4 цифры для PIN-кода');
                        return;
                      }
                      await setDevicePin(newPinDraft);
                      setPinEnabled(true);
                      setNewPinDraft('');
                      onShowToast('PIN-код защиты установлен на этом устройстве');
                    }}
                    className="px-3 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-extrabold shrink-0"
                  >
                    Задать
                  </button>
                </div>
                {pinEnabled && (
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setIsPinLocked(true)}
                      className="py-2 rounded-xl bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-xs font-bold"
                    >
                      Заблокировать сейчас
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        clearDevicePin();
                        setPinEnabled(false);
                        setIsPinLocked(false);
                        onShowToast('Защита по PIN-коду отключена');
                      }}
                      className="py-2 rounded-xl bg-rose-500/15 border border-rose-500/35 text-rose-300 text-xs font-bold"
                    >
                      Удалить PIN
                    </button>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  updateMobileUiAnim({ ...DEFAULT_UI_ANIMATIONS });
                  onShowToast('Настройки анимаций сброшены');
                }}
                className="w-full py-2 rounded-xl bg-slate-950 border border-slate-800 text-[11px] font-bold text-slate-300 flex items-center justify-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Сбросить анимации по умолчанию</span>
              </button>
            </div>

            {/* Android Background Service 24/7 */}
            <div className="rounded-2xl bg-slate-900 border border-emerald-500/30 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-white">
                  <Activity className="w-4 h-4 text-emerald-400" />
                  <span>Фоновая работа (при сворачивании)</span>
                </div>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold border ${
                    androidStatus.available
                      ? androidStatus.isServiceRunning && androidStatus.isSseConnected
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                        : androidStatus.isServiceRunning
                        ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                        : 'bg-slate-950 text-slate-400 border-slate-700'
                      : 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                  }`}
                >
                  {androidStatus.available
                    ? androidStatus.isServiceRunning && androidStatus.isSseConnected
                      ? '● 24/7 Онлайн'
                      : androidStatus.isServiceRunning
                      ? '● Подключение...'
                      : 'Остановлена'
                    : 'Режим Android APK'}
                </span>
              </div>

              <div className="text-[11px] text-slate-400 leading-snug">
                Нативная служба Android удерживает подключение к Управляющему Серверу даже когда
                приложение свёрнуто или экран заблокирован, присылая события в шторку и вибрацией.
              </div>

              {androidStatus.available && androidStatus.lastEventSummary && (
                <div className="rounded-xl bg-slate-950/90 border border-slate-800 px-2.5 py-1.5 text-[10px] font-mono text-slate-300 truncate">
                  Статус: {androidStatus.lastEventSummary}
                </div>
              )}

              <div className="flex items-center justify-between py-1 border-t border-slate-800/80">
                <span className="text-xs text-slate-200 font-semibold">Работать в фоне 24/7</span>
                <button
                  type="button"
                  onClick={() => {
                    const nextVal = !mobileAlertSettings.backgroundServiceEnabled;
                    patchMobileAlerts({ backgroundServiceEnabled: nextVal });
                    onShowToast(
                      nextVal
                        ? 'Фоновый мониторинг включён'
                        : 'Фоновый мониторинг остановлен'
                    );
                  }}
                  className={`px-3 py-1 rounded-lg text-[11px] font-extrabold border ${
                    mobileAlertSettings.backgroundServiceEnabled
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                      : 'bg-slate-950 text-slate-400 border-slate-700'
                  }`}
                >
                  {mobileAlertSettings.backgroundServiceEnabled ? 'ВКЛ' : 'ВЫКЛ'}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-1.5 pt-1 border-t border-slate-800/80">
                <button
                  type="button"
                  onClick={() => {
                    requestAndroidNotificationPermission();
                    onShowToast('Запрошено разрешение на уведомления Android');
                  }}
                  className={`w-full py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-between ${
                    androidStatus.notificationsGranted
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                      : 'bg-amber-500/15 border-amber-500/40 text-amber-200'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Bell className="w-3.5 h-3.5" />
                    Разрешение на шторку (Android 13+)
                  </span>
                  <span className="text-[10px] font-extrabold">
                    {androidStatus.notificationsGranted ? '✓ ВЫДАНО' : 'РАЗРЕШИТЬ'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    requestAndroidIgnoreBatteryOptimizations();
                    onShowToast(
                      'Откройте настройки батареи и выберите «Без ограничений» для работы в фоне'
                    );
                  }}
                  className={`w-full py-2 px-3 rounded-xl border text-xs font-bold flex items-center justify-between ${
                    androidStatus.ignoringBatteryOptimizations
                      ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                      : 'bg-sky-500/15 border-sky-500/35 text-sky-200'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <BatteryCharging className="w-3.5 h-3.5" />
                    Без ограничений батареи (MIUI/Samsung)
                  </span>
                  <span className="text-[10px] font-extrabold">
                    {androidStatus.ignoringBatteryOptimizations ? '✓ АКТИВНО' : 'НАСТРОИТЬ'}
                  </span>
                </button>

                {androidStatus.available && (
                  <button
                    type="button"
                    onClick={() => openAndroidSystemNotificationSettings()}
                    className="w-full py-1.5 px-3 rounded-xl bg-slate-950 border border-slate-800 text-[11px] font-bold text-slate-300 flex items-center justify-center gap-1.5"
                  >
                    <Smartphone className="w-3.5 h-3.5 text-slate-400" />
                    <span>Системные каналы уведомлений Android</span>
                  </button>
                )}
              </div>
            </div>

            {/* Android Shade Notifications & Quiet Hours */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-bold text-white">
                  <Smartphone className="w-4 h-4 text-sky-400" />
                  <span>Шторка Android и тихие часы</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    triggerAndroidShadeAlert({
                      eventKey: 'playerReport',
                      title: 'Arma Commander • Тест шторки',
                      body: 'Всплывающее уведомление в шторке Android и выбранная вибрация работают корректно!',
                      settings: mobileAlertSettings,
                      isCritical: true,
                      forceTest: true,
                    });
                    onShowToast('Тестовое уведомление отправлено в шторку + вибро');
                  }}
                  className="px-2.5 py-1 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-300 text-[11px] font-bold"
                >
                  Тест шторки
                </button>
              </div>

              {(
                [
                  {
                    key: 'shadeEnabled',
                    label: 'Уведомления в шторке Android',
                  },
                  {
                    key: 'shadeHeadsUp',
                    label: 'Всплывающий баннер поверх экрана (Heads-Up)',
                  },
                  {
                    key: 'shadeOnlyWhenBackground',
                    label: 'В шторку только когда приложение свёрнуто',
                  },
                ] as const
              ).map((row) => {
                const val = Boolean(mobileAlertSettings[row.key]);
                return (
                  <div
                    key={row.key}
                    className="flex items-center justify-between py-1 border-t border-slate-800/80 gap-2"
                  >
                    <span className="text-xs text-slate-200">{row.label}</span>
                    <button
                      type="button"
                      onClick={() => patchMobileAlerts({ [row.key]: !val })}
                      className={`px-3 py-1 rounded-lg text-[11px] font-extrabold border shrink-0 ${
                        val
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : 'bg-slate-950 text-slate-400 border-slate-700'
                      }`}
                    >
                      {val ? 'ВКЛ' : 'ВЫКЛ'}
                    </button>
                  </div>
                );
              })}

              {/* Quiet Hours */}
              <div className="pt-2 border-t border-slate-800/80 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs text-slate-200 flex items-center gap-1.5 font-semibold">
                    <Moon className="w-3.5 h-3.5 text-indigo-400" />
                    Тихие часы (не беспокоить)
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      patchMobileAlerts({ quietHoursEnabled: !mobileAlertSettings.quietHoursEnabled })
                    }
                    className={`px-3 py-1 rounded-lg text-[11px] font-extrabold border ${
                      mobileAlertSettings.quietHoursEnabled
                        ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40'
                        : 'bg-slate-950 text-slate-400 border-slate-700'
                    }`}
                  >
                    {mobileAlertSettings.quietHoursEnabled ? 'ВКЛ' : 'ВЫКЛ'}
                  </button>
                </div>
                {mobileAlertSettings.quietHoursEnabled && (
                  <div className="space-y-2 bg-slate-950/70 rounded-xl p-2.5 border border-slate-800">
                    <div className="grid grid-cols-2 gap-2">
                      <label className="text-[11px] text-slate-400 space-y-1">
                        <span>Начало:</span>
                        <input
                          type="time"
                          value={mobileAlertSettings.quietStart}
                          onChange={(e) => patchMobileAlerts({ quietStart: e.target.value })}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono"
                        />
                      </label>
                      <label className="text-[11px] text-slate-400 space-y-1">
                        <span>Окончание:</span>
                        <input
                          type="time"
                          value={mobileAlertSettings.quietEnd}
                          onChange={(e) => patchMobileAlerts({ quietEnd: e.target.value })}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono"
                        />
                      </label>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] text-slate-300">
                        Пропускать критические (падение сервера, жалобы)
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          patchMobileAlerts({
                            quietAllowCritical: !mobileAlertSettings.quietAllowCritical,
                          })
                        }
                        className={`px-2 py-0.5 rounded text-[10px] font-bold border shrink-0 ${
                          mobileAlertSettings.quietAllowCritical
                            ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                            : 'bg-slate-900 text-slate-500 border-slate-700'
                        }`}
                      >
                        {mobileAlertSettings.quietAllowCritical ? 'ДА' : 'НЕТ'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Smartphone Vibration Engine */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-xs font-bold text-white">
                  <Vibrate className="w-4 h-4 text-amber-400" />
                  <span>Вибрация смартфона</span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    patchMobileAlerts({ vibrationEnabled: !mobileAlertSettings.vibrationEnabled })
                  }
                  className={`px-3 py-1 rounded-lg text-[11px] font-extrabold border ${
                    mobileAlertSettings.vibrationEnabled
                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                      : 'bg-slate-950 text-slate-400 border-slate-700'
                  }`}
                >
                  {mobileAlertSettings.vibrationEnabled ? 'ВКЛ' : 'ВЫКЛ'}
                </button>
              </div>

              {/* Intensity */}
              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-300 font-semibold">Сила вибрации</div>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'light', label: 'Слабая' },
                      { id: 'medium', label: 'Средняя' },
                      { id: 'strong', label: 'Сильная' },
                    ] as { id: VibrationIntensity; label: string }[]
                  ).map((lvl) => (
                    <button
                      key={lvl.id}
                      type="button"
                      onClick={() => {
                        patchMobileAlerts({ vibrationIntensity: lvl.id });
                        triggerAndroidVibration(mobileAlertSettings.defaultVibrationPattern, lvl.id);
                      }}
                      className={`py-1.5 rounded-xl border text-xs font-bold ${
                        mobileAlertSettings.vibrationIntensity === lvl.id
                          ? 'bg-amber-500 text-slate-950 border-amber-400'
                          : 'bg-slate-950 text-slate-300 border-slate-800'
                      }`}
                    >
                      {lvl.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Default Vibration Pattern Picker with Instant Tactile Preview */}
              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-300 font-semibold">
                  Базовый ритм вибрации (нажмите для проверки)
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {VIBRATION_PATTERNS.map((pat) => {
                    const active = mobileAlertSettings.defaultVibrationPattern === pat.id;
                    return (
                      <button
                        key={pat.id}
                        type="button"
                        onClick={() => {
                          patchMobileAlerts({ defaultVibrationPattern: pat.id });
                          triggerAndroidVibration(pat.id, mobileAlertSettings.vibrationIntensity);
                        }}
                        className={`p-2 rounded-xl border text-left transition ${
                          active
                            ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                            : 'bg-slate-950 border-slate-800 text-slate-300'
                        }`}
                      >
                        <div className="text-[11px] font-bold">{pat.label}</div>
                        <div className="text-[10px] text-slate-400">{pat.hint}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Notifications, Sounds & Per-Event Matrix (Shade + Vibration + Pattern + Banner + Sound) */}
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-xs font-bold text-white">
                  <Bell className="w-4 h-4 text-sky-400" />
                  <span>Звуки и события уведомлений</span>
                </div>
                <button
                  type="button"
                  onClick={onTestNotificationSound}
                  className="px-3 py-1 rounded-lg bg-sky-500/20 border border-sky-500/40 text-sky-300 text-[11px] font-bold flex items-center gap-1"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  <span>Тест звука</span>
                </button>
              </div>

              {[
                { key: 'masterEnabled', label: 'Все уведомления (главный тумблер)' },
                { key: 'popupEnabled', label: 'Баннеры внутри приложения' },
                { key: 'soundEnabled', label: 'Звуковые сигналы' },
                { key: 'onlyOtherAdmins', label: 'Только действия других админов' },
              ].map((row) => {
                const val = Boolean(adminNotificationSettings?.[row.key]);
                return (
                  <div key={row.key} className="flex items-center justify-between py-1 border-t border-slate-800/80">
                    <span className="text-xs text-slate-200">{row.label}</span>
                    <button
                      type="button"
                      onClick={() => onUpdateNotifications({ [row.key]: !val })}
                      className={`px-3 py-1 rounded-lg text-[11px] font-extrabold border ${
                        val
                          ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                          : 'bg-slate-950 text-slate-400 border-slate-700'
                      }`}
                    >
                      {val ? 'ВКЛ' : 'ВЫКЛ'}
                    </button>
                  </div>
                );
              })}

              {/* Volume Slider */}
              <div className="space-y-1 pt-1 border-t border-slate-800/80">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-300 flex items-center gap-1.5">
                    {adminNotificationSettings?.soundEnabled ? (
                      <Volume2 className="w-3.5 h-3.5 text-amber-400" />
                    ) : (
                      <VolumeX className="w-3.5 h-3.5 text-slate-500" />
                    )}
                    Громкость звука
                  </span>
                  <span className="font-mono text-amber-300">
                    {Number(adminNotificationSettings?.soundVolume ?? 65)}%
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Number(adminNotificationSettings?.soundVolume ?? 65)}
                  onChange={(e) => onUpdateNotifications({ soundVolume: Number(e.target.value) })}
                  className="w-full accent-amber-500"
                />
              </div>

              {/* Sound Tone Picker */}
              <div className="space-y-1.5">
                <div className="text-xs text-slate-300">Мелодия сигнала</div>
                <div className="grid grid-cols-2 gap-1.5">
                  {SOUND_TONES.map((tone) => (
                    <button
                      key={tone.id}
                      type="button"
                      onClick={() => {
                        onUpdateNotifications({ soundTone: tone.id });
                        setTimeout(onTestNotificationSound, 60);
                      }}
                      className={`py-2 px-2 rounded-xl border text-[11px] font-bold ${
                        adminNotificationSettings?.soundTone === tone.id
                          ? 'bg-amber-500 text-slate-950 border-amber-400'
                          : 'bg-slate-950 text-slate-300 border-slate-800'
                      }`}
                    >
                      {tone.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Per-event Detailed Matrix: Shade + Vibration + Pattern + In-App Banner + Sound */}
              <div className="space-y-2 pt-2 border-t border-slate-800/80">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-bold text-white">
                    Подробная настройка событий (Шторка и Вибро)
                  </div>
                  <span className="text-[10px] text-slate-400">10 категорий</span>
                </div>

                <div className="space-y-2">
                  {ANDROID_ALERT_EVENTS.map((ev) => {
                    const rule = mobileAlertSettings.events[ev.key] || {
                      shade: false,
                      vibrate: false,
                      pattern: mobileAlertSettings.defaultVibrationPattern,
                    };
                    const curAdminEv = ev.adminEventKey
                      ? adminNotificationSettings?.events?.[ev.adminEventKey] || {
                          popup: true,
                          sound: false,
                        }
                      : null;

                    const updateRule = (patch: Partial<typeof rule>) => {
                      patchMobileAlerts({
                        events: {
                          ...mobileAlertSettings.events,
                          [ev.key]: { ...rule, ...patch },
                        },
                      });
                    };

                    return (
                      <div
                        key={ev.key}
                        className="rounded-xl bg-slate-950/85 border border-slate-800 p-2.5 space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-xs font-bold text-white flex items-center gap-1.5">
                              <span className="truncate">{ev.label}</span>
                              {ev.critical && (
                                <span className="px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-300 text-[9px] font-extrabold shrink-0">
                                  ВАЖНО
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-slate-400 leading-tight mt-0.5">
                              {ev.description}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => updateRule({ shade: !rule.shade })}
                            className={`px-2 py-1 rounded-lg text-[10px] font-bold border ${
                              rule.shade
                                ? 'bg-sky-500/20 text-sky-300 border-sky-500/40'
                                : 'bg-slate-900 text-slate-500 border-slate-800'
                            }`}
                          >
                            Шторка: {rule.shade ? 'ВКЛ' : 'ВЫКЛ'}
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              const nextVib = !rule.vibrate;
                              updateRule({ vibrate: nextVib });
                              if (nextVib) {
                                triggerAndroidVibration(
                                  rule.pattern,
                                  mobileAlertSettings.vibrationIntensity
                                );
                              }
                            }}
                            className={`px-2 py-1 rounded-lg text-[10px] font-bold border ${
                              rule.vibrate
                                ? 'bg-amber-500/20 text-amber-300 border-amber-500/40'
                                : 'bg-slate-900 text-slate-500 border-slate-800'
                            }`}
                          >
                            Вибро: {rule.vibrate ? 'ВКЛ' : 'ВЫКЛ'}
                          </button>

                          {ev.adminEventKey && curAdminEv && (
                            <>
                              <button
                                type="button"
                                onClick={() =>
                                  onUpdateNotifications({
                                    events: {
                                      ...(adminNotificationSettings?.events || {}),
                                      [ev.adminEventKey!]: {
                                        ...curAdminEv,
                                        popup: !curAdminEv.popup,
                                      },
                                    },
                                  })
                                }
                                className={`px-2 py-1 rounded-lg text-[10px] font-bold border ${
                                  curAdminEv.popup
                                    ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40'
                                    : 'bg-slate-900 text-slate-500 border-slate-800'
                                }`}
                              >
                                Баннер
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  onUpdateNotifications({
                                    events: {
                                      ...(adminNotificationSettings?.events || {}),
                                      [ev.adminEventKey!]: {
                                        ...curAdminEv,
                                        sound: !curAdminEv.sound,
                                      },
                                    },
                                  })
                                }
                                className={`px-2 py-1 rounded-lg text-[10px] font-bold border ${
                                  curAdminEv.sound
                                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                                    : 'bg-slate-900 text-slate-500 border-slate-800'
                                }`}
                              >
                                Звук
                              </button>
                            </>
                          )}
                        </div>

                        {/* Individual Vibration Pattern Selector + Instant Test */}
                        {rule.vibrate && (
                          <div className="flex items-center gap-1.5 pt-1 border-t border-slate-800/70">
                            <span className="text-[10px] text-slate-400 shrink-0">Ритм вибро:</span>
                            <select
                              value={rule.pattern}
                              onChange={(e) => {
                                const nextPat = e.target.value as VibrationPatternId;
                                updateRule({ pattern: nextPat });
                                triggerAndroidVibration(
                                  nextPat,
                                  mobileAlertSettings.vibrationIntensity
                                );
                              }}
                              className="flex-1 px-2 py-1 rounded-lg bg-slate-900 border border-slate-700 text-[11px] text-white"
                            >
                              {VIBRATION_PATTERNS.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.label} — {p.hint}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              onClick={() =>
                                triggerAndroidVibration(
                                  rule.pattern,
                                  mobileAlertSettings.vibrationIntensity
                                )
                              }
                              title="Проверить вибрацию"
                              className="px-2 py-1 rounded-lg bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-bold shrink-0 flex items-center gap-1"
                            >
                              <Play className="w-3 h-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {subScreen === 'master' && (
          <div className="arma-tab-stage space-y-3 pb-4">
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-2">
              <div className="text-xs font-bold text-amber-400">Статус системы</div>
              <div className="text-xs text-slate-300">
                Версия приложения: <strong className="text-white font-mono">v{appVersion}</strong>
                {remoteVersion ? ` • Сервер: v${remoteVersion}` : ''}
              </div>
              <div className="text-xs text-slate-300">
                Администраторов в системе: <strong className="text-white">{adminAccounts.length}</strong>
              </div>
              <button
                type="button"
                onClick={onOpenUpdateModal}
                className="w-full py-2.5 rounded-xl bg-amber-500 text-slate-950 font-extrabold text-xs"
              >
                Проверить / Обновить приложение
              </button>
            </div>

            <WebhookAndTemplatesPanel
              isMasterOrSenior={isMasterAdmin}
              quickTemplates={quickTemplates}
              onTemplatesUpdated={(next) => onTemplatesUpdated?.(next)}
              onShowToast={onShowToast}
            />

            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 space-y-2">
              <div className="text-xs font-bold text-white">Администраторы ({adminAccounts.length})</div>
              {adminAccounts.map((a) => (
                <div key={a.id} className="flex items-center justify-between text-xs border-t border-slate-800 pt-2">
                  <div>
                    <div className="font-bold text-white">{a.nickname}</div>
                    <div className="text-[11px] text-slate-400 font-mono">{a.login} • {a.role}</div>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                      a.isActive !== false ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
                    }`}
                  >
                    {a.isActive !== false ? 'Активен' : 'Откл'}
                  </span>
                </div>
              ))}
            </div>

            <button
              type="button"
              onClick={onSwitchToDesktopView}
              className="w-full py-3 rounded-2xl bg-slate-900 border border-slate-700 text-xs font-bold text-slate-200 flex items-center justify-center gap-2"
            >
              <Monitor className="w-4 h-4 text-sky-400" />
              <span>Открыть расширенную ПК-панель Мастер-Админа</span>
            </button>
          </div>
        )}

        {/* ================= MAIN 5 MOBILE TABS ================= */}
        {subScreen === null && tab === 'servers' && (
          <div className="arma-tab-stage space-y-2.5 pb-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-white">Игровые серверы ({servers.length})</h2>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setSubScreen('missions_control')}
                  className="px-2.5 py-1 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[11px] font-bold flex items-center gap-1"
                >
                  <MapIcon className="w-3.5 h-3.5" /> Карта / RCON
                </button>
                <span className="text-xs font-mono text-emerald-400">{totalOnline}</span>
              </div>
            </div>

            {servers.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                Нет подключённых серверов.
              </div>
            ) : (
              servers.map((srv) => {
                const onlineCnt = srv.enabled === false ? 0 : getServerOnlineCount(srv);
                const maxP = Math.max(1, Number(srv.maxPlayers) || 64);
                const pct = Math.min(100, Math.round((onlineCnt / maxP) * 100));
                const isSelected = currentServer?.id === srv.id;
                const isOnline = srv.enabled !== false && srv.status === 'online';
                return (
                  <button
                    key={srv.id}
                    type="button"
                    onClick={() => {
                      onSelectServer(srv.id);
                      setTab('players');
                    }}
                    className={`arma-interactive-card w-full text-left rounded-2xl p-3.5 border transition-all active:scale-[0.99] ${
                      isSelected
                        ? 'arma-ambient-active bg-slate-900 border-amber-500/70 shadow-lg shadow-amber-500/10'
                        : 'bg-slate-900/80 border-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            srv.enabled === false
                              ? 'bg-slate-500'
                              : isOnline
                              ? 'arma-online-dot bg-emerald-400'
                              : 'bg-rose-500'
                          }`}
                        />
                        <span className="font-bold text-sm text-white truncate">{srv.name}</span>
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase shrink-0 ${
                          srv.enabled === false
                            ? 'bg-slate-800 text-slate-400'
                            : isOnline
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                            : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                        }`}
                      >
                        {srv.enabled === false ? 'Выкл' : isOnline ? 'Онлайн' : 'Оффлайн'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
                      <span className="truncate">
                        {srv.currentMap || 'Карта не задана'}
                        {srv.mission ? ` • ${srv.mission}` : ''}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0 ml-2">
                        <FpsHealthBadge fps={srv.serverFps} compact />
                        <span className="font-mono text-amber-300">
                          <AnimatedNumber value={onlineCnt} />/{maxP}
                        </span>
                      </div>
                    </div>
                    <div className="relative h-2.5 w-full rounded-full bg-slate-950 overflow-hidden border border-slate-800">
                      <div
                        className="arma-server-bar-fill relative h-full rounded-full bg-gradient-to-r from-emerald-500 via-amber-400 to-orange-500"
                        style={{ width: `${isOnline ? Math.max(onlineCnt > 0 ? 6 : 0, pct) : 0}%` }}
                      />
                    </div>
                    {isOnline && (serverSparklineMap[srv.id]?.length || 0) >= 2 && (
                      <div className="flex items-center justify-between pt-2 text-[10px] text-slate-500">
                        <span>Тренд онлайна (3ч)</span>
                        <ServerSparkline
                          values={serverSparklineMap[srv.id] || []}
                          maxValue={maxP}
                          color={isSelected ? '#f59e0b' : '#10b981'}
                          height={18}
                          width={110}
                        />
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>
        )}

        {subScreen === null && tab === 'players' && (
          <div className="space-y-2.5 pb-4">
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {servers.map((srv) => {
                const active = currentServer?.id === srv.id;
                return (
                  <button
                    key={srv.id}
                    type="button"
                    onClick={() => onSelectServer(srv.id)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 ${
                      active
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-slate-900 text-slate-300 border-slate-800'
                    }`}
                  >
                    {srv.name} ({srv.enabled === false ? 0 : getServerOnlineCount(srv)})
                  </button>
                );
              })}
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={playerQuery}
                onChange={(e) => setPlayerQuery(e.target.value)}
                placeholder="Поиск игрока по нику, GUID или IP..."
                className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500"
              />
            </div>

            {filteredPlayers.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                {activePlayers.length === 0
                  ? 'На выбранном сервере сейчас нет игроков онлайн.'
                  : 'Игроки по запросу не найдены.'}
              </div>
            ) : (
              filteredPlayers.map((player, pIdx) => {
                const banCnt = getPlayerBanCount(player);
                const copyId = `guid-${currentServer?.id || 'srv'}-${player.slotId}-${player.guid || pIdx}`;
                const cardKey = `${currentServer?.id || 'srv'}-${player.id || `${player.slotId}-${player.guid || player.name}`}-${pIdx}`;
                const risk = analyzePlayerRisk(player, bans, dossiers);
                const swipeDir = swipedPlayerKey?.key === cardKey ? swipedPlayerKey.dir : null;
                return (
                  <div
                    key={cardKey}
                    onTouchStart={(e) => {
                      if (e.touches.length === 1) {
                        swipeStartRef.current = {
                          key: cardKey,
                          x: e.touches[0].clientX,
                          y: e.touches[0].clientY,
                        };
                      }
                    }}
                    onTouchEnd={(e) => {
                      const start = swipeStartRef.current;
                      swipeStartRef.current = null;
                      if (!start || start.key !== cardKey || e.changedTouches.length !== 1) return;
                      const dx = e.changedTouches[0].clientX - start.x;
                      const dy = e.changedTouches[0].clientY - start.y;
                      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                        setSwipedPlayerKey({ key: cardKey, dir: dx < 0 ? 'left' : 'right' });
                        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
                          navigator.vibrate(15);
                        }
                      } else if (Math.abs(dx) < 12 && swipeDir) {
                        setSwipedPlayerKey(null);
                      }
                    }}
                    className={`arma-interactive-card rounded-2xl bg-slate-900 border p-3 space-y-2.5 transition-all ${
                      swipeDir === 'left'
                        ? 'border-rose-500/60 bg-rose-950/20'
                        : swipeDir === 'right'
                        ? 'border-sky-500/60 bg-sky-950/20'
                        : 'border-slate-800'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center flex-wrap gap-1.5">
                          <span className="text-[11px] font-mono text-amber-400 font-bold">
                            #{player.slotId}
                          </span>
                          <span className="font-bold text-sm text-white truncate">{player.name}</span>
                          {risk && (
                            <button
                              type="button"
                              onClick={() => onOpenPlayerInfo(player)}
                              className={`px-1.5 py-0.5 rounded text-[9px] font-mono font-extrabold border ${
                                risk.level === 'high'
                                  ? 'bg-rose-500/25 text-rose-200 border-rose-500/50'
                                  : risk.level === 'medium'
                                  ? 'bg-amber-500/20 text-amber-200 border-amber-500/45'
                                  : 'bg-sky-500/15 text-sky-200 border-sky-500/35'
                              }`}
                            >
                              📡 {risk.label}
                            </button>
                          )}
                        </div>
                        <div className="flex items-center gap-2 mt-1 text-[11px] font-mono text-slate-400">
                          <span>{player.ipAddress || '—'}</span>
                          <span>•</span>
                          <span className="text-emerald-400">{player.ping || 0} мс</span>
                          {banCnt > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold">
                              Банов: {banCnt}
                            </span>
                          )}
                        </div>
                      </div>
                      {player.guid && (
                        <button
                          type="button"
                          onClick={() => copyText(copyId, player.guid)}
                          className="p-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-400 active:text-amber-400 shrink-0"
                        >
                          {copiedKey === copyId ? (
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      )}
                    </div>

                    {swipeDir === 'left' ? (
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setSwipedPlayerKey(null);
                            onOpenPlayerKick(player);
                          }}
                          className="py-2.5 rounded-xl bg-amber-500 text-slate-950 text-xs font-extrabold flex items-center justify-center gap-1.5"
                        >
                          <UserX className="w-4 h-4" />
                          <span>Быстрый Кик</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSwipedPlayerKey(null);
                            onOpenPlayerBan(player);
                          }}
                          className="py-2.5 rounded-xl bg-rose-600 text-white text-xs font-extrabold flex items-center justify-center gap-1.5"
                        >
                          <Ban className="w-4 h-4" />
                          <span>Быстрый Бан</span>
                        </button>
                      </div>
                    ) : swipeDir === 'right' ? (
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setSwipedPlayerKey(null);
                            onOpenPlayerInfo(player);
                          }}
                          className="py-2.5 rounded-xl bg-indigo-500 text-white text-xs font-extrabold flex items-center justify-center gap-1.5"
                        >
                          <Info className="w-4 h-4" />
                          <span>Открыть Досье</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSwipedPlayerKey(null);
                            onOpenPlayerDm(player);
                          }}
                          className="py-2.5 rounded-xl bg-sky-500 text-slate-950 text-xs font-extrabold flex items-center justify-center gap-1.5"
                        >
                          <Mail className="w-4 h-4" />
                          <span>Написать ЛС</span>
                        </button>
                      </div>
                    ) : (
                      <div className="grid grid-cols-4 gap-1.5">
                        <button
                          type="button"
                          onClick={() => onOpenPlayerInfo(player)}
                          className="py-2 rounded-xl bg-indigo-500/15 active:bg-indigo-500/30 border border-indigo-500/30 text-indigo-300 text-xs font-bold flex items-center justify-center gap-1"
                        >
                          <Info className="w-3.5 h-3.5" />
                          <span>Инфо</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenPlayerDm(player)}
                          className="py-2 rounded-xl bg-sky-500/15 active:bg-sky-500/30 border border-sky-500/30 text-sky-300 text-xs font-bold flex items-center justify-center gap-1"
                        >
                          <Mail className="w-3.5 h-3.5" />
                          <span>ЛС</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenPlayerKick(player)}
                          className="py-2 rounded-xl bg-amber-500/15 active:bg-amber-500/30 border border-amber-500/30 text-amber-300 text-xs font-bold flex items-center justify-center gap-1"
                        >
                          <UserX className="w-3.5 h-3.5" />
                          <span>Кик</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenPlayerBan(player)}
                          className="py-2 rounded-xl bg-rose-500/15 active:bg-rose-500/30 border border-rose-500/30 text-rose-300 text-xs font-bold flex items-center justify-center gap-1"
                        >
                          <Ban className="w-3.5 h-3.5" />
                          <span>Бан</span>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {subScreen === null && tab === 'chat' && (
          <div className="flex flex-col h-full space-y-2">
            {/* Server Multi-Select Chips + Filter Toggle */}
            <div className="flex items-center gap-1.5 shrink-0">
              <div className="flex-1 flex items-center gap-1.5 overflow-x-auto pb-1">
                <button
                  type="button"
                  onClick={() => {
                    setChatServerMode('active');
                    setSelectedChatServerIds([]);
                  }}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 ${
                    chatServerMode === 'active'
                      ? 'bg-amber-500 text-slate-950 border-amber-400'
                      : 'bg-slate-900 text-slate-300 border-slate-800'
                  }`}
                >
                  Активный
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setChatServerMode('all');
                    setSelectedChatServerIds([]);
                  }}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 ${
                    chatServerMode === 'all'
                      ? 'bg-amber-500 text-slate-950 border-amber-400'
                      : 'bg-slate-900 text-slate-300 border-slate-800'
                  }`}
                >
                  Все ({servers.length})
                </button>
                {servers.map((srv) => {
                  const isPicked =
                    chatServerMode === 'custom' && selectedChatServerIds.includes(srv.id);
                  return (
                    <button
                      key={srv.id}
                      type="button"
                      onClick={() => toggleMobileChatServer(srv.id)}
                      className={`px-2.5 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 flex items-center gap-1 ${
                        isPicked
                          ? 'bg-emerald-500/25 text-emerald-200 border-emerald-400'
                          : 'bg-slate-900 text-slate-300 border-slate-800'
                      }`}
                    >
                      <span>{srv.name}</span>
                      <span className="text-[10px] opacity-80">{isPicked ? '✓' : '+'}</span>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                onClick={() => setChatFiltersOpen((v) => !v)}
                className={`p-2 rounded-xl border shrink-0 relative ${
                  chatFiltersOpen ||
                  disabledChatChannels.length > 0 ||
                  chatDatePreset !== 'all' ||
                  chatSearchQuery
                    ? 'bg-amber-500/20 border-amber-500/50 text-amber-300'
                    : 'bg-slate-900 border-slate-800 text-slate-300'
                }`}
                title="Фильтры чата (каналы, даты, поиск)"
              >
                <Filter className="w-4 h-4" />
                {disabledChatChannels.length > 0 && (
                  <span className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-amber-500 text-slate-950 text-[9px] font-extrabold flex items-center justify-center">
                    {disabledChatChannels.length}
                  </span>
                )}
              </button>
            </div>

            {/* Expandable Chat Filters Panel (Multi-Select Channels, Date Period, Custom Dates, Sort, Search, Visibility Filter) */}
            {chatFiltersOpen && (
              <div className="shrink-0 rounded-2xl bg-slate-900 border border-slate-800 p-2.5 space-y-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={chatSearchQuery}
                    onChange={(e) => setChatSearchQuery(e.target.value)}
                    placeholder="Поиск по архиву чата (текст / ник)..."
                    className="w-full pl-8 pr-2.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-amber-500"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {CHAT_CHANNELS.map((ch) => {
                    const chColor =
                      ch.themeKey && uiTheme?.[ch.themeKey]
                        ? String(uiTheme[ch.themeKey])
                        : ch.defaultColor;
                    const isAllBtn = ch.id === 'ALL';
                    const isEnabled = isAllBtn
                      ? disabledChatChannels.length === 0
                      : !disabledChatChannels.includes(ch.id);
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        onClick={() => toggleMobileChatChannel(ch.id)}
                        className={`px-2 py-1 rounded-lg text-[10.5px] font-bold whitespace-nowrap border flex items-center gap-1 transition-all ${
                          isAllBtn
                            ? isEnabled
                              ? 'bg-amber-500 text-slate-950 border-amber-400'
                              : 'bg-slate-950 text-slate-400 border-slate-800'
                            : isEnabled
                            ? 'bg-slate-950 border-slate-700'
                            : 'bg-slate-950/50 text-slate-500 border-slate-800/70 opacity-55 line-through'
                        }`}
                        style={
                          !isAllBtn && isEnabled && chColor
                            ? {
                                backgroundColor: hexToRgbaSafe(chColor, 0.16),
                                borderColor: hexToRgbaSafe(chColor, 0.5),
                                color: chColor,
                              }
                            : undefined
                        }
                      >
                        {chColor && (
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{ backgroundColor: isEnabled ? chColor : '#475569' }}
                          />
                        )}
                        <span>{ch.label}</span>
                        {!isAllBtn && (
                          <span className="text-[9.5px] font-extrabold">
                            {isEnabled ? '✓' : '×'}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
                <div className="flex items-center justify-between gap-1.5 flex-wrap">
                  <div className="flex items-center gap-1 overflow-x-auto">
                    {(
                      [
                        { id: 'all', label: 'Всё' },
                        { id: 'today', label: 'Сегодня' },
                        { id: 'yesterday', label: 'Вчера' },
                        { id: '3days', label: '3 дня' },
                        { id: '7days', label: '7 дней' },
                        { id: 'custom', label: 'Интервал' },
                      ] as const
                    ).map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => setChatDatePreset(p.id)}
                        className={`px-2 py-1 rounded-lg text-[10px] font-bold border whitespace-nowrap ${
                          chatDatePreset === p.id
                            ? 'bg-amber-500/20 text-amber-300 border-amber-500/50'
                            : 'bg-slate-950 text-slate-400 border-slate-800'
                        }`}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        setChatSortOrder((s) => (s === 'newest' ? 'oldest' : 'newest'))
                      }
                      className="px-2 py-1 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 text-[10px] font-bold"
                    >
                      {chatSortOrder === 'newest' ? '↓ Новые' : '↑ Старые'}
                    </button>
                    <button
                      type="button"
                      onClick={onOpenChatVisibilityFilter}
                      className="px-2 py-1 rounded-lg bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-[10px] font-bold"
                    >
                      Фильтр видимости
                    </button>
                  </div>
                </div>
                {chatDatePreset === 'custom' && (
                  <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                    <input
                      type="date"
                      value={chatCustomStartDate}
                      onChange={(e) => setChatCustomStartDate(e.target.value)}
                      className="px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-white"
                    />
                    <input
                      type="date"
                      value={chatCustomEndDate}
                      onChange={(e) => setChatCustomEndDate(e.target.value)}
                      className="px-2 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-white"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Chat Status Strip */}
            <div className="flex items-center justify-between text-[10px] text-slate-400 px-1 shrink-0">
              <span>
                Показано: <strong className="text-slate-200">{mergedChats.length}</strong>
                {dbChatTotal > mergedChats.length ? ` из ${dbChatTotal} в БД` : ''}
              </span>
              <button
                type="button"
                onClick={() => void loadChatsFromDb(false)}
                className="text-amber-400 font-bold"
              >
                {dbChatLoading ? 'Загрузка из БД...' : 'Обновить архив'}
              </button>
            </div>

            {/* Chat Feed */}
            <div className={`flex-1 min-h-0 overflow-y-auto space-y-2 pb-2 ${fontClass}`}>
              {dbChatLoading && mergedChats.length === 0 ? (
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                  Загрузка истории чата из MySQL...
                </div>
              ) : mergedChats.length === 0 ? (
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                  Сообщений по выбранному фильтру не найдено.
                </div>
              ) : (
                <>
                  {mergedChats.map((msg) => {
                    const wl = uiAnim.watchlistEnabled
                      ? findWatchlistMatch(msg.message, uiAnim.watchlistKeywords, currentUser.nickname)
                      : null;
                    const chVis = getMobileChannelVisual(msg.channel, uiTheme);
                    const srvBadge = resolveMobileChatServerBadge(msg, servers);
                    const tappablePlayerName = extractMobileChatPlayerName(msg);
                    return (
                    <div
                      key={msg.id}
                      className={`arma-chat-msg-animated rounded-xl border px-3 py-2 text-xs space-y-1 ${
                        wl ? 'bg-amber-500/15 border-amber-400/60' : ''
                      }`}
                      style={
                        wl
                          ? { borderLeftWidth: '3px', borderLeftColor: '#f59e0b' }
                          : {
                              backgroundColor: hexToRgbaSafe(chVis.color, 0.08),
                              borderColor: hexToRgbaSafe(chVis.color, 0.28),
                              borderLeftWidth: '3px',
                              borderLeftColor: chVis.color,
                            }
                      }
                    >
                      <div className="flex items-center justify-between gap-1.5 text-[10px] text-slate-400">
                        <div className="flex items-center gap-1 min-w-0 flex-wrap">
                          <span
                            className="px-1.5 py-0.5 rounded font-extrabold text-[9px] shrink-0 max-w-[140px] truncate"
                            style={{
                              backgroundColor: hexToRgbaSafe(srvBadge.color, 0.18),
                              color: srvBadge.color,
                              border: `1px solid ${hexToRgbaSafe(srvBadge.color, 0.42)}`,
                            }}
                            title={`Сервер: ${srvBadge.serverName}`}
                          >
                            {srvBadge.label}
                          </span>
                          <span
                            className="px-1.5 py-0.5 rounded uppercase font-extrabold text-[9px] shrink-0"
                            style={{
                              backgroundColor: hexToRgbaSafe(chVis.color, 0.2),
                              color: chVis.color,
                              border: `1px solid ${hexToRgbaSafe(chVis.color, 0.45)}`,
                            }}
                          >
                            {chVis.label}
                          </span>
                          {wl && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-200 font-extrabold text-[9px] shrink-0">
                              👁 {wl}
                            </span>
                          )}
                        </div>
                        <span className="font-mono shrink-0">
                          {formatMoscowChatMessageTime(msg.timestamp)}
                        </span>
                      </div>

                      <div className="text-slate-100 break-words whitespace-pre-wrap leading-snug">
                        {tappablePlayerName ? (
                          <button
                            type="button"
                            onClick={() => openChatPlayerActionMenu(msg)}
                            className="inline font-extrabold underline decoration-dotted underline-offset-2 active:opacity-70 mr-1.5 text-left"
                            style={{ color: chVis.color }}
                          >
                            {msg.senderName}:
                          </button>
                        ) : (
                          <span className="font-bold mr-1.5" style={{ color: chVis.color }}>
                            {msg.senderName}:
                          </span>
                        )}
                        <span>
                          {String(msg.message || '')
                            .replace(/\|\s*Ответ\s+RCON:\s*(?:Delivered\s*)+/gi, '| Статус: Доставлено')
                            .replace(/\bDelivered(?:\s+Delivered)+\b/gi, 'Доставлено')}
                        </span>
                      </div>
                    </div>
                    );
                  })}
                  {dbChatHasMore && (
                    <button
                      type="button"
                      disabled={dbChatLoading}
                      onClick={() => void loadChatsFromDb(true)}
                      className="w-full py-2.5 rounded-xl bg-slate-800 active:bg-slate-700 text-amber-300 text-xs font-bold flex items-center justify-center gap-1.5"
                    >
                      <ChevronDown className="w-4 h-4" />
                      <span>{dbChatLoading ? 'Загрузка...' : 'Загрузить более старые сообщения из БД'}</span>
                    </button>
                  )}
                </>
              )}
            </div>

            {/* Sticky Chat / RCON Composer (with 1-tap Team Quick Reply Chips) */}
            <form
              onSubmit={handleChatSubmit}
              className="shrink-0 bg-slate-900 border border-slate-800 rounded-2xl p-2 space-y-1.5"
            >
              {chatMode === 'say' && (quickTemplates?.chatReplies || []).length > 0 && (
                <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
                  {quickTemplates.chatReplies.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => setChatInput(tpl.text)}
                      className="px-2 py-1 rounded-lg bg-slate-950 active:bg-amber-500/25 border border-slate-800 text-[10px] font-bold text-amber-200 whitespace-nowrap shrink-0"
                    >
                      ⚡ {tpl.label}
                    </button>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setChatMode('say')}
                  className={`flex-1 py-1 rounded-lg text-[11px] font-bold ${
                    chatMode === 'say' ? 'bg-amber-500 text-slate-950' : 'bg-slate-950 text-slate-400'
                  }`}
                >
                  Сообщение в чат
                </button>
                <button
                  type="button"
                  onClick={() => setChatMode('rcon')}
                  className={`flex-1 py-1 rounded-lg text-[11px] font-bold flex items-center justify-center gap-1 ${
                    chatMode === 'rcon' ? 'bg-indigo-500 text-white' : 'bg-slate-950 text-slate-400'
                  }`}
                >
                  <Terminal className="w-3 h-3" />
                  <span>RCON команда</span>
                </button>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder={
                    chatMode === 'say'
                      ? `Написать на ${currentServer?.name || 'сервер'}...`
                      : 'Например: #missions или players'
                  }
                  className="flex-1 px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500"
                />
                <button
                  type="submit"
                  disabled={!chatInput.trim() || !currentServer || isSendingChat}
                  className="p-2.5 rounded-xl bg-amber-500 active:bg-amber-400 disabled:opacity-40 text-slate-950 font-bold shrink-0"
                >
                  <Send className="w-4 h-4" />
                </button>
              </div>
            </form>
          </div>
        )}

        {subScreen === null && tab === 'bans_dossiers' && (
          <div className="space-y-2.5 pb-4">
            <div className="grid grid-cols-2 gap-1.5 bg-slate-900 p-1 rounded-xl border border-slate-800">
              <button
                type="button"
                onClick={() => setBanSubTab('bans')}
                className={`py-2 rounded-lg text-xs font-bold ${
                  banSubTab === 'bans' ? 'bg-rose-500 text-white' : 'text-slate-400'
                }`}
              >
                Баны ({effectiveBans.length})
              </button>
              <button
                type="button"
                onClick={() => setBanSubTab('dossiers')}
                className={`py-2 rounded-lg text-xs font-bold ${
                  banSubTab === 'dossiers' ? 'bg-amber-500 text-slate-950' : 'text-slate-400'
                }`}
              >
                Досье ({Math.max(effectiveDossiers.length, dbDossiersTotal)})
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <div className="relative flex-1">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={banSearch}
                  onChange={(e) => setBanSearch(e.target.value)}
                  placeholder="Поиск по всей БД (ник, GUID, IP, причина)..."
                  className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500"
                />
              </div>
              {banSubTab === 'bans' && (
                <button
                  type="button"
                  onClick={() => setBanActiveOnly((v) => !v)}
                  className={`px-2.5 py-2.5 rounded-xl border text-[11px] font-bold shrink-0 ${
                    banActiveOnly
                      ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                      : 'bg-slate-900 text-slate-300 border-slate-800'
                  }`}
                >
                  {banActiveOnly ? 'Активные' : 'Все'}
                </button>
              )}
            </div>

            {banSubTab === 'bans' ? (
              dbBansLoading && effectiveBans.length === 0 ? (
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                  Загрузка банов из базы данных...
                </div>
              ) : effectiveBans.length === 0 ? (
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                  Банов по запросу не найдено.
                </div>
              ) : (
                <>
                  {effectiveBans.map((b) => (
                    <div
                      key={b.id}
                      className="rounded-2xl bg-slate-900 border border-slate-800 p-3 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-sm text-white truncate">{b.playerName}</span>
                        <span
                          className={`text-[10px] font-mono px-2 py-0.5 rounded shrink-0 ${
                            b.active !== false
                              ? 'bg-rose-500/20 text-rose-300'
                              : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          {b.active !== false ? b.duration : 'Снят'}
                        </span>
                      </div>
                      <div className="text-xs text-slate-300">{b.reason}</div>
                      <div className="flex items-center justify-between text-[11px] text-slate-400 pt-1">
                        <span className="truncate">Выдал: {b.bannedBy}</span>
                        {b.active !== false && (
                          <button
                            type="button"
                            onClick={() => onUnbanRecord(b)}
                            className="px-3 py-1 rounded-lg bg-emerald-500/20 active:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 font-bold shrink-0"
                          >
                            Разбанить
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {dbBansHasMore && (
                    <button
                      type="button"
                      disabled={dbBansLoading}
                      onClick={() => void loadBansFromDb(true)}
                      className="w-full py-2.5 rounded-xl bg-slate-800 text-amber-300 text-xs font-bold"
                    >
                      {dbBansLoading ? 'Загрузка...' : 'Загрузить ещё баны из БД'}
                    </button>
                  )}
                </>
              )
            ) : dbDossiersLoading && effectiveDossiers.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                Поиск досье в базе данных...
              </div>
            ) : effectiveDossiers.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                Игроки в базе досье не найдены.
              </div>
            ) : (
              <>
                {effectiveDossiers.map((d) => (
                  <button
                    key={d.playerGuid || d.id}
                    type="button"
                    onClick={() => onOpenDossierByGuid(d)}
                    className="w-full text-left rounded-2xl bg-slate-900 border border-slate-800 active:border-amber-500/60 p-3 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-sm text-white truncate">
                        {d.currentNickname}
                      </span>
                      {Number(d.totalBans || 0) > 0 && (
                        <span className="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-bold">
                          Банов: {d.totalBans}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] font-mono text-slate-400 truncate">
                      GUID: {d.playerGuid}
                    </div>
                    {Array.isArray(d.allNicknames) && d.allNicknames.length > 1 && (
                      <div className="text-[11px] text-slate-400 truncate">
                        Ники:{' '}
                        {d.allNicknames
                          .slice(0, 4)
                          .map((n: any) => (typeof n === 'string' ? n : n?.name || ''))
                          .filter(Boolean)
                          .join(', ')}
                      </div>
                    )}
                  </button>
                ))}
                {effectiveDossiers.length < dbDossiersTotal && (
                  <button
                    type="button"
                    disabled={dbDossiersLoading}
                    onClick={() => void loadDossiersFromDb(true)}
                    className="w-full py-2.5 rounded-xl bg-slate-800 text-amber-300 text-xs font-bold"
                  >
                    {dbDossiersLoading ? 'Загрузка...' : `Загрузить ещё (${effectiveDossiers.length} / ${dbDossiersTotal})`}
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {subScreen === null && tab === 'more' && (
          <div className="space-y-3 pb-4">
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 flex items-center justify-between">
              <div>
                <div className="font-bold text-sm text-white">{currentUser.nickname}</div>
                <div className="text-xs text-amber-400 uppercase font-mono">
                  {currentUser.role} • v{appVersion}
                </div>
              </div>
              <button
                type="button"
                onClick={onLogout}
                className="px-3 py-2 rounded-xl bg-rose-500/20 border border-rose-500/40 text-rose-300 text-xs font-bold flex items-center gap-1.5"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Выход</span>
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              {[
                { id: 'missions_control' as const, label: 'Карты, сценарии и RCON', icon: MapIcon, color: 'text-amber-400' },
                { id: 'team_ops' as const, label: 'Жалобы, смена, ивенты', icon: ShieldAlert, color: 'text-rose-400' },
                { id: 'moderation' as const, label: 'BattlEye модерация', icon: Shield, color: 'text-orange-400' },
                { id: 'schedule' as const, label: 'Автосообщения (CRUD)', icon: Clock, color: 'text-sky-400' },
                { id: 'forbidden_nicks' as const, label: 'Запрещённые ники', icon: AlertTriangle, color: 'text-rose-300' },
                { id: 'comments' as const, label: 'Заметки', icon: FileText, color: 'text-emerald-400' },
                { id: 'stats' as const, label: 'Статистика', icon: BarChart3, color: 'text-indigo-400' },
                { id: 'admin_chat' as const, label: 'Чат админов', icon: MessageSquare, color: 'text-purple-400' },
                { id: 'settings' as const, label: 'Вид, цвета, звуки', icon: Settings, color: 'text-cyan-400' },
                ...(isMasterAdmin || currentUser.canManageServers
                  ? [{ id: 'servers_admin' as const, label: 'Управление серверами', icon: Server, color: 'text-emerald-300' }]
                  : []),
                ...(isMasterAdmin
                  ? [{ id: 'master' as const, label: 'Мастер-Админ и Вебхуки', icon: Crown, color: 'text-amber-300' }]
                  : []),
              ].map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSubScreen(item.id)}
                    className="rounded-2xl bg-slate-900 active:bg-slate-800 border border-slate-800 p-4 flex flex-col items-start gap-2 text-left"
                  >
                    <Icon className={`w-5 h-5 ${item.color}`} />
                    <span className="text-xs font-bold text-white">{item.label}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={onOpenUpdateModal}
              className="w-full py-3 rounded-2xl bg-amber-500/15 border border-amber-500/40 text-xs font-bold text-amber-300 flex items-center justify-center gap-2"
            >
              <Download className="w-4 h-4" />
              <span>Обновить приложение (v{appVersion})</span>
            </button>
          </div>
        )}
      </main>

      {/* Fixed Thumb-Friendly Bottom Tab Bar (Safe-Area Aware) */}
      <nav className="pb-safe shrink-0 bg-slate-900/95 border-t border-slate-800 grid grid-cols-5 backdrop-blur-md">
        {(
          [
            { id: 'servers', label: 'Серверы', icon: Server },
            { id: 'players', label: 'Игроки', icon: Users },
            { id: 'chat', label: 'Чат', icon: MessageSquare },
            { id: 'bans_dossiers', label: 'Баны', icon: ShieldAlert },
            { id: 'more', label: 'Ещё', icon: Menu },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id && subScreen === null;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setSubScreen(null);
                setTab(item.id);
              }}
              className={`py-2.5 flex flex-col items-center justify-center gap-1 transition-colors ${
                active ? 'text-amber-400' : 'text-slate-400'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span className="text-[10px] font-bold leading-none">{item.label}</span>
            </button>
          );
        })}
      </nav>
      {/* Device PIN / Biometric Lock Overlay */}
      {isPinLocked && (
        <div className="fixed inset-0 z-[150] bg-slate-950/98 backdrop-blur-xl flex flex-col items-center justify-center p-6 space-y-6">
          <div className="text-center space-y-1.5">
            <div className="w-14 h-14 mx-auto rounded-2xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-center text-amber-400">
              <Fingerprint className="w-8 h-8" />
            </div>
            <div className="text-base font-extrabold text-white">Arma Commander заблокирован</div>
            <div className="text-xs text-slate-400">Введите 4-значный PIN-код устройства</div>
          </div>

          <div className="flex items-center gap-3">
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className={`w-4 h-4 rounded-full border-2 transition-all ${
                  pinEntry.length > idx
                    ? 'bg-amber-400 border-amber-400 scale-110'
                    : 'border-slate-700 bg-slate-900'
                }`}
              />
            ))}
          </div>

          {pinError && <div className="text-xs font-bold text-rose-400">{pinError}</div>}

          <div className="grid grid-cols-3 gap-3 w-full max-w-[240px]">
            {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => void handlePinDigit(d)}
                className="h-14 rounded-2xl bg-slate-900 active:bg-amber-500 active:text-slate-950 border border-slate-800 text-lg font-extrabold text-white"
              >
                {d}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setPinEntry('')}
              className="h-14 rounded-2xl bg-slate-950 border border-slate-800 text-xs font-bold text-slate-400"
            >
              Сброс
            </button>
            <button
              type="button"
              onClick={() => void handlePinDigit('0')}
              className="h-14 rounded-2xl bg-slate-900 active:bg-amber-500 active:text-slate-950 border border-slate-800 text-lg font-extrabold text-white"
            >
              0
            </button>
            <button
              type="button"
              onClick={() => setPinEntry((p) => p.slice(0, -1))}
              className="h-14 rounded-2xl bg-slate-950 border border-slate-800 text-xs font-bold text-slate-400"
            >
              ⌫
            </button>
          </div>
        </div>
      )}

      {/* Mobile Chat Player Action Sheet (opens on tap on player nickname in chat) */}
      {chatActionTarget && (
        <div
          className="fixed inset-0 z-[72] bg-black/75 backdrop-blur-sm flex items-end justify-center p-2"
          onClick={() => setChatActionTarget(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-3xl bg-slate-900 border border-slate-700 p-4 space-y-3 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-extrabold text-white truncate">
                    {chatActionTarget.playerName}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold border ${
                      chatActionTarget.onlinePlayer
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                        : 'bg-slate-800 text-slate-400 border-slate-700'
                    }`}
                  >
                    {chatActionTarget.onlinePlayer ? '● ОНЛАЙН' : 'ОФФЛАЙН'}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span
                    className="px-1.5 py-0.5 rounded text-[10px] font-bold"
                    style={{
                      backgroundColor: hexToRgbaSafe(chatActionTarget.serverColor, 0.18),
                      color: chatActionTarget.serverColor,
                      border: `1px solid ${hexToRgbaSafe(chatActionTarget.serverColor, 0.4)}`,
                    }}
                  >
                    {chatActionTarget.serverLabel}
                  </span>
                  {chatActionTarget.onlinePlayer?.ipAddress && (
                    <span className="text-[10px] font-mono text-slate-400">
                      {chatActionTarget.onlinePlayer.ipAddress}
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setChatActionTarget(null)}
                className="px-2.5 py-1 rounded-xl bg-slate-800 text-slate-300 text-xs font-bold"
              >
                Закрыть
              </button>
            </div>

            <div className="rounded-xl bg-slate-950/90 border border-slate-800 px-3 py-2 text-[11px] text-slate-300 line-clamp-2 break-words">
              {chatActionTarget.msg.message}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  const target = chatActionTarget;
                  setChatActionTarget(null);
                  if (onOpenChatPlayer) {
                    onOpenChatPlayer(target.msg);
                  } else if (target.onlinePlayer) {
                    onOpenPlayerInfo(target.onlinePlayer);
                  }
                }}
                className="col-span-2 py-2.5 px-3 rounded-xl bg-amber-500 text-slate-950 text-xs font-extrabold flex items-center justify-center gap-2"
              >
                <Info className="w-4 h-4" />
                <span>Карточка и досье (заметки, IP, баны)</span>
              </button>

              {chatActionTarget.onlinePlayer && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const p = chatActionTarget.onlinePlayer!;
                      setChatActionTarget(null);
                      onOpenPlayerDm(p);
                    }}
                    className="py-2.5 px-3 rounded-xl bg-sky-500/20 border border-sky-500/40 text-sky-200 text-xs font-bold flex items-center justify-center gap-1.5"
                  >
                    <Mail className="w-4 h-4" />
                    <span>Написать ЛС</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const p = chatActionTarget.onlinePlayer!;
                      setChatActionTarget(null);
                      onOpenPlayerKick(p);
                    }}
                    className="py-2.5 px-3 rounded-xl bg-orange-500/20 border border-orange-500/40 text-orange-200 text-xs font-bold flex items-center justify-center gap-1.5"
                  >
                    <UserX className="w-4 h-4" />
                    <span>Кик</span>
                  </button>
                </>
              )}

              <button
                type="button"
                onClick={() => {
                  const target = chatActionTarget;
                  setChatActionTarget(null);
                  if (target.onlinePlayer) {
                    onOpenPlayerBan(target.onlinePlayer);
                  } else if (onOpenChatPlayer) {
                    onOpenChatPlayer(target.msg);
                  }
                }}
                className="py-2.5 px-3 rounded-xl bg-rose-500/20 border border-rose-500/40 text-rose-200 text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <Ban className="w-4 h-4" />
                <span>{chatActionTarget.onlinePlayer ? 'Забанить' : 'Оффлайн-бан / Инфо'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  const nick = chatActionTarget.playerName;
                  setChatActionTarget(null);
                  void copyText(nick, 'chat-nick');
                }}
                className="py-2.5 px-3 rounded-xl bg-slate-800 border border-slate-700 text-slate-200 text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <Copy className="w-4 h-4" />
                <span>Копировать ник</span>
              </button>

              {chatActionTarget.serverId &&
                currentServer &&
                chatActionTarget.serverId !== currentServer.id && (
                  <button
                    type="button"
                    onClick={() => {
                      const sid = chatActionTarget.serverId;
                      const sname = chatActionTarget.serverName;
                      setChatActionTarget(null);
                      onSelectServer(sid);
                      onShowToast(`Активный сервер: ${sname}`);
                    }}
                    className="col-span-2 py-2 px-3 rounded-xl bg-slate-950 border border-slate-800 text-slate-300 text-xs font-bold flex items-center justify-center gap-1.5"
                  >
                    <Server className="w-3.5 h-3.5 text-amber-400" />
                    <span>Переключиться на {chatActionTarget.serverName}</span>
                  </button>
                )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
