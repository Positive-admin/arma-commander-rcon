import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { formatMoscowDateTime } from '../utils/moscowTime';
import {
  Activity,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BellRing,
  BookCopy,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  FileCode2,
  FileText,
  FolderSearch,
  GitBranch,
  HardDriveDownload,
  KeyRound,
  Link2,
  Loader2,
  MapPin,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Search,
  Send,
  Shield,
  ShieldCheck,
  Terminal,
  Trash2,
  Upload,
  Wrench,
  XCircle,
} from 'lucide-react';
import {
  createDefaultArmaSchedulerConfig,
  createDefaultDiscordWebhookConfig,
  type ArmaMissionEntry,
  type ArmaSchedulerConfig,
  type ArmaServerNodeConfig,
  type DiscordWebhookConfig,
  type FasterServerPreset,
} from '../types/node-protocol';
import {
  createDefaultModerationProfile,
  type BeFilterLogFileInfo,
  type ModerationTs3Config,
} from '../types/serverModeration';
import {
  exportArmaLauncherPresetHtml,
  parseArmaLauncherPresetHtml,
  type ParsedLauncherPresetMod,
} from '../services/serverCfgGenerator';
import type { ServerModItem } from './ModListTable';
import { getActiveAdminAuthHeaders } from '../services/clientServerConfig';

export interface FasterOperationsSuiteProps {
  mode: 'missions' | 'logs' | 'presets_steam' | 'automation';
  serverId: string;
  serverName: string;
  nodeId: string;
  installPath: string;
  modsPath?: string;
  profilesPath: string;
  bePath?: string;
  gameType: 'arma3' | 'arma2oa';
  port?: number;
  rconPort?: number;
  apiBaseUrl?: string;
  // Missions props
  missions: ArmaMissionEntry[];
  onChangeMissions: (next: ArmaMissionEntry[]) => void;
  onSaveConfig: () => Promise<void> | void;
  isSavingConfig?: boolean;
  // Steam Branch & Launcher Preset props
  steamBranch: 'public' | 'creatordlc' | 'profiling';
  steamBranchPassword: string;
  steamValidateFiles: boolean;
  onChangeSteamBranch: (next: {
    steamBranch: 'public' | 'creatordlc' | 'profiling';
    steamBranchPassword: string;
    steamValidateFiles: boolean;
  }) => void;
  onUpdateGameWithBranch: () => Promise<void> | void;
  isUpdatingGame?: boolean;
  currentLoadModsText: string;
  onApplyImportedMods: (modsText: string) => void;
  onAddServerModsText?: (modsText: string) => void;
  modsList: ServerModItem[];
  onRefreshMods: () => Promise<void>;
  // Local mods & Workshop linking / keys
  additionalModPaths?: string[];
  onChangeAdditionalModPaths?: (paths: string[]) => void;
  modLinkMode?: 'junction' | 'copy';
  onChangeModLinkMode?: (mode: 'junction' | 'copy') => void;
  cleanupUnusedKeys?: boolean;
  onChangeCleanupUnusedKeys?: (val: boolean) => void;
  // Automation & Discord
  scheduler?: ArmaSchedulerConfig;
  onChangeScheduler?: (next: ArmaSchedulerConfig) => void;
  discordWebhook?: DiscordWebhookConfig;
  onChangeDiscordWebhook?: (next: DiscordWebhookConfig) => void;
  // Presets / Clone props
  buildCurrentNodeConfigSnapshot: () => ArmaServerNodeConfig;
  onApplyPresetSnapshot: (cfg: ArmaServerNodeConfig) => void;
}

interface ScannedNodeMission {
  template: string;
  fileName: string;
  map: string;
  sizeBytes: number;
  updatedAt: string;
}

interface ScannedRptFile {
  name: string;
  fullPath: string;
  sizeBytes: number;
  updatedAt: string;
}

interface ScannedCrashDumpFile {
  name: string;
  fullPath: string;
  ext: string;
  sizeBytes: number;
  updatedAt: string;
}

interface ScannedLocalModItem {
  name: string;
  folderName: string;
  fullPath: string;
  sourceDir: string;
  source: 'workshop' | 'local';
  workshopId?: string;
  hasBikey: boolean;
  sizeBytes: number;
}

interface InspectedWorkshopItem {
  workshopId: string;
  folderName: string;
  fullPath: string;
  sizeBytes: number;
  timeUpdated: number;
  needsUpdate: boolean;
  existsOnDisk: boolean;
}

interface CollectionModItem {
  workshopId: string;
  title: string;
  folderName: string;
}

interface NodeDiagnosticsData {
  nodeId: string;
  platform: string;
  arch: string;
  cpuModel: string;
  cpuThreads: number;
  totalRamGb: number;
  freeDiskGb: number | null;
  steamCmdPath: string;
  steamCmdExists: boolean;
  installPathExists: boolean;
  modsPathExists: boolean;
  vcRedistInstalled: boolean | null;
  directXInstalled: boolean | null;
  firewallRulesFound: number;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const ServerOperationsSuite: React.FC<FasterOperationsSuiteProps> = ({
  mode,
  serverId,
  serverName,
  nodeId,
  installPath,
  modsPath = '',
  profilesPath,
  bePath = 'battleye',
  gameType,
  port = 2302,
  rconPort = 0,
  apiBaseUrl = '',
  missions,
  onChangeMissions,
  onSaveConfig,
  isSavingConfig = false,
  steamBranch,
  steamBranchPassword,
  steamValidateFiles,
  onChangeSteamBranch,
  onUpdateGameWithBranch,
  isUpdatingGame = false,
  currentLoadModsText,
  onApplyImportedMods,
  onAddServerModsText,
  modsList,
  onRefreshMods,
  additionalModPaths = [],
  onChangeAdditionalModPaths,
  modLinkMode = 'junction',
  onChangeModLinkMode,
  cleanupUnusedKeys = false,
  onChangeCleanupUnusedKeys,
  scheduler: schedulerProp,
  onChangeScheduler,
  discordWebhook: discordProp,
  onChangeDiscordWebhook,
  buildCurrentNodeConfigSnapshot,
  onApplyPresetSnapshot,
}) => {
  const scheduler = schedulerProp ?? createDefaultArmaSchedulerConfig();
  const discordWebhook = discordProp ?? createDefaultDiscordWebhookConfig();

  // === 1. MISSIONS STATE ===
  const [scannedMissions, setScannedMissions] = useState<ScannedNodeMission[]>([]);
  const [isScanningMissions, setIsScanningMissions] = useState(false);
  const [missionMsg, setMissionMsg] = useState<string | null>(null);
  const [newMissionTemplate, setNewMissionTemplate] = useState('');
  const [newMissionDifficulty, setNewMissionDifficulty] =
    useState<ArmaMissionEntry['difficulty']>('Regular');
  const [editingParamsMissionId, setEditingParamsMissionId] = useState<string | null>(null);

  // === 2. RPT LOGS & CRASH DUMPS STATE ===
  const [rptFiles, setRptFiles] = useState<ScannedRptFile[]>([]);
  const [selectedRptPath, setSelectedRptPath] = useState('');
  const [rptContent, setRptContent] = useState('');
  const [rptFilter, setRptFilter] = useState<'all' | 'error' | 'warning' | 'be'>('all');
  const [rptSearch, setRptSearch] = useState('');
  const [isLoadingLogs, setIsLoadingLogs] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [liveTailEnabled, setLiveTailEnabled] = useState(false);
  const [crashDumps, setCrashDumps] = useState<ScannedCrashDumpFile[]>([]);
  const [isScanningDumps, setIsScanningDumps] = useState(false);
  const [downloadingDumpPath, setDownloadingDumpPath] = useState<string | null>(null);

  // === 3. STEAMCMD CONSOLE, 2FA, WORKSHOPS, LOCAL MODS & PRESETS STATE ===
  const [parsedLauncherPreset, setParsedLauncherPreset] = useState<{
    presetName: string;
    mods: ParsedLauncherPresetMod[];
  } | null>(null);
  const [isImportingPreset, setIsImportingPreset] = useState(false);
  const [presetFeedback, setPresetFeedback] = useState<string | null>(null);
  const [presets, setPresets] = useState<FasterServerPreset[]>([]);
  const [newPresetName, setNewPresetName] = useState('');
  const [newPresetDesc, setNewPresetDesc] = useState('');
  const [isSavingPreset, setIsSavingPreset] = useState(false);

  // Live SteamCMD + Steam Guard 2FA
  const [steamCmdLogs, setSteamCmdLogs] = useState<string[]>([]);
  const [guardPrompt, setGuardPrompt] = useState<{
    guardType: string;
    prompt: string;
    timestamp: string;
  } | null>(null);
  const [steamGuardCode, setSteamGuardCode] = useState('');
  const [isSendingGuard, setIsSendingGuard] = useState(false);
  const [autoPollSteamCmd, setAutoPollSteamCmd] = useState(false);

  // Workshop Collection Importer
  const [collectionInput, setCollectionInput] = useState('');
  const [isLoadingCollection, setIsLoadingCollection] = useState(false);
  const [collectionResult, setCollectionResult] = useState<{
    collectionId: string;
    title: string;
    mods: CollectionModItem[];
  } | null>(null);

  // Local Mod Scanner & ACF Cache & Bikey Sync
  const [localModsScanned, setLocalModsScanned] = useState<ScannedLocalModItem[]>([]);
  const [isScanningLocalMods, setIsScanningLocalMods] = useState(false);
  const [isSyncingKeys, setIsSyncingKeys] = useState(false);
  const [acfItems, setAcfItems] = useState<InspectedWorkshopItem[]>([]);
  const [isInspectingWorkshop, setIsInspectingWorkshop] = useState(false);
  const [purgingModId, setPurgingModId] = useState<string | null>(null);

  // === 2.1. BATTLEYE FILTER LOGS (BattlEye FILTERS VIEWER) ===
  const [beFilterFiles, setBeFilterFiles] = useState<BeFilterLogFileInfo[]>([]);
  const [selectedBeFilterPath, setSelectedBeFilterPath] = useState('');
  const [beFilterContent, setBeFilterContent] = useState('');
  const [beFilterSearch, setBeFilterSearch] = useState('');
  const [isScanningBeFilters, setIsScanningBeFilters] = useState(false);
  const [isLoadingBeFilterFile, setIsLoadingBeFilterFile] = useState(false);
  const [beFilterError, setBeFilterError] = useState<string | null>(null);

  // === 4. AUTOMATION, DIAGNOSTICS, DISCORD & BattlEye TS3 STATE ===
  const [diagnostics, setDiagnostics] = useState<NodeDiagnosticsData | null>(null);
  const [isCheckingDiagnostics, setIsCheckingDiagnostics] = useState(false);
  const [isConfiguringFirewall, setIsConfiguringFirewall] = useState(false);
  const [isTestingDiscord, setIsTestingDiscord] = useState(false);
  const [ts3Config, setTs3Config] = useState<ModerationTs3Config>(() => createDefaultModerationProfile().ts3);
  const [isSavingTs3, setIsSavingTs3] = useState(false);
  const [isTestingTs3, setIsTestingTs3] = useState(false);
  const [automationFeedback, setAutomationFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  const loadPresets = useCallback(async () => {
    try {
      const resp = await fetch(`${apiBaseUrl}/api/faster/presets`, {
        headers: getActiveAdminAuthHeaders(),
      });
      if (!resp.ok) return;
      const json = await resp.json();
      if (json?.success && Array.isArray(json.data)) {
        setPresets(json.data);
      }
    } catch {
      // ignore
    }
  }, [apiBaseUrl]);

  const loadSteamCmdLogs = useCallback(async () => {
    if (!nodeId.trim()) return;
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/nodes/${encodeURIComponent(nodeId.trim())}/steamcmd-logs`,
        { headers: getActiveAdminAuthHeaders() }
      );
      if (!resp.ok) return;
      const json = await resp.json();
      if (json?.success && json.data) {
        const rawLogs = Array.isArray(json.data.logs)
          ? json.data.logs
          : Array.isArray(json.data.lines)
          ? json.data.lines
          : null;
        if (rawLogs) {
          setSteamCmdLogs(rawLogs);
        }
        setGuardPrompt(json.data.guardRequired ?? null);
      }
    } catch {
      // ignore
    }
  }, [apiBaseUrl, nodeId]);

  const loadTs3Config = useCallback(async () => {
    try {
      const resp = await fetch(`${apiBaseUrl}/api/moderation/config`, {
        headers: getActiveAdminAuthHeaders(),
      });
      if (!resp.ok) return;
      const json = await resp.json();
      if (json?.success && json?.config?.global?.ts3) {
        setTs3Config({ ...createDefaultModerationProfile().ts3, ...json.config.global.ts3 });
      }
    } catch {
      // ignore offline
    }
  }, [apiBaseUrl]);

  useEffect(() => {
    if (mode === 'presets_steam') {
      void loadPresets();
      void loadSteamCmdLogs();
    } else if (mode === 'automation') {
      void loadTs3Config();
    }
  }, [mode, loadPresets, loadSteamCmdLogs, loadTs3Config]);

  // Автополлинг консоли SteamCMD во время обновления или при активной галочке
  useEffect(() => {
    if (mode !== 'presets_steam') return;
    if (!isUpdatingGame && !autoPollSteamCmd && !guardPrompt) return;
    const timer = setInterval(() => {
      void loadSteamCmdLogs();
    }, 2000);
    return () => clearInterval(timer);
  }, [mode, isUpdatingGame, autoPollSteamCmd, guardPrompt, loadSteamCmdLogs]);

  // Live Auto-Tail для выбранного RPT-лога
  const fetchRptLogContent = useCallback(
    async (filePath: string, silent = false) => {
      if (!filePath) return;
      if (!silent) {
        setSelectedRptPath(filePath);
        setIsLoadingLogs(true);
      }
      setLogsError(null);
      try {
        const resp = await fetch(
          `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/logs`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
            body: JSON.stringify({ nodeId, filePath, tailLines: 600 }),
          }
        );
        const json = await resp.json();
        if (json?.success && typeof json?.data?.content === 'string') {
          setRptContent(json.data.content);
        } else if (!silent) {
          setLogsError(json?.message || 'Не удалось прочитать файл лога.');
        }
      } catch (err: any) {
        if (!silent) {
          setLogsError(err instanceof Error ? err.message : 'Сетевая ошибка при чтении файла.');
        }
      } finally {
        if (!silent) setIsLoadingLogs(false);
      }
    },
    [apiBaseUrl, nodeId, serverId]
  );

  useEffect(() => {
    if (mode !== 'logs' || !liveTailEnabled || !selectedRptPath) return;
    const timer = setInterval(() => {
      void fetchRptLogContent(selectedRptPath, true);
    }, 2500);
    return () => clearInterval(timer);
  }, [mode, liveTailEnabled, selectedRptPath, fetchRptLogContent]);

  // ---------- MISSIONS HANDLERS ----------
  const handleScanMissions = async () => {
    setIsScanningMissions(true);
    setMissionMsg(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/scan-missions`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ nodeId, installPath }),
        }
      );
      const json = await resp.json();
      setMissionMsg(json?.message || null);
      if (json?.success && Array.isArray(json?.data?.missions)) {
        setScannedMissions(json.data.missions);
      }
    } catch (err: any) {
      setMissionMsg(err instanceof Error ? err.message : 'Ошибка сканирования mpmissions.');
    } finally {
      setIsScanningMissions(false);
    }
  };

  const addMissionToRotation = (
    template: string,
    difficulty: ArmaMissionEntry['difficulty'] = 'Regular'
  ) => {
    const clean = template.trim();
    if (!clean) return;
    if (missions.some((m) => m.template === clean)) return;
    onChangeMissions([
      ...missions,
      {
        id: `m_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        template: clean,
        difficulty,
        enabled: true,
        params: [],
      },
    ]);
  };

  const moveMission = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= missions.length) return;
    const copy = [...missions];
    const [removed] = copy.splice(idx, 1);
    copy.splice(target, 0, removed);
    onChangeMissions(copy);
  };

  // ---------- LOGS & CRASH DUMPS HANDLERS ----------
  const handleScanRptLogs = async () => {
    setIsLoadingLogs(true);
    setLogsError(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/logs`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ nodeId, installPath, profilesPath }),
        }
      );
      const json = await resp.json();
      if (json?.success && Array.isArray(json?.data?.files)) {
        setRptFiles(json.data.files);
        if (json.data.files.length > 0 && !selectedRptPath) {
          void fetchRptLogContent(json.data.files[0].fullPath);
        }
      } else {
        setLogsError(json?.message || 'Не удалось получить список RPT-логов.');
      }
    } catch (err: any) {
      setLogsError(err instanceof Error ? err.message : 'Сетевая ошибка чтения логов.');
    } finally {
      setIsLoadingLogs(false);
    }
  };

  const handleDeleteLogFile = async (filePath: string) => {
    setLogsError(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/logs/delete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ nodeId, filePath }),
        }
      );
      const json = await resp.json();
      if (json?.success) {
        setRptFiles((prev) => prev.filter((f) => f.fullPath !== filePath));
        setCrashDumps((prev) => prev.filter((f) => f.fullPath !== filePath));
        if (selectedRptPath === filePath) {
          setSelectedRptPath('');
          setRptContent('');
          setLiveTailEnabled(false);
        }
      } else {
        setLogsError(json?.message || 'Не удалось удалить файл лога.');
      }
    } catch (err: any) {
      setLogsError(err instanceof Error ? err.message : 'Сетевая ошибка при удалении файла.');
    }
  };

  const handleScanCrashDumps = async () => {
    setIsScanningDumps(true);
    setLogsError(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/crash-dumps`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ nodeId, installPath, profilesPath }),
        }
      );
      const json = await resp.json();
      if (json?.success && Array.isArray(json?.data?.files)) {
        setCrashDumps(json.data.files);
      } else {
        setLogsError(json?.message || 'Не удалось просканировать краш-дампы.');
      }
    } catch (err: any) {
      setLogsError(err instanceof Error ? err.message : 'Ошибка сканирования краш-дампов.');
    } finally {
      setIsScanningDumps(false);
    }
  };

  const handleDownloadCrashDump = async (dump: ScannedCrashDumpFile) => {
    setDownloadingDumpPath(dump.fullPath);
    setLogsError(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/crash-dumps`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ nodeId, installPath, profilesPath, filePath: dump.fullPath }),
        }
      );
      const json = await resp.json();
      if (json?.success && json?.data?.contentBase64) {
        const binary = atob(json.data.contentBase64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
          bytes[i] = binary.charCodeAt(i);
        }
        const blob = new Blob([bytes], { type: 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = json.data.fileName || dump.name;
        a.click();
        URL.revokeObjectURL(url);
      } else {
        setLogsError(json?.message || 'Не удалось скачать краш-дамп с ноды.');
      }
    } catch (err: any) {
      setLogsError(err instanceof Error ? err.message : 'Ошибка скачивания краш-дампа.');
    } finally {
      setDownloadingDumpPath(null);
    }
  };

  const filteredRptLines = useMemo(() => {
    if (!rptContent) return [];
    const lines = rptContent.split(/\r?\n/);
    return lines.filter((line) => {
      if (rptFilter === 'error' && !/error|exception|fatal|crash|missing/i.test(line)) {
        return false;
      }
      if (rptFilter === 'warning' && !/warning|warn|deprecated/i.test(line)) {
        return false;
      }
      if (rptFilter === 'be' && !/battleye|rcon|kick|ban/i.test(line)) {
        return false;
      }
      if (rptSearch.trim() && !line.toLowerCase().includes(rptSearch.trim().toLowerCase())) {
        return false;
      }
      return true;
    });
  }, [rptContent, rptFilter, rptSearch]);

  // ---------- BATTLEYE FILTER LOGS HANDLERS ----------
  const handleScanBeFilters = async () => {
    setIsScanningBeFilters(true);
    setBeFilterError(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/moderation/scan-be-filters/${encodeURIComponent(serverId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ nodeId, installPath, profilesPath, bePath }),
        }
      );
      const json = await resp.json();
      if (json?.success && Array.isArray(json?.data?.files)) {
        setBeFilterFiles(json.data.files);
        if (json.data.files.length > 0 && !selectedBeFilterPath) {
          void handleReadBeFilterFile(json.data.files[0].fullPath);
        }
      } else {
        setBeFilterError(json?.message || 'Не удалось получить файлы фильтров BattlEye.');
      }
    } catch (err: any) {
      setBeFilterError(
        err instanceof Error ? err.message : 'Сетевая ошибка сканирования BattlEye.'
      );
    } finally {
      setIsScanningBeFilters(false);
    }
  };

  const handleReadBeFilterFile = async (filePath: string) => {
    if (!filePath) return;
    setSelectedBeFilterPath(filePath);
    setIsLoadingBeFilterFile(true);
    setBeFilterError(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/moderation/scan-be-filters/${encodeURIComponent(serverId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ nodeId, installPath, profilesPath, bePath, filePath, tailLines: 800 }),
        }
      );
      const json = await resp.json();
      if (json?.success && typeof json?.data?.content === 'string') {
        setBeFilterContent(json.data.content);
      } else {
        setBeFilterError(json?.message || 'Не удалось прочитать лог-файл BattlEye.');
      }
    } catch (err: any) {
      setBeFilterError(err instanceof Error ? err.message : 'Ошибка чтения файла BattlEye.');
    } finally {
      setIsLoadingBeFilterFile(false);
    }
  };

  const filteredBeFilterLines = useMemo(() => {
    if (!beFilterContent) return [];
    const lines = beFilterContent.split(/\r?\n/);
    const q = beFilterSearch.trim().toLowerCase();
    if (!q) return lines;
    return lines.filter((l) => l.toLowerCase().includes(q));
  }, [beFilterContent, beFilterSearch]);

  // ---------- STEAM GUARD 2FA & COLLECTION & LOCAL MODS & ACF CACHE ----------
  const handleSubmitSteamGuard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!steamGuardCode.trim() || !nodeId.trim()) return;
    setIsSendingGuard(true);
    setPresetFeedback(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/nodes/${encodeURIComponent(nodeId.trim())}/steam-guard`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ code: steamGuardCode.trim() }),
        }
      );
      const json = await resp.json();
      setPresetFeedback(json?.message || 'Код Steam Guard отправлен.');
      if (json?.success) {
        setSteamGuardCode('');
        setGuardPrompt(null);
        await loadSteamCmdLogs();
      }
    } catch (err: any) {
      setPresetFeedback(err instanceof Error ? err.message : 'Ошибка отправки Steam Guard кода.');
    } finally {
      setIsSendingGuard(false);
    }
  };

  const handleLoadWorkshopCollection = async () => {
    if (!collectionInput.trim()) return;
    setIsLoadingCollection(true);
    setPresetFeedback(null);
    try {
      const resp = await fetch(`${apiBaseUrl}/api/workshop/collection`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
        body: JSON.stringify({ collectionUrl: collectionInput.trim() }),
      });
      const json = await resp.json();
      if (json?.success && json?.data) {
        setCollectionResult(json.data);
        setPresetFeedback(json.message);
      } else {
        setPresetFeedback(json?.message || 'Не удалось загрузить коллекцию Steam Workshop.');
      }
    } catch (err: any) {
      setPresetFeedback(err instanceof Error ? err.message : 'Ошибка загрузки коллекции.');
    } finally {
      setIsLoadingCollection(false);
    }
  };

  const handleApplyCollectionMods = async () => {
    if (!collectionResult || collectionResult.mods.length === 0) return;
    setIsImportingPreset(true);
    try {
      const folderNames = collectionResult.mods.map((m) => m.folderName);
      const existing = currentLoadModsText
        .split(/[\n,;]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      const merged = Array.from(new Set([...existing, ...folderNames]));
      onApplyImportedMods(merged.join('; '));

      for (const m of collectionResult.mods) {
        await fetch(`${apiBaseUrl}/api/mods`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({
            id: m.workshopId,
            name: m.folderName,
            modType: 'workshop',
            workshopId: m.workshopId,
          }),
        }).catch(() => {});
      }
      await onRefreshMods();
      setPresetFeedback(
        `Коллекция «${collectionResult.title}» (${collectionResult.mods.length} модов) добавлена в -mod= и мониторинг Workshop.`
      );
    } finally {
      setIsImportingPreset(false);
    }
  };

  const handleScanLocalMods = async () => {
    setIsScanningLocalMods(true);
    setPresetFeedback(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/scan-local-mods`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ nodeId, installPath, modsPath, additionalModPaths }),
        }
      );
      const json = await resp.json();
      if (json?.success && Array.isArray(json?.data?.mods)) {
        setLocalModsScanned(json.data.mods);
        setPresetFeedback(json.message);
      } else {
        setPresetFeedback(json?.message || 'Не удалось просканировать локальные моды на ноде.');
      }
    } catch (err: any) {
      setPresetFeedback(err instanceof Error ? err.message : 'Ошибка сканирования локальных модов.');
    } finally {
      setIsScanningLocalMods(false);
    }
  };

  const appendModToken = (token: string, target: 'client' | 'server') => {
    if (target === 'client') {
      const existing = currentLoadModsText
        .split(/[\n,;]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      const merged = Array.from(new Set([...existing, token]));
      onApplyImportedMods(merged.join('; '));
      setPresetFeedback(`Мод ${token} добавлен в параметр запуска -mod=.`);
    } else if (onAddServerModsText) {
      onAddServerModsText(token);
      setPresetFeedback(`Мод ${token} добавлен в -serverMod=.`);
    }
  };

  const handleRegisterScannedMod = async (mod: ScannedLocalModItem) => {
    await fetch(`${apiBaseUrl}/api/mods`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
      body: JSON.stringify({
        id: mod.workshopId || mod.folderName,
        name: mod.folderName,
        modType: mod.source,
        workshopId: mod.workshopId || '',
      }),
    }).catch(() => {});
    await onRefreshMods();
    setPresetFeedback(`Мод ${mod.folderName} добавлен в таблицу мониторинга.`);
  };

  const handleSyncKeysStrict = async () => {
    setIsSyncingKeys(true);
    setPresetFeedback(null);
    try {
      const activeMods = currentLoadModsText
        .split(/[\n,;]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/keys/sync`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({
            nodeId,
            installPath,
            modsPath,
            mods: activeMods,
            cleanupUnused: cleanupUnusedKeys,
          }),
        }
      );
      const json = await resp.json();
      setPresetFeedback(json?.message || 'Синхронизация ключей .bikey завершена.');
    } catch (err: any) {
      setPresetFeedback(err instanceof Error ? err.message : 'Ошибка синхронизации ключей.');
    } finally {
      setIsSyncingKeys(false);
    }
  };

  const handleInspectWorkshop = async () => {
    setIsInspectingWorkshop(true);
    setPresetFeedback(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/workshop/inspect`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ nodeId, installPath, modsPath }),
        }
      );
      const json = await resp.json();
      if (json?.success && Array.isArray(json?.data?.items)) {
        setAcfItems(json.data.items);
        setPresetFeedback(json.message);
      } else {
        setPresetFeedback(json?.message || 'Ошибка чтения кеша Workshop.');
      }
    } catch (err: any) {
      setPresetFeedback(err instanceof Error ? err.message : 'Ошибка инспекции Workshop.');
    } finally {
      setIsInspectingWorkshop(false);
    }
  };

  const handlePurgeWorkshopMod = async (item: InspectedWorkshopItem) => {
    setPurgingModId(item.workshopId);
    setPresetFeedback(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/workshop/purge`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({
            nodeId,
            installPath,
            modsPath,
            workshopId: item.workshopId,
            folderName: item.folderName,
          }),
        }
      );
      const json = await resp.json();
      setPresetFeedback(json?.message || 'Кеш мода очищен.');
      if (json?.success) {
        setAcfItems((prev) => prev.filter((x) => x.workshopId !== item.workshopId));
      }
    } finally {
      setPurgingModId(null);
    }
  };

  // ---------- LAUNCHER .HTML PRESET HANDLERS ----------
  const handleHtmlFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      const parsed = parseArmaLauncherPresetHtml(text);
      setParsedLauncherPreset(parsed);
      setPresetFeedback(
        `Прочитан пресет «${parsed.presetName}»: найдено модов Workshop — ${parsed.mods.length}.`
      );
    };
    reader.readAsText(file, 'utf-8');
    e.target.value = '';
  };

  const handleApplyImportedLauncherMods = async () => {
    if (!parsedLauncherPreset || parsedLauncherPreset.mods.length === 0) return;
    setIsImportingPreset(true);
    setPresetFeedback(null);
    try {
      const folderNames = parsedLauncherPreset.mods.map((m) => m.folderName);
      const existing = currentLoadModsText
        .split(/[\n,;]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      const merged = Array.from(new Set([...existing, ...folderNames]));
      onApplyImportedMods(merged.join('; '));

      for (const mod of parsedLauncherPreset.mods) {
        await fetch(`${apiBaseUrl}/api/mods`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({
            id: mod.workshopId,
            name: mod.folderName,
            modType: 'workshop',
            workshopId: mod.workshopId,
          }),
        }).catch(() => {});
      }
      await onRefreshMods();
      setPresetFeedback(
        `Импортировано ${parsedLauncherPreset.mods.length} модов в список -mod= и в мониторинг Workshop.`
      );
    } finally {
      setIsImportingPreset(false);
    }
  };

  const handleExportHtmlPreset = () => {
    const html = exportArmaLauncherPresetHtml(serverName || 'Arma3Server', modsList);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(serverName || 'arma3_preset').replace(/[^a-zA-Z0-9_-]/g, '_')}.html`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ---------- SERVER PROFILE PRESETS CRUD ----------
  const handleSaveServerPreset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPresetName.trim()) return;
    setIsSavingPreset(true);
    try {
      const resp = await fetch(`${apiBaseUrl}/api/faster/presets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
        body: JSON.stringify({
          name: newPresetName.trim(),
          description: newPresetDesc.trim(),
          gameType,
          nodeConfig: buildCurrentNodeConfigSnapshot(),
        }),
      });
      const json = await resp.json();
      if (json?.success) {
        setNewPresetName('');
        setNewPresetDesc('');
        setPresetFeedback(`Профиль FASTER «${json.data?.name}» сохранен на диск.`);
        await loadPresets();
      }
    } finally {
      setIsSavingPreset(false);
    }
  };

  const handleDeletePreset = async (presetId: string) => {
    await fetch(`${apiBaseUrl}/api/faster/presets/${encodeURIComponent(presetId)}`, {
      method: 'DELETE',
      headers: getActiveAdminAuthHeaders(),
    });
    await loadPresets();
  };

  // ---------- AUTOMATION, DIAGNOSTICS & FIREWALL ----------
  const handleRunDiagnostics = async () => {
    if (!nodeId.trim()) return;
    setIsCheckingDiagnostics(true);
    setAutomationFeedback(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/nodes/${encodeURIComponent(nodeId.trim())}/diagnostics`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ installPath, modsPath }),
        }
      );
      const json = await resp.json();
      if (json?.success && json?.data) {
        setDiagnostics(json.data);
        setAutomationFeedback({ ok: true, message: json.message || 'Диагностика завершена.' });
      } else {
        setAutomationFeedback({
          ok: false,
          message: json?.message || 'Нода недоступна для диагностики.',
        });
      }
    } catch (err: any) {
      setAutomationFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Ошибка диагностики.',
      });
    } finally {
      setIsCheckingDiagnostics(false);
    }
  };

  const handleConfigureFirewall = async () => {
    if (!nodeId.trim()) return;
    setIsConfiguringFirewall(true);
    setAutomationFeedback(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/nodes/${encodeURIComponent(nodeId.trim())}/firewall`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({ serverId, port, ...(rconPort > 0 ? { rconPort } : {}) }),
        }
      );
      const json = await resp.json();
      setAutomationFeedback({
        ok: Boolean(resp.ok && json?.success),
        message: json?.message || 'Правила Windows Firewall обновлены.',
      });
      if (json?.success) {
        void handleRunDiagnostics();
      }
    } catch (err: any) {
      setAutomationFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Ошибка настройки Firewall.',
      });
    } finally {
      setIsConfiguringFirewall(false);
    }
  };

  const handleTestDiscord = async () => {
    if (!discordWebhook.webhookUrl.trim()) {
      setAutomationFeedback({ ok: false, message: 'Укажите URL Discord Webhook.' });
      return;
    }
    setIsTestingDiscord(true);
    setAutomationFeedback(null);
    try {
      const resp = await fetch(
        `${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/test-discord`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
          body: JSON.stringify({
            webhookUrl: discordWebhook.webhookUrl.trim(),
            serverName,
          }),
        }
      );
      const json = await resp.json();
      setAutomationFeedback({
        ok: Boolean(resp.ok && json?.success),
        message: json?.message || 'Запрос в Discord выполнен.',
      });
    } catch (err: any) {
      setAutomationFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Ошибка отправки в Discord.',
      });
    } finally {
      setIsTestingDiscord(false);
    }
  };

  const handleSaveTs3Config = async () => {
    setIsSavingTs3(true);
    setAutomationFeedback(null);
    try {
      const resp = await fetch(`${apiBaseUrl}/api/moderation/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
        body: JSON.stringify({
          config: { global: { ts3: ts3Config } },
          updatedBy: 'NodeAutomationPanel',
        }),
      });
      const json = await resp.json();
      setAutomationFeedback({
        ok: Boolean(resp.ok && json?.success),
        message: json?.success
          ? 'Настройки TeamSpeak 3 ServerQuery сохранены на сервере.'
          : json?.error || 'Ошибка сохранения настроек TS3.',
      });
    } catch (err: any) {
      setAutomationFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Сетевая ошибка сохранения TS3.',
      });
    } finally {
      setIsSavingTs3(false);
    }
  };

  const handleTestTs3 = async () => {
    if (!ts3Config.host.trim()) {
      setAutomationFeedback({ ok: false, message: 'Укажите Host TeamSpeak 3 ServerQuery.' });
      return;
    }
    setIsTestingTs3(true);
    setAutomationFeedback(null);
    try {
      const resp = await fetch(`${apiBaseUrl}/api/moderation/test-ts3`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
        body: JSON.stringify({ ts3: ts3Config }),
      });
      const json = await resp.json();
      setAutomationFeedback({
        ok: Boolean(resp.ok && json?.success),
        message: json?.log || json?.message || 'Тест подключения TS3 выполнен.',
      });
    } catch (err: any) {
      setAutomationFeedback({
        ok: false,
        message: err instanceof Error ? err.message : 'Ошибка подключения к TeamSpeak 3.',
      });
    } finally {
      setIsTestingTs3(false);
    }
  };

  // =========================================================================
  // RENDER MODE 1: MISSIONS ROTATION & PBO SCANNER
  // =========================================================================
  if (mode === 'missions') {
    return (
      <div className="space-y-4">
        <div className="rounded-xl bg-slate-950 border border-slate-800 p-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-bold text-white flex items-center space-x-1.5">
              <MapPin className="w-4 h-4 text-emerald-400" />
              <span>Менеджер миссий (class Missions)</span>
            </div>
            <p className="text-[11px] text-slate-400">
              Сканируйте папку mpmissions на ноде и формируйте ротацию миссий и class Params для server.cfg.
            </p>
          </div>
          <div className="flex items-center space-x-2">
            <button
              type="button"
              disabled={isScanningMissions}
              onClick={() => void handleScanMissions()}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {isScanningMissions ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FolderSearch className="w-3.5 h-3.5" />
              )}
              <span>Сканировать mpmissions на ноде</span>
            </button>
            <button
              type="button"
              disabled={isSavingConfig}
              onClick={() => void onSaveConfig()}
              className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
            >
              {isSavingConfig ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              <span>Сохранить ротацию</span>
            </button>
          </div>
        </div>

        {missionMsg && (
          <div className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300">
            {missionMsg}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {/* Левая колонка: Доступные PBO на ноде + ручное добавление */}
          <div className="rounded-xl bg-slate-950 border border-slate-800 p-3 space-y-3">
            <div className="text-xs font-semibold text-slate-200">
              Доступные миссии на ноде ({scannedMissions.length})
            </div>

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={newMissionTemplate}
                onChange={(e) => setNewMissionTemplate(e.target.value)}
                placeholder="Template (напр. Antistasi_Altis.Altis)"
                className="flex-1 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono"
              />
              <select
                value={newMissionDifficulty}
                onChange={(e) =>
                  setNewMissionDifficulty(e.target.value as ArmaMissionEntry['difficulty'])
                }
                className="px-2 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
              >
                <option value="Recruit">Recruit</option>
                <option value="Regular">Regular</option>
                <option value="Veteran">Veteran</option>
                <option value="Custom">Custom</option>
              </select>
              <button
                type="button"
                onClick={() => {
                  addMissionToRotation(newMissionTemplate, newMissionDifficulty);
                  setNewMissionTemplate('');
                }}
                className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-emerald-200 text-xs font-semibold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Добавить</span>
              </button>
            </div>

            <div className="max-h-72 overflow-y-auto space-y-1.5">
              {scannedMissions.length === 0 ? (
                <div className="text-[11px] text-slate-500 py-4 text-center">
                  Нажмите «Сканировать mpmissions на ноде» или добавьте template миссии вручную.
                </div>
              ) : (
                scannedMissions.map((m) => (
                  <div
                    key={m.template}
                    className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-white truncate">{m.template}</div>
                      <div className="text-[10px] text-slate-400">
                        Карта: {m.map} • {formatBytes(m.sizeBytes)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => addMissionToRotation(m.template, newMissionDifficulty)}
                      className="px-2 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-[11px] shrink-0 cursor-pointer"
                    >
                      + В цикл
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Правая колонка: Активная ротация class Missions */}
          <div className="rounded-xl bg-slate-950 border border-slate-800 p-3 space-y-2.5">
            <div className="text-xs font-semibold text-slate-200">
              Активный цикл ротации (`class Missions`: {missions.filter((m) => m.enabled).length})
            </div>
            <div className="max-h-80 overflow-y-auto space-y-2">
              {missions.length === 0 ? (
                <div className="text-[11px] text-slate-500 py-6 text-center">
                  Список миссий пуст — выберите миссии слева.
                </div>
              ) : (
                missions.map((entry, idx) => (
                  <div
                    key={entry.id}
                    className={`rounded-lg border p-2.5 space-y-2 ${
                      entry.enabled
                        ? 'bg-slate-900 border-emerald-500/30'
                        : 'bg-slate-900/40 border-slate-800 opacity-70'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <label className="inline-flex items-center space-x-2 min-w-0 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={entry.enabled}
                          onChange={(e) => {
                            const next = missions.map((x) =>
                              x.id === entry.id ? { ...x, enabled: e.target.checked } : x
                            );
                            onChangeMissions(next);
                          }}
                        />
                        <span className="font-mono text-xs text-white truncate">
                          {idx + 1}. {entry.template}
                        </span>
                      </label>

                      <div className="flex items-center space-x-1 shrink-0">
                        <select
                          value={entry.difficulty}
                          onChange={(e) => {
                            const next = missions.map((x) =>
                              x.id === entry.id
                                ? { ...x, difficulty: e.target.value as ArmaMissionEntry['difficulty'] }
                                : x
                            );
                            onChangeMissions(next);
                          }}
                          className="px-1.5 py-0.5 rounded bg-slate-950 border border-slate-700 text-[11px] text-slate-200"
                        >
                          <option value="Recruit">Recruit</option>
                          <option value="Regular">Regular</option>
                          <option value="Veteran">Veteran</option>
                          <option value="Custom">Custom</option>
                        </select>
                        <button
                          type="button"
                          onClick={() => moveMission(idx, -1)}
                          className="p-1 rounded hover:bg-slate-800 text-slate-400 cursor-pointer"
                          title="Вверх"
                        >
                          <ArrowUp className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveMission(idx, 1)}
                          className="p-1 rounded hover:bg-slate-800 text-slate-400 cursor-pointer"
                          title="Вниз"
                        >
                          <ArrowDown className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setEditingParamsMissionId(
                              editingParamsMissionId === entry.id ? null : entry.id
                            )
                          }
                          className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-amber-300 cursor-pointer"
                        >
                          Params ({entry.params.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => onChangeMissions(missions.filter((x) => x.id !== entry.id))}
                          className="p-1 rounded hover:bg-rose-500/20 text-rose-400 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>

                    {editingParamsMissionId === entry.id && (
                      <div className="pt-1.5 border-t border-slate-800 space-y-1.5">
                        <div className="flex items-center justify-between text-[10px] text-slate-400">
                          <span>Параметры `class Params`:</span>
                          <button
                            type="button"
                            onClick={() => {
                              const next = missions.map((x) =>
                                x.id === entry.id
                                  ? { ...x, params: [...x.params, { key: '', value: '' }] }
                                  : x
                              );
                              onChangeMissions(next);
                            }}
                            className="text-emerald-300 hover:underline cursor-pointer"
                          >
                            + Добавить параметр
                          </button>
                        </div>
                        {entry.params.map((p, pIdx) => (
                          <div key={pIdx} className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={p.key}
                              onChange={(e) => {
                                const next = missions.map((x) =>
                                  x.id === entry.id
                                    ? {
                                        ...x,
                                        params: x.params.map((it, i) =>
                                          i === pIdx ? { ...it, key: e.target.value } : it
                                        ),
                                      }
                                    : x
                                );
                                onChangeMissions(next);
                              }}
                              placeholder="Имя параметра"
                              className="flex-1 px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] font-mono text-white"
                            />
                            <input
                              type="text"
                              value={p.value}
                              onChange={(e) => {
                                const next = missions.map((x) =>
                                  x.id === entry.id
                                    ? {
                                        ...x,
                                        params: x.params.map((it, i) =>
                                          i === pIdx ? { ...it, value: e.target.value } : it
                                        ),
                                      }
                                    : x
                                );
                                onChangeMissions(next);
                              }}
                              placeholder="Значение"
                              className="w-28 px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] font-mono text-amber-300"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                const next = missions.map((x) =>
                                  x.id === entry.id
                                    ? { ...x, params: x.params.filter((_, i) => i !== pIdx) }
                                    : x
                                );
                                onChangeMissions(next);
                              }}
                              className="text-rose-400 p-1 cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // RENDER MODE 2: RPT LOGS VIEWER + LIVE TAIL + CRASH DUMPS
  // =========================================================================
  if (mode === 'logs') {
    return (
      <div className="space-y-4">
        <div className="rounded-xl bg-slate-950 border border-slate-800 p-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-bold text-white flex items-center space-x-1.5">
              <FileText className="w-4 h-4 text-sky-400" />
              <span>RPT-логи, Live Auto-Tail и краш-дампы</span>
            </div>
            <p className="text-[11px] text-slate-400">
              Чтение актуальных `.rpt`, `.log` и `.mdmp`/`.bidmp` файлов с удаленной ноды из `{profilesPath}`.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={liveTailEnabled}
                onChange={(e) => setLiveTailEnabled(e.target.checked)}
              />
              <span className={liveTailEnabled ? 'text-emerald-300 font-semibold' : ''}>
                Live Auto-Tail (2.5с)
              </span>
            </label>
            <button
              type="button"
              disabled={isLoadingLogs}
              onClick={() => void handleScanRptLogs()}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingLogs ? 'animate-spin' : ''}`} />
              <span>Сканировать RPT-файлы</span>
            </button>
          </div>
        </div>

        {logsError && (
          <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-300">
            {logsError}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          <div className="rounded-xl bg-slate-950 border border-slate-800 p-2.5 space-y-1.5 max-h-80 overflow-y-auto">
            <div className="text-[11px] font-semibold text-slate-400 px-1">
              Файлы на ноде ({rptFiles.length})
            </div>
            {rptFiles.length === 0 ? (
              <div className="text-[11px] text-slate-500 py-6 text-center">
                Нажмите «Сканировать RPT-файлы».
              </div>
            ) : (
              rptFiles.map((f) => (
                <div
                  key={f.fullPath}
                  className={`flex items-start justify-between gap-1.5 px-2.5 py-2 rounded-lg text-xs border ${
                    selectedRptPath === f.fullPath
                      ? 'bg-sky-500/15 border-sky-500/50 text-sky-200'
                      : 'bg-slate-900 border-slate-800 text-slate-300 hover:bg-slate-800'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void fetchRptLogContent(f.fullPath)}
                    className="flex-1 text-left min-w-0 cursor-pointer"
                  >
                    <div className="font-mono truncate">{f.name}</div>
                    <div className="text-[10px] text-slate-400 flex justify-between mt-0.5">
                      <span>{formatBytes(f.sizeBytes)}</span>
                      <span>{formatMoscowDateTime(f.updatedAt, { withMskSuffix: true })}</span>
                    </div>
                  </button>
                  <button
                    type="button"
                    title="Удалить файл лога с ноды"
                    onClick={() => void handleDeleteLogFile(f.fullPath)}
                    className="p-1 rounded hover:bg-rose-500/20 text-rose-400 shrink-0 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>

          <div className="lg:col-span-2 rounded-xl bg-slate-950 border border-slate-800 p-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center space-x-1">
                {(
                  [
                    { id: 'all', label: 'Все' },
                    { id: 'error', label: 'Ошибки' },
                    { id: 'warning', label: 'Предупреждения' },
                    { id: 'be', label: 'BattlEye' },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setRptFilter(f.id)}
                    className={`px-2 py-1 rounded text-[11px] font-semibold cursor-pointer ${
                      rptFilter === f.id
                        ? 'bg-amber-500 text-black'
                        : 'bg-slate-900 text-slate-300 border border-slate-800'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <div className="relative flex-1 min-w-[160px] max-w-xs">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2" />
                <input
                  type="text"
                  value={rptSearch}
                  onChange={(e) => setRptSearch(e.target.value)}
                  placeholder="Поиск в логе..."
                  className="w-full pl-8 pr-2.5 py-1 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>

            <pre className="h-72 overflow-auto rounded-lg bg-slate-900 p-2.5 text-[11px] font-mono text-slate-200 whitespace-pre-wrap">
              {filteredRptLines.length > 0
                ? filteredRptLines.join('\n')
                : 'Лог пуст или файл еще не выбран.'}
            </pre>
          </div>
        </div>

        {/* Сбор и скачивание краш-дампов (.mdmp / .bidmp / .rpt) */}
        <div className="rounded-xl bg-slate-950 border border-rose-500/30 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-bold text-white flex items-center space-x-1.5">
                <AlertTriangle className="w-4 h-4 text-rose-400" />
                <span>Краш-дампы и отчеты о сбоях (.mdmp / .bidmp / .rpt)</span>
              </div>
              <p className="text-[11px] text-slate-400">
                Поиск бинарных дампов падений arma3server на ноде с возможностью скачивания (до 8 МБ) или очистки.
              </p>
            </div>
            <button
              type="button"
              disabled={isScanningDumps}
              onClick={() => void handleScanCrashDumps()}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {isScanningDumps ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <HardDriveDownload className="w-3.5 h-3.5" />
              )}
              <span>Сканировать краш-дампы</span>
            </button>
          </div>

          {crashDumps.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2 max-h-56 overflow-y-auto">
              {crashDumps.map((d) => (
                <div
                  key={d.fullPath}
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-white truncate">{d.name}</div>
                    <div className="text-[10px] text-slate-400">
                      {d.ext} • {formatBytes(d.sizeBytes)} • {formatMoscowDateTime(d.updatedAt, { withMskSuffix: true })}
                    </div>
                  </div>
                  <div className="flex items-center space-x-1 shrink-0">
                    <button
                      type="button"
                      disabled={downloadingDumpPath === d.fullPath}
                      onClick={() => void handleDownloadCrashDump(d)}
                      className="inline-flex items-center space-x-1 px-2 py-1 rounded bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                    >
                      {downloadingDumpPath === d.fullPath ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Download className="w-3 h-3" />
                      )}
                      <span>Скачать</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteLogFile(d.fullPath)}
                      className="p-1 rounded hover:bg-rose-500/20 text-rose-400 cursor-pointer"
                      title="Удалить дамп"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Фильтры и баны BattlEye (scripts.log, remoteexec.log, bans.txt и др. из BattlEye) */}
        <div className="rounded-xl bg-slate-950 border border-amber-500/30 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-bold text-white flex items-center space-x-1.5">
                <Shield className="w-4 h-4 text-amber-400" />
                <span>Логи фильтров BattlEye (scripts.log, remoteexec.log, createvehicle.log, bans.txt)</span>
              </div>
              <p className="text-[11px] text-slate-400">
                Чтение сработок фильтров BE и локального списка банов из `{bePath || 'battleye'}` на удаленной ноде.
              </p>
            </div>
            <button
              type="button"
              disabled={isScanningBeFilters}
              onClick={() => void handleScanBeFilters()}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {isScanningBeFilters ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FolderSearch className="w-3.5 h-3.5" />
              )}
              <span>Сканировать фильтры BE</span>
            </button>
          </div>

          {beFilterError && (
            <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-300">
              {beFilterError}
            </div>
          )}

          {beFilterFiles.length > 0 && (
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
              <div className="rounded-lg bg-slate-900 border border-slate-800 p-2 space-y-1 max-h-64 overflow-y-auto">
                {beFilterFiles.map((bf) => (
                  <button
                    key={bf.fullPath}
                    type="button"
                    onClick={() => void handleReadBeFilterFile(bf.fullPath)}
                    className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs border cursor-pointer ${
                      selectedBeFilterPath === bf.fullPath
                        ? 'bg-amber-500/15 border-amber-500/50 text-amber-200'
                        : 'bg-slate-950 border-slate-800 text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    <div className="font-mono font-semibold truncate">{bf.name}</div>
                    <div className="text-[10px] text-slate-400 flex justify-between mt-0.5">
                      <span>{formatBytes(bf.sizeBytes)}</span>
                      <span>{formatMoscowDateTime(bf.updatedAt, { withMskSuffix: true })}</span>
                    </div>
                  </button>
                ))}
              </div>
              <div className="lg:col-span-2 rounded-lg bg-slate-900 border border-slate-800 p-2 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2" />
                    <input
                      type="text"
                      value={beFilterSearch}
                      onChange={(e) => setBeFilterSearch(e.target.value)}
                      placeholder="Фильтр по GUID, скрипту, игроку..."
                      className="w-full pl-8 pr-2.5 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white"
                    />
                  </div>
                  {isLoadingBeFilterFile && (
                    <Loader2 className="w-4 h-4 text-amber-400 animate-spin shrink-0" />
                  )}
                </div>
                <pre className="h-56 overflow-auto rounded bg-slate-950 p-2 text-[11px] font-mono text-amber-100/90 whitespace-pre-wrap">
                  {filteredBeFilterLines.length > 0
                    ? filteredBeFilterLines.join('\n')
                    : 'Файл пуст или ещё не выбран.'}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // RENDER MODE 4: AUTOMATION (SCHEDULER, SCRIPTS, BattlEye, DISCORD, OS DIAGNOSTICS)
  // =========================================================================
  if (mode === 'automation') {
    const updateSched = (patch: Partial<ArmaSchedulerConfig>) => {
      onChangeScheduler?.({ ...scheduler, ...patch });
    };
    const updateDiscord = (patch: Partial<DiscordWebhookConfig>) => {
      onChangeDiscordWebhook?.({ ...discordWebhook, ...patch });
    };

    return (
      <div className="space-y-4">
        <div className="rounded-xl bg-slate-950 border border-slate-800 p-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-xs font-bold text-white flex items-center space-x-1.5">
              <Clock className="w-4 h-4 text-amber-400" />
              <span>Автоматизация, планировщик рестартов, Discord и диагностика ноды</span>
            </div>
            <p className="text-[11px] text-slate-400">
              Плановые рестарты с RCON-предупреждениями, скрипты до/после запуска, уведомления Discord и проверка среды Windows.
            </p>
          </div>
          <button
            type="button"
            disabled={isSavingConfig}
            onClick={() => void onSaveConfig()}
            className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            {isSavingConfig ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            <span>Сохранить автоматизацию</span>
          </button>
        </div>

        {automationFeedback && (
          <div
            className={`px-3 py-2 rounded-xl text-xs border ${
              automationFeedback.ok
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
            }`}
          >
            {automationFeedback.message}
          </div>
        )}

        {/* 1. Планировщик рестартов + RCON предупреждения + Хуки + BattlEye */}
        <div className="rounded-xl bg-slate-950 border border-amber-500/30 p-3.5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-xs font-bold text-white flex items-center space-x-2">
              <Clock className="w-4 h-4 text-amber-400" />
              <span>Планировщик авто-рестартов и RCON-оповещений</span>
            </div>
            <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={scheduler.enabled}
                onChange={(e) => updateSched({ enabled: e.target.checked })}
              />
              <span className="font-semibold">Включить планировщик</span>
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">Режим расписания</label>
              <select
                value={scheduler.mode}
                onChange={(e) => updateSched({ mode: e.target.value as 'times' | 'interval' })}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
              >
                <option value="times">По точному времени (ЧЧ:ММ МСК)</option>
                <option value="interval">Каждые N часов</option>
              </select>
            </div>

            {scheduler.mode === 'times' ? (
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Время рестарта (ЧЧ:ММ МСК через запятую)
                </label>
                <input
                  type="text"
                  value={scheduler.cronTimes.join(', ')}
                  onChange={(e) =>
                    updateSched({
                      cronTimes: e.target.value
                        .split(/[,\s;]+/)
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                  placeholder="04:00, 16:00"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                />
              </div>
            ) : (
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Интервал (часов)
                </label>
                <input
                  type="number"
                  min={1}
                  max={72}
                  value={scheduler.intervalHours}
                  onChange={(e) =>
                    updateSched({ intervalHours: Math.max(1, Number(e.target.value) || 6) })
                  }
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                />
              </div>
            )}

            <div>
              <label className="block text-[11px] text-slate-400 mb-1">
                Ступенчатые RCON-предупреждения (за мин.)
              </label>
              <input
                type="text"
                value={scheduler.warnMinutes.join(', ')}
                onChange={(e) =>
                  updateSched({
                    warnMinutes: e.target.value
                      .split(/[,\s;]+/)
                      .map((n) => Number(n.trim()))
                      .filter((n) => Number.isFinite(n) && n > 0),
                  })
                }
                placeholder="15, 5, 1"
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] text-slate-400 mb-1">
              Шаблон RCON-сообщения (`{'{minutes}'}` заменится на число минут)
            </label>
            <input
              type="text"
              value={scheduler.warnMessageTemplate}
              onChange={(e) => updateSched({ warnMessageTemplate: e.target.value })}
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
            />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1 border-t border-slate-800/80">
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">
                Pre-Start скрипт на ноде (выполняется до старта сервера)
              </label>
              <input
                type="text"
                value={scheduler.preStartScript}
                onChange={(e) => updateSched({ preStartScript: e.target.value })}
                placeholder="C:\Scripts\pre_backup.bat"
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">
                Post-Stop скрипт на ноде (выполняется после остановки)
              </label>
              <input
                type="text"
                value={scheduler.postStopScript}
                onChange={(e) => updateSched({ postStopScript: e.target.value })}
                placeholder="C:\Scripts\archive_rpt.bat"
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1 border-t border-slate-800/80">
            <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={scheduler.autoModEnabled}
                onChange={(e) => updateSched({ autoModEnabled: e.target.checked })}
              />
              <span>Запускать внешний модуль модерации вместе с сервером</span>
            </label>
            <input
              type="text"
              value={scheduler.autoModPath}
              onChange={(e) => updateSched({ autoModPath: e.target.value })}
              placeholder="C:\Arma\ServerModeration\watchdog.exe"
              className="flex-1 min-w-[220px] px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
            />
          </div>
        </div>

        {/* 2. Discord Webhook интеграция */}
        <div className="rounded-xl bg-slate-950 border border-indigo-500/30 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center space-x-2">
              <BellRing className="w-4 h-4 text-indigo-400" />
              <span className="text-xs font-bold text-white">Уведомления Discord Webhook</span>
            </div>
            <div className="flex items-center space-x-3">
              <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={discordWebhook.enabled}
                  onChange={(e) => updateDiscord({ enabled: e.target.checked })}
                />
                <span>Включить Discord</span>
              </label>
              <button
                type="button"
                disabled={isTestingDiscord}
                onClick={() => void handleTestDiscord()}
                className="inline-flex items-center space-x-1.5 px-3 py-1 rounded-lg bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-500/40 text-indigo-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                {isTestingDiscord ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                <span>Тест Webhook</span>
              </button>
            </div>
          </div>

          <input
            type="url"
            value={discordWebhook.webhookUrl}
            onChange={(e) => updateDiscord({ webhookUrl: e.target.value })}
            placeholder="https://discord.com/api/webhooks/..."
            className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
          />

          <div className="flex flex-wrap gap-4 text-xs text-slate-300">
            <label className="inline-flex items-center space-x-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={discordWebhook.notifyCrash}
                onChange={(e) => updateDiscord({ notifyCrash: e.target.checked })}
              />
              <span>Краши сервера</span>
            </label>
            <label className="inline-flex items-center space-x-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={discordWebhook.notifyRestart}
                onChange={(e) => updateDiscord({ notifyRestart: e.target.checked })}
              />
              <span>Плановые рестарты</span>
            </label>
            <label className="inline-flex items-center space-x-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={discordWebhook.notifyModUpdates}
                onChange={(e) => updateDiscord({ notifyModUpdates: e.target.checked })}
              />
              <span>Обновления модов Workshop</span>
            </label>
            <label className="inline-flex items-center space-x-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={discordWebhook.notifyStartStop}
                onChange={(e) => updateDiscord({ notifyStartStop: e.target.checked })}
              />
              <span>Старт / Остановка</span>
            </label>
          </div>
        </div>

        {/* 2.5. TeamSpeak 3 ServerQuery (BattlEye Ts3) */}
        <div className="rounded-xl bg-slate-950 border border-cyan-500/30 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center space-x-2">
              <Radio className="w-4 h-4 text-cyan-400" />
              <div>
                <span className="text-xs font-bold text-white">
                  Уведомления TeamSpeak 3 ServerQuery
                </span>
                <p className="text-[11px] text-slate-400">
                  TCP-оповещения в канал TS3 о срабатываниях модерации, рестартах и падениях сервера.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={ts3Config.enabled}
                  onChange={(e) => setTs3Config((prev) => ({ ...prev, enabled: e.target.checked }))}
                />
                <span>Включить TS3</span>
              </label>
              <button
                type="button"
                disabled={isTestingTs3}
                onClick={() => void handleTestTs3()}
                className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                {isTestingTs3 ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Send className="w-3.5 h-3.5" />
                )}
                <span>Тест TS3</span>
              </button>
              <button
                type="button"
                disabled={isSavingTs3}
                onClick={() => void handleSaveTs3Config()}
                className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isSavingTs3 ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Save className="w-3.5 h-3.5" />
                )}
                <span>Сохранить TS3</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-6 gap-2.5">
            <div className="md:col-span-2">
              <label className="block text-[11px] text-slate-400 mb-1">Host / IP TS3</label>
              <input
                type="text"
                value={ts3Config.host}
                onChange={(e) => setTs3Config((prev) => ({ ...prev, host: e.target.value }))}
                placeholder="127.0.0.1"
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">Query Port</label>
              <input
                type="number"
                value={ts3Config.queryPort}
                onChange={(e) =>
                  setTs3Config((prev) => ({
                    ...prev,
                    queryPort: Math.max(1, Number(e.target.value) || 10011),
                  }))
                }
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">Virtual Server ID</label>
              <input
                type="number"
                value={ts3Config.virtualServerId}
                onChange={(e) =>
                  setTs3Config((prev) => ({
                    ...prev,
                    virtualServerId: Math.max(1, Number(e.target.value) || 1),
                  }))
                }
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">Channel ID (0=GM)</label>
              <input
                type="text"
                value={ts3Config.channelId}
                onChange={(e) =>
                  setTs3Config((prev) => ({
                    ...prev,
                    channelId: e.target.value.replace(/[^\d]/g, ''),
                  }))
                }
                placeholder="0"
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">Никнейм бота</label>
              <input
                type="text"
                value={ts3Config.nickname}
                onChange={(e) => setTs3Config((prev) => ({ ...prev, nickname: e.target.value }))}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">ServerQuery Login</label>
              <input
                type="text"
                value={ts3Config.username}
                onChange={(e) => setTs3Config((prev) => ({ ...prev, username: e.target.value }))}
                placeholder={(ts3Config as any).hasCredentials ? 'Сохранён на сервере (оставьте пустым)' : 'serveradmin'}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[11px] text-slate-400 mb-1">ServerQuery Password</label>
              <input
                type="password"
                value={ts3Config.password}
                onChange={(e) => setTs3Config((prev) => ({ ...prev, password: e.target.value }))}
                placeholder={(ts3Config as any).hasCredentials ? 'Сохранён на сервере (оставьте пустым)' : '••••••••'}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-4 text-xs text-slate-300">
            <label className="inline-flex items-center space-x-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={ts3Config.notifyModeration}
                onChange={(e) =>
                  setTs3Config((prev) => ({ ...prev, notifyModeration: e.target.checked }))
                }
              />
              <span>Кики / Баны сервера</span>
            </label>
            <label className="inline-flex items-center space-x-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={ts3Config.notifyCrash}
                onChange={(e) =>
                  setTs3Config((prev) => ({ ...prev, notifyCrash: e.target.checked }))
                }
              />
              <span>Падения процесса сервера</span>
            </label>
            <label className="inline-flex items-center space-x-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={ts3Config.notifyRestart}
                onChange={(e) =>
                  setTs3Config((prev) => ({ ...prev, notifyRestart: e.target.checked }))
                }
              />
              <span>Плановые рестарты</span>
            </label>
            <label className="inline-flex items-center space-x-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={ts3Config.notifyBans}
                onChange={(e) =>
                  setTs3Config((prev) => ({ ...prev, notifyBans: e.target.checked }))
                }
              />
              <span>Баны админами</span>
            </label>
          </div>
        </div>

        {/* 3. Диагностика среды ноды и Windows Firewall */}
        <div className="rounded-xl bg-slate-950 border border-emerald-500/30 p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-bold text-white flex items-center space-x-1.5">
                <Wrench className="w-4 h-4 text-emerald-400" />
                <span>Диагностика среды узла и Windows Firewall</span>
              </div>
              <p className="text-[11px] text-slate-400">
                Проверка SteamCMD, Visual C++ Redistributable, DirectX, диска и открытие UDP-портов {port}–{port + 4}{rconPort > 0 ? `, ${rconPort}` : ' и RCON-порта (на сервере)'}.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isCheckingDiagnostics}
                onClick={() => void handleRunDiagnostics()}
                className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                {isCheckingDiagnostics ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Activity className="w-3.5 h-3.5" />
                )}
                <span>Проверить среду ноды</span>
              </button>
              <button
                type="button"
                disabled={isConfiguringFirewall}
                onClick={() => void handleConfigureFirewall()}
                className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                {isConfiguringFirewall ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ShieldCheck className="w-3.5 h-3.5" />
                )}
                <span>Открыть порты в Windows Firewall</span>
              </button>
            </div>
          </div>

          {diagnostics && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-xs">
              <div className="rounded-lg bg-slate-900 border border-slate-800 p-2.5 space-y-1">
                <div className="text-[11px] text-slate-400 flex items-center space-x-1">
                  <Cpu className="w-3.5 h-3.5 text-amber-400" />
                  <span>Железо и ОС ({diagnostics.platform}/{diagnostics.arch})</span>
                </div>
                <div className="font-mono text-white text-[11px] truncate">{diagnostics.cpuModel}</div>
                <div className="text-[11px] text-slate-300">
                  Потоки: <span className="font-bold text-amber-300">{diagnostics.cpuThreads}</span> • RAM:{' '}
                  <span className="font-bold text-sky-300">{diagnostics.totalRamGb} GB</span> • Диск:{' '}
                  <span className="font-bold text-emerald-300">
                    {diagnostics.freeDiskGb !== null ? `${diagnostics.freeDiskGb} GB свободно` : '—'}
                  </span>
                </div>
              </div>

              <div className="rounded-lg bg-slate-900 border border-slate-800 p-2.5 space-y-1 text-[11px]">
                <div className="text-slate-400 font-semibold">Компоненты запуска Arma 3</div>
                <div className="flex items-center space-x-1.5">
                  {diagnostics.steamCmdExists ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-rose-400" />
                  )}
                  <span>SteamCMD: {diagnostics.steamCmdExists ? 'Найден' : 'Не найден'}</span>
                </div>
                <div className="flex items-center space-x-1.5">
                  {diagnostics.vcRedistInstalled ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                  )}
                  <span>
                    VC++ Redistributable:{' '}
                    {diagnostics.vcRedistInstalled === null
                      ? 'Только Windows'
                      : diagnostics.vcRedistInstalled
                      ? 'Установлен'
                      : 'Не найден'}
                  </span>
                </div>
                <div className="flex items-center space-x-1.5">
                  {diagnostics.directXInstalled ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                  )}
                  <span>
                    DirectX:{' '}
                    {diagnostics.directXInstalled === null
                      ? 'Только Windows'
                      : diagnostics.directXInstalled
                      ? 'Установлен'
                      : 'Не найден'}
                  </span>
                </div>
              </div>

              <div className="rounded-lg bg-slate-900 border border-slate-800 p-2.5 space-y-1 text-[11px]">
                <div className="text-slate-400 font-semibold">Пути и брандмауэр</div>
                <div>
                  Папка сервера:{' '}
                  <span className={diagnostics.installPathExists ? 'text-emerald-300' : 'text-rose-300'}>
                    {diagnostics.installPathExists ? 'OK' : 'Не найдена'}
                  </span>
                </div>
                <div>
                  Папка модов:{' '}
                  <span className={diagnostics.modsPathExists ? 'text-emerald-300' : 'text-amber-300'}>
                    {diagnostics.modsPathExists ? 'OK' : 'Не найдена'}
                  </span>
                </div>
                <div>
                  Правила Windows Firewall Arma:{' '}
                  <span className="font-mono text-sky-300">{diagnostics.firewallRulesFound}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // =========================================================================
  // RENDER MODE 3: STEAM BRANCH + 2FA CONSOLE + WORKSHOPS + LOCAL MODS + PRESETS
  // =========================================================================
  return (
    <div className="space-y-4">
      {presetFeedback && (
        <div className="px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300">
          {presetFeedback}
        </div>
      )}

      {/* 1. SteamCMD Branch & DLC Updater + Live Console + Interactive Steam Guard 2FA */}
      <div className="rounded-xl bg-slate-950 border border-purple-500/30 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-2">
            <GitBranch className="w-4 h-4 text-purple-400" />
            <div>
              <div className="text-xs font-bold text-white">
                SteamCMD Ветка обновлений сервера, живая консоль и 2FA Steam Guard
              </div>
              <p className="text-[11px] text-slate-400">
                Выбор ветки Steam (Stable / Creator DLC / Profiling), параметр validate и интерактивный ввод Steam Guard.
              </p>
            </div>
          </div>
          <div className="flex items-center space-x-2">
            <label className="inline-flex items-center space-x-1.5 text-[11px] text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={autoPollSteamCmd}
                onChange={(e) => setAutoPollSteamCmd(e.target.checked)}
              />
              <span>Автообновление консоли</span>
            </label>
            <button
              type="button"
              onClick={() => void loadSteamCmdLogs()}
              className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 cursor-pointer"
              title="Обновить консоль SteamCMD"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={isUpdatingGame}
              onClick={() => {
                setAutoPollSteamCmd(true);
                void onUpdateGameWithBranch();
              }}
              className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg bg-purple-500/20 hover:bg-purple-500/30 border border-purple-500/40 text-purple-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {isUpdatingGame ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              <span>Обновить сервер по выбранной ветке</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
          <div>
            <label className="block text-[11px] text-slate-400 mb-1">Ветка Steam (-beta)</label>
            <select
              value={steamBranch}
              onChange={(e) =>
                onChangeSteamBranch({
                  steamBranch: e.target.value as 'public' | 'creatordlc' | 'profiling',
                  steamBranchPassword,
                  steamValidateFiles,
                })
              }
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
            >
              <option value="public">public (Стабильная основная ветка)</option>
              <option value="creatordlc">creatordlc (Creator DLC совместимость)</option>
              <option value="profiling">profiling (Profiling / Performance ветка)</option>
            </select>
          </div>
          <div>
            <label className="block text-[11px] text-slate-400 mb-1">
              Пароль ветки (-betapassword, если требуется)
            </label>
            <input
              type="password"
              value={steamBranchPassword}
              onChange={(e) =>
                onChangeSteamBranch({
                  steamBranch,
                  steamBranchPassword: e.target.value,
                  steamValidateFiles,
                })
              }
              placeholder="Необязательно"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
            />
          </div>
          <label className="inline-flex items-center space-x-2 text-xs text-slate-200 pb-1.5 cursor-pointer">
            <input
              type="checkbox"
              checked={steamValidateFiles}
              onChange={(e) =>
                onChangeSteamBranch({
                  steamBranch,
                  steamBranchPassword,
                  steamValidateFiles: e.target.checked,
                })
              }
            />
            <span>Проверять целостность файлов (`validate`)</span>
          </label>
        </div>

        {/* Интерактивный запрос Steam Guard 2FA */}
        <form
          onSubmit={handleSubmitSteamGuard}
          className={`rounded-lg border p-2.5 flex flex-wrap items-center gap-2 ${
            guardPrompt
              ? 'bg-amber-500/15 border-amber-500/60'
              : 'bg-slate-900/70 border-slate-800'
          }`}
        >
          <KeyRound
            className={`w-4 h-4 shrink-0 ${guardPrompt ? 'text-amber-400 animate-pulse' : 'text-slate-400'}`}
          />
          <div className="flex-1 min-w-[200px] text-xs">
            <div className="font-semibold text-white">
              {guardPrompt
                ? `Требуется код подтверждения Steam Guard (${guardPrompt.guardType})!`
                : 'Код Steam Guard (Email / Mobile Authenticator)'}
            </div>
            <div className="text-[10px] text-slate-400 truncate">
              {guardPrompt
                ? guardPrompt.prompt
                : 'Если активный процесс SteamCMD запросит код 2FA — введите его здесь для передачи в stdin ноды.'}
            </div>
          </div>
          <input
            type="text"
            value={steamGuardCode}
            onChange={(e) => setSteamGuardCode(e.target.value.toUpperCase())}
            placeholder="Код 2FA (напр. X7K9M)"
            className="w-40 px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-xs text-amber-300 font-mono"
          />
          <button
            type="submit"
            disabled={isSendingGuard || !steamGuardCode.trim()}
            className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            {isSendingGuard ? 'Отправка...' : 'Отправить в SteamCMD'}
          </button>
        </form>

        {/* Живая консоль вывода SteamCMD */}
        <div className="rounded-lg bg-slate-900 border border-slate-800 p-2 space-y-1">
          <div className="flex items-center justify-between text-[11px] text-slate-400 px-1">
            <span className="flex items-center space-x-1.5">
              <Terminal className="w-3.5 h-3.5 text-purple-400" />
              <span>Вывод SteamCMD на ноде {nodeId || '—'} ({steamCmdLogs.length} строк)</span>
            </span>
          </div>
          <pre className="h-36 overflow-auto rounded bg-black/70 p-2 text-[11px] font-mono text-emerald-300/90 whitespace-pre-wrap">
            {steamCmdLogs.length > 0
              ? steamCmdLogs.join('\n')
              : 'Консоль SteamCMD пока пуста — запустите обновление сервера или модов.'}
          </pre>
        </div>
      </div>

      {/* 2. Импорт коллекции Steam Workshop по ссылке / ID */}
      <div className="rounded-xl bg-slate-950 border border-sky-500/30 p-3.5 space-y-3">
        <div className="flex items-center space-x-2">
          <Link2 className="w-4 h-4 text-sky-400" />
          <div>
            <div className="text-xs font-bold text-white">
              Импорт коллекции Steam Workshop (Steam Collection Importer)
            </div>
            <p className="text-[11px] text-slate-400">
              Вставьте ссылку или ID коллекции Steam Workshop — все моды автоматически добавятся в `-mod=` и мониторинг обновлений.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={collectionInput}
            onChange={(e) => setCollectionInput(e.target.value)}
            placeholder="https://steamcommunity.com/sharedfiles/filedetails/?id=1234567890 или ID"
            className="flex-1 min-w-[240px] px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
          />
          <button
            type="button"
            disabled={isLoadingCollection || !collectionInput.trim()}
            onClick={() => void handleLoadWorkshopCollection()}
            className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
          >
            {isLoadingCollection ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            <span>Загрузить коллекцию</span>
          </button>
        </div>

        {collectionResult && (
          <div className="rounded-lg bg-slate-900 border border-slate-800 p-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-sky-300 font-semibold">
                Коллекция: {collectionResult.title} ({collectionResult.mods.length} модов)
              </span>
              <button
                type="button"
                disabled={isImportingPreset}
                onClick={() => void handleApplyCollectionMods()}
                className="px-3 py-1 rounded bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isImportingPreset ? 'Импорт...' : 'Добавить все в -mod= и мониторинг'}
              </button>
            </div>
            <div className="max-h-36 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1 text-[11px] font-mono text-slate-300">
              {collectionResult.mods.map((m) => (
                <div key={m.workshopId} className="truncate bg-slate-950/60 px-2 py-1 rounded">
                  {m.folderName} <span className="text-slate-500">({m.workshopId})</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 3. Локальные моды, доп. папки поиска, строгий .bikey синк и кеш Workshop (.acf) */}
      <div className="rounded-xl bg-slate-950 border border-emerald-500/30 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-2">
            <FolderSearch className="w-4 h-4 text-emerald-400" />
            <div>
              <div className="text-xs font-bold text-white">
                Сканер локальных модов, ключи .bikey и инспектор кеша Workshop (.acf)
              </div>
              <p className="text-[11px] text-slate-400">
                Дополнительные папки поиска @модов, режим линковки (Junction / Copy), строгая очистка старых ключей и перекачка битых модов.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isScanningLocalMods}
              onClick={() => void handleScanLocalMods()}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {isScanningLocalMods ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <FolderSearch className="w-3.5 h-3.5" />
              )}
              <span>Сканировать папки модов</span>
            </button>
            <button
              type="button"
              disabled={isSyncingKeys}
              onClick={() => void handleSyncKeysStrict()}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {isSyncingKeys ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <KeyRound className="w-3.5 h-3.5" />
              )}
              <span>Синхр. .bikey ключи</span>
            </button>
            <button
              type="button"
              disabled={isInspectingWorkshop}
              onClick={() => void handleInspectWorkshop()}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {isInspectingWorkshop ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Wrench className="w-3.5 h-3.5" />
              )}
              <span>Инспектор Workshop (.acf)</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
          <div className="md:col-span-2">
            <label className="block text-[11px] text-slate-400 mb-1">
              Дополнительные папки поиска локальных модов (по одной на строку или через «;»)
            </label>
            <input
              type="text"
              value={additionalModPaths.join('; ')}
              onChange={(e) =>
                onChangeAdditionalModPaths?.(
                  e.target.value
                    .split(/[\n;]+/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                )
              }
              placeholder="D:\ExtraMods; E:\ClanModpack"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <select
              value={modLinkMode}
              onChange={(e) => onChangeModLinkMode?.(e.target.value as 'junction' | 'copy')}
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
            >
              <option value="junction">Режим модов: Junction / Симлинк (быстро)</option>
              <option value="copy">Режим модов: Копирование (Copy)</option>
            </select>
            <label className="inline-flex items-center space-x-2 text-[11px] text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={cleanupUnusedKeys}
                onChange={(e) => onChangeCleanupUnusedKeys?.(e.target.checked)}
              />
              <span>Удалять лишние .bikey (кроме базовых a3 / cDLC)</span>
            </label>
          </div>
        </div>

        {localModsScanned.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] text-slate-400 font-semibold">
              Найденные на ноде @моды ({localModsScanned.length}):
            </div>
            <div className="max-h-52 overflow-y-auto grid grid-cols-1 lg:grid-cols-2 gap-1.5">
              {localModsScanned.map((m) => (
                <div
                  key={m.fullPath}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-white truncate">
                      {m.folderName}{' '}
                      <span className="text-[10px] text-slate-400">
                        {m.workshopId ? `WS:${m.workshopId}` : 'LOCAL'} •{' '}
                        {m.hasBikey ? '.bikey OK' : 'нет .bikey'} • {formatBytes(m.sizeBytes)}
                      </span>
                    </div>
                    <div className="text-[10px] text-slate-500 truncate">{m.fullPath}</div>
                  </div>
                  <div className="flex items-center space-x-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => appendModToken(m.folderName, 'client')}
                      className="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-200 text-[10px] cursor-pointer"
                    >
                      +-mod
                    </button>
                    {onAddServerModsText && (
                      <button
                        type="button"
                        onClick={() => appendModToken(m.folderName, 'server')}
                        className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-200 text-[10px] cursor-pointer"
                      >
                        +-srv
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleRegisterScannedMod(m)}
                      className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 text-[10px] cursor-pointer"
                      title="Добавить в мониторинг"
                    >
                      +БД
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {acfItems.length > 0 && (
          <div className="space-y-1.5 pt-2 border-t border-slate-800">
            <div className="text-[11px] text-slate-400 font-semibold">
              Кеш Steam Workshop (`appworkshop_107410.acf`: {acfItems.length}):
            </div>
            <div className="max-h-48 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-1.5">
              {acfItems.map((item) => (
                <div
                  key={item.workshopId}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-mono text-white">
                      ID {item.workshopId}{' '}
                      <span
                        className={
                          item.existsOnDisk ? 'text-emerald-400 text-[10px]' : 'text-rose-400 text-[10px]'
                        }
                      >
                        {item.existsOnDisk ? 'На диске' : 'Отсутствует'}
                      </span>
                      {item.needsUpdate && (
                        <span className="ml-1.5 text-amber-300 text-[10px]">NeedsUpdate</span>
                      )}
                    </div>
                    <div className="text-[10px] text-slate-500">{formatBytes(item.sizeBytes)}</div>
                  </div>
                  <button
                    type="button"
                    disabled={purgingModId === item.workshopId}
                    onClick={() => void handlePurgeWorkshopMod(item)}
                    className="inline-flex items-center space-x-1 px-2 py-1 rounded bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-[10px] font-semibold cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Purge кеш</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 4. Импорт / Экспорт .HTML пресетов Arma 3 Launcher */}
      <div className="rounded-xl bg-slate-950 border border-cyan-500/30 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-2">
            <FileCode2 className="w-4 h-4 text-cyan-400" />
            <div>
              <div className="text-xs font-bold text-white">
                Импорт / Экспорт HTML-пресетов модов Arma 3 Launcher
              </div>
              <p className="text-[11px] text-slate-400">
                Загрузите `.html` пресет из лаунчера Arma 3 — все Workshop ID и папки `@Модов` добавятся в `-mod=` и мониторинг.
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            <label className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 text-xs font-semibold cursor-pointer">
              <Upload className="w-3.5 h-3.5" />
              <span>Импорт .html пресета</span>
              <input
                type="file"
                accept=".html,.htm"
                onChange={handleHtmlFileUpload}
                className="hidden"
              />
            </label>
            <button
              type="button"
              onClick={handleExportHtmlPreset}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Экспорт .html</span>
            </button>
          </div>
        </div>

        {parsedLauncherPreset && (
          <div className="rounded-lg bg-slate-900 border border-slate-800 p-2.5 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="text-cyan-300 font-semibold">
                Найден пресет: {parsedLauncherPreset.presetName} ({parsedLauncherPreset.mods.length} модов)
              </span>
              <button
                type="button"
                disabled={isImportingPreset}
                onClick={() => void handleApplyImportedLauncherMods()}
                className="px-3 py-1 rounded bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
              >
                {isImportingPreset ? 'Импорт...' : 'Применить в -mod= и мониторинг'}
              </button>
            </div>
            <div className="max-h-32 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1 text-[11px] font-mono text-slate-300">
              {parsedLauncherPreset.mods.map((m) => (
                <div key={m.workshopId} className="truncate bg-slate-950/60 px-2 py-1 rounded">
                  {m.folderName} <span className="text-slate-500">({m.workshopId})</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 5. Профили серверов (Сохранение, загрузка и клонирование конфигураций FASTER) */}
      <div className="rounded-xl bg-slate-950 border border-amber-500/30 p-3.5 space-y-3">
        <div className="flex items-center space-x-2">
          <BookCopy className="w-4 h-4 text-amber-400" />
          <div>
            <div className="text-xs font-bold text-white">
              Профили серверов (Сохранение на диск и клонирование полной конфигурации)
            </div>
            <p className="text-[11px] text-slate-400">
              Сохраните полную конфигурацию текущего сервера (server.cfg, basic.cfg, сложность, миссии, моды, cDLC, планировщик, CLI) как шаблон.
            </p>
          </div>
        </div>

        <form onSubmit={handleSaveServerPreset} className="flex flex-wrap items-end gap-2">
          <div className="flex-1 min-w-[160px]">
            <label className="block text-[11px] text-slate-400 mb-1">Название профиля/шаблона</label>
            <input
              type="text"
              required
              value={newPresetName}
              onChange={(e) => setNewPresetName(e.target.value)}
              placeholder="Напр. Antistasi Altis + ACE3"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
            />
          </div>
          <div className="flex-1 min-w-[160px]">
            <label className="block text-[11px] text-slate-400 mb-1">Описание</label>
            <input
              type="text"
              value={newPresetDesc}
              onChange={(e) => setNewPresetDesc(e.target.value)}
              placeholder="Краткая заметка"
              className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
            />
          </div>
          <button
            type="submit"
            disabled={isSavingPreset}
            className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5" />
            <span>Сохранить текущий как пресет</span>
          </button>
        </form>

        {presets.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {presets.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-semibold text-white truncate">{p.name}</div>
                  <div className="text-[10px] text-slate-400 truncate">
                    {p.gameType} • {p.description || 'Без описания'}
                  </div>
                </div>
                <div className="flex items-center space-x-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      onApplyPresetSnapshot(p.nodeConfig);
                      setPresetFeedback(
                        `Конфигурация пресета «${p.name}» загружена в форму — нажмите «Сохранить и применить к ноде».`
                      );
                    }}
                    className="px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-[11px] font-semibold cursor-pointer"
                  >
                    Применить
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeletePreset(p.id)}
                    className="p-1 rounded hover:bg-rose-500/20 text-rose-400 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default ServerOperationsSuite;
