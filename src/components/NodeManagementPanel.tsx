import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpCircle,
  CheckCircle2,
  Clock,
  Cpu,
  DownloadCloud,
  FileText,
  FolderCog,
  HardDrive,
  KeyRound,
  Link2,
  Loader2,
  MapPin,
  PackagePlus,
  Play,
  RefreshCw,
  RotateCw,
  Save,
  Search,
  Server,
  Settings2,
  ShieldAlert,
  Sliders,
  Square,
  Trash2,
  Wifi,
  WifiOff,
  Wrench,
} from 'lucide-react';
import type { ArmaServer } from '../types/arma';
import {
  createDefaultArmaBasicCfgSettings,
  createDefaultArmaCliFlags,
  createDefaultArmaDetailedSettings,
  createDefaultArmaDifficultySettings,
  createDefaultArmaRawCfgOverrides,
  createDefaultArmaSchedulerConfig,
  createDefaultDiscordWebhookConfig,
  type ArmaBasicCfgSettings,
  type ArmaCliFlags,
  type ArmaDifficultyProfileSettings,
  type ArmaMissionEntry,
  type ArmaRawCfgOverrides,
  type ArmaSchedulerConfig,
  type ArmaServerDetailedSettings,
  type ArmaServerNodeConfig,
  type DiscordWebhookConfig,
  type GameProfileKey,
  type WindowsProcessPriority,
} from '../types/node-protocol';
import { DetailedServerConfigTabs } from './DetailedServerConfigTabs';
import { ServerOperationsSuite } from './ServerOperationsSuite';
import { ModListTable, type ServerModItem } from './ModListTable';
import { ServerPathSettings } from './ServerPathSettings';
import { SteamCredentialsForm } from './SteamCredentialsForm';
import { AddNodeModal } from './AddNodeModal';
import {
  generateArmaProfileContent,
  generateBasicCfgContent,
  generateServerCfgContent,
} from '../services/serverCfgGenerator';
import { getActiveAdminAuthHeaders } from '../services/clientServerConfig';

export interface NodeSummary {
  nodeId: string;
  connected: boolean;
  cpuLoad: number;
  ramUsage: number;
  uptime: number;
  activeServers: string[];
  hasSteamCredentials?: boolean;
  steamLogin?: string;
}

export interface NodeManagementPanelProps {
  servers: ArmaServer[];
  selectedServerId?: string;
  onSelectServer?: (serverId: string) => void;
  apiBaseUrl?: string;
  adminId?: string;
  adminLogin?: string;
  /** Права администратора на управление запуском/перезапуском/проверкой обновлений */
  canControlNodes: boolean;
  /** Права старшего/мастер администратора на обновление игры/модов, добавление/удаление серверов и полную настройку */
  canManageNodeConfig: boolean;
  /** Является ли текущий пользователь Главным (Мастер) администратором (только ему доступна остановка/выключение сервера) */
  isMasterAdmin?: boolean;
  /** Текущий список модов из стейта App */
  modsList: ServerModItem[];
  onModsChange: React.Dispatch<React.SetStateAction<ServerModItem[]>>;
  onModsUpdated: (updatedModIds?: string[]) => void;
  onRefreshMods: () => Promise<void>;
  /** Колбэк после сохранения полной конфигурации сервера */
  onServerConfigSaved?: (updatedServer: ArmaServer) => void;
  /** Колбэк после создания нового сервера на ноде */
  onServerCreated?: (createdServer: ArmaServer) => void;
  /** Колбэк после удаления сервера на ноде */
  onServerDeleted?: (deletedServerId: string) => void;
}

function formatNodeUptime(seconds: number): string {
  if (!seconds || seconds <= 0) return '0м';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}д ${h}ч`;
  if (h > 0) return `${h}ч ${m}м`;
  return `${m}м`;
}

function parseListInput(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Панель управления серверами через Удаленные Агенты (Ноды):
 * - Для Администраторов: Запуск, Перезапуск, Проверка обновлений игры и модов.
 * - Для Старшего Администратора: Подключение/удаление серверов (без удаления файлов), чистая установка,
 *   обновление игры и модов через SteamCMD, настройка путей и параметров.
 * - Для Главного (Мастер) Администратора: также остановка / выключение сервера.
 */
export const NodeManagementPanel: React.FC<NodeManagementPanelProps> = ({
  servers,
  selectedServerId,
  onSelectServer,
  apiBaseUrl = '',
  adminId = '',
  adminLogin = '',
  canControlNodes,
  canManageNodeConfig,
  isMasterAdmin = false,
  modsList,
  onModsChange,
  onModsUpdated,
  onRefreshMods,
  onServerConfigSaved,
  onServerCreated,
  onServerDeleted,
}) => {
  const [nodes, setNodes] = useState<NodeSummary[]>([]);
  const [isLoadingNodes, setIsLoadingNodes] = useState(false);
  const [showAddNodeModal, setShowAddNodeModal] = useState(false);
  const [showAddNodeServerModal, setShowAddNodeServerModal] = useState(false);
  const [newSrvIp, setNewSrvIp] = useState('127.0.0.1');
  const [newSrvAttachExisting, setNewSrvAttachExisting] = useState(true);
  const [isCustomNodeIdMode, setIsCustomNodeIdMode] = useState(false);
  const [confirmDeleteServerId, setConfirmDeleteServerId] = useState<string | null>(null);
  const [isDeletingServer, setIsDeletingServer] = useState(false);

  // === Обнаружение и подключение уже запущенных / установленных серверов ===
  const [showDiscoverModal, setShowDiscoverModal] = useState(false);
  const [discoverNodeId, setDiscoverNodeId] = useState('');
  const [discoverScanPaths, setDiscoverScanPaths] = useState('');
  const [isDiscovering, setIsDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState('');
  const [discoveredServers, setDiscoveredServers] = useState<Array<any>>([]);
  const [attachTargetMap, setAttachTargetMap] = useState<Record<string, string>>({});
  const [attachIpMap, setAttachIpMap] = useState<Record<string, string>>({});
  const [attachPathMap, setAttachPathMap] = useState<Record<string, string>>({});
  const [attachingKey, setAttachingKey] = useState<string | null>(null);

  // === Мастер полной чистой установки сервера с нуля ===
  const [showCleanInstallModal, setShowCleanInstallModal] = useState(false);
  const [ciNodeId, setCiNodeId] = useState('');
  const [ciGameType, setCiGameType] = useState<GameProfileKey>('arma3');
  const [ciBranch, setCiBranch] = useState('public');
  const [ciBranchPassword, setCiBranchPassword] = useState('');
  const [ciName, setCiName] = useState('Новый сервер Arma 3');
  const [ciIp, setCiIp] = useState('127.0.0.1');
  const [ciInstallPath, setCiInstallPath] = useState('C:\\Servers\\Arma3_New');
  const [ciModsPath, setCiModsPath] = useState('C:\\Servers\\Arma3_New\\Mods');
  const [ciPort, setCiPort] = useState(2302);
  const [ciRconPort, setCiRconPort] = useState(2306);
  const [ciRconPassword, setCiRconPassword] = useState('');
  const [ciMaxPlayers, setCiMaxPlayers] = useState(64);
  const [ciSteamLogin, setCiSteamLogin] = useState('anonymous');
  const [ciSteamPassword, setCiSteamPassword] = useState('');
  const [ciWorkshopMods, setCiWorkshopMods] = useState('');
  const [ciValidate, setCiValidate] = useState(true);
  const [ciAutoStartAfter, setCiAutoStartAfter] = useState(false);
  const [isCleanInstalling, setIsCleanInstalling] = useState(false);
  const [ciError, setCiError] = useState('');
  const [ciLogs, setCiLogs] = useState<string[]>([]);
  const [ciPercent, setCiPercent] = useState(0);
  const [ciGuardRequired, setCiGuardRequired] = useState(false);
  const [ciGuardCode, setCiGuardCode] = useState('');
  const [isSendingCiGuard, setIsSendingCiGuard] = useState(false);

  // Состояние формы создания нового сервера на ноде
  const [newSrvNodeId, setNewSrvNodeId] = useState('node-default');
  const [newSrvName, setNewSrvName] = useState('');
  const [newSrvGameType, setNewSrvGameType] = useState<GameProfileKey>('arma3');
  const [newSrvPort, setNewSrvPort] = useState(2302);
  const [newSrvRconPort, setNewSrvRconPort] = useState(2306);
  const [newSrvRconPassword, setNewSrvRconPassword] = useState('');
  const [newSrvInstallPath, setNewSrvInstallPath] = useState('C:\\Servers\\Arma3Server');
  const [newSrvModsPath, setNewSrvModsPath] = useState('C:\\Servers\\Arma3Server\\Mods');
  const [newSrvConfigFile, setNewSrvConfigFile] = useState('server.cfg');
  const [newSrvProfilesPath, setNewSrvProfilesPath] = useState('profiles');
  const [newSrvAutoStart, setNewSrvAutoStart] = useState(true);
  const [newSrvError, setNewSrvError] = useState('');
  const [isCreatingNodeServer, setIsCreatingNodeServer] = useState(false);

  const [activeServerId, setActiveServerId] = useState<string>(
    selectedServerId || servers[0]?.id || ''
  );
  const prevSelectedServerIdRef = useRef<string | undefined>(selectedServerId);

  useEffect(() => {
    if (
      selectedServerId &&
      selectedServerId !== prevSelectedServerIdRef.current &&
      servers.some((s) => s.id === selectedServerId)
    ) {
      prevSelectedServerIdRef.current = selectedServerId;
      setActiveServerId(selectedServerId);
      return;
    }
    prevSelectedServerIdRef.current = selectedServerId;
    if ((!activeServerId || !servers.some((s) => s.id === activeServerId)) && servers.length > 0) {
      setActiveServerId(servers[0].id);
    }
  }, [selectedServerId, servers, activeServerId]);

  const activeServer = useMemo(
    () => servers.find((s) => s.id === activeServerId) ?? servers[0] ?? null,
    [servers, activeServerId]
  );

  const [configSubTab, setConfigSubTab] = useState<
    'paths' | 'params' | 'missions' | 'mods_steam' | 'logs' | 'automation'
  >('paths');

  // Поля полной конфигурации сервера (для Старшего администратора)
  const [cfgNodeId, setCfgNodeId] = useState('');
  const [cfgGameType, setCfgGameType] = useState<GameProfileKey>('arma3');
  const [cfgInstallPath, setCfgInstallPath] = useState('');
  const [cfgModsPath, setCfgModsPath] = useState('');
  const [cfgPort, setCfgPort] = useState(2302);
  const [cfgQueryPort, setCfgQueryPort] = useState(2303);
  const [cfgRconPort, setCfgRconPort] = useState(0);
  const [cfgRconPassword, setCfgRconPassword] = useState('');
  const [cfgMaxPlayers, setCfgMaxPlayers] = useState(64);
  const [cfgConfigFile, setCfgConfigFile] = useState('server.cfg');
  const [cfgBasicCfgFile, setCfgBasicCfgFile] = useState('basic.cfg');
  const [cfgProfilesPath, setCfgProfilesPath] = useState('profiles');
  const [cfgBePath, setCfgBePath] = useState('battleye');
  const [cfgModsText, setCfgModsText] = useState('');
  const [cfgServerModsText, setCfgServerModsText] = useState('');
  const [cfgExtraArgsText, setCfgExtraArgsText] = useState('-autoInit -enableHT');
  const [cfgHcCount, setCfgHcCount] = useState(0);
  const [cfgHcModsText, setCfgHcModsText] = useState('');
  const [cfgIsAutoStart, setCfgIsAutoStart] = useState(true);
  const [cfgAutoRestart, setCfgAutoRestart] = useState(true);
  const [detailedSettings, setDetailedSettings] = useState<ArmaServerDetailedSettings>(() =>
    createDefaultArmaDetailedSettings()
  );
  const [basicCfgSettings, setBasicCfgSettings] = useState<ArmaBasicCfgSettings>(() =>
    createDefaultArmaBasicCfgSettings()
  );
  const [difficultySettings, setDifficultySettings] = useState<ArmaDifficultyProfileSettings>(() =>
    createDefaultArmaDifficultySettings()
  );
  const [cliFlags, setCliFlags] = useState<ArmaCliFlags>(() =>
    createDefaultArmaCliFlags()
  );
  const [missions, setMissions] = useState<ArmaMissionEntry[]>([]);
  const [steamBranch, setSteamBranch] = useState<'public' | 'creatordlc' | 'profiling'>('public');
  const [steamBranchPassword, setSteamBranchPassword] = useState('');
  const [steamValidateFiles, setSteamValidateFiles] = useState(true);
  const [creatorDlcs, setCreatorDlcs] = useState<string[]>([]);
  const [additionalModPaths, setAdditionalModPaths] = useState<string[]>([]);
  const [modLinkMode, setModLinkMode] = useState<'junction' | 'copy'>('junction');
  const [cleanupUnusedKeys, setCleanupUnusedKeys] = useState(false);
  const [processPriority, setProcessPriority] = useState<WindowsProcessPriority>('Normal');
  const [serverCpuAffinity, setServerCpuAffinity] = useState('');
  const [hcCpuAffinity, setHcCpuAffinity] = useState('');
  const [rawOverrides, setRawOverrides] = useState<ArmaRawCfgOverrides>(() =>
    createDefaultArmaRawCfgOverrides()
  );
  const [scheduler, setScheduler] = useState<ArmaSchedulerConfig>(() =>
    createDefaultArmaSchedulerConfig()
  );
  const [discordWebhook, setDiscordWebhook] = useState<DiscordWebhookConfig>(() =>
    createDefaultDiscordWebhookConfig()
  );

  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const isDirtyRef = useRef(false);
  const lastHydratedServerIdRef = useRef('');
  const lastHydratedConfigSigRef = useRef('');

  const markConfigDirty = useCallback(() => {
    isDirtyRef.current = true;
    setHasUnsavedChanges(true);
  }, []);

  const buildServerConfigSig = useCallback((srv: ArmaServer): string => {
    return JSON.stringify({
      id: srv.id,
      name: srv.name || '',
      nodeId: srv.nodeId || '',
      installPath: srv.installPath || '',
      modsPath: srv.modsPath || '',
      isAutoStart: srv.isAutoStart !== false,
      gameType: srv.gameType || '',
      port: Number(srv.port) || 2302,
      rconPort: Number(srv.rconPort) || 0,
      maxPlayers: Number(srv.maxPlayers) || 64,
      nodeConfig: srv.nodeConfig || null,
    });
  }, []);

  const hydrateFormFromServer = useCallback((srv: ArmaServer) => {
    const nc = srv.nodeConfig || {};
    const inferredGameType: GameProfileKey =
      nc.gameType === 'arma2oa' ||
      String(srv.gameType || '').toLowerCase().includes('arma 2')
        ? 'arma2oa'
        : 'arma3';

    const modsJoined = Array.isArray(nc.mods) ? nc.mods.join('; ') : '';
    const serverModsJoined = Array.isArray(nc.serverMods) ? nc.serverMods.join('; ') : '';
    const extraArgsJoined =
      Array.isArray(nc.extraArgs) && nc.extraArgs.length > 0
        ? nc.extraArgs.join(' ')
        : '-autoInit -enableHT';

    setCfgNodeId(nc.nodeId ?? srv.nodeId ?? 'node-default');
    setCfgGameType(inferredGameType);
    setCfgInstallPath(nc.installPath ?? srv.installPath ?? '');
    setCfgModsPath(nc.modsPath ?? srv.modsPath ?? '');
    setCfgPort(Number(nc.port ?? srv.port) || 2302);
    setCfgQueryPort(Number(nc.queryPort ?? (Number(srv.port) || 2302) + 1));
    setCfgRconPort(Number(nc.rconPort ?? srv.rconPort) || 0);
    setCfgRconPassword(nc.rconPassword ?? '');
    setCfgMaxPlayers(Number(nc.maxPlayers ?? srv.maxPlayers) || 64);
    setCfgConfigFile(nc.configFile || 'server.cfg');
    setCfgBasicCfgFile(nc.basicCfgFile || 'basic.cfg');
    setCfgProfilesPath(nc.profilesPath || 'profiles');
    setCfgBePath(nc.bePath || 'battleye');
    setCfgModsText(modsJoined);
    setCfgServerModsText(serverModsJoined);
    setCfgExtraArgsText(extraArgsJoined);
    setCfgHcCount(Number(nc.headlessClientsCount) || 0);
    setCfgHcModsText(Array.isArray(nc.hcMods) ? nc.hcMods.join('; ') : '');
    setCfgIsAutoStart(
      nc.isAutoStart !== undefined
        ? Boolean(nc.isAutoStart)
        : srv.isAutoStart !== false
    );
    setCfgAutoRestart(nc.autoRestart !== false);

    const savedDetailed = (nc.detailedSettings || {}) as Partial<ArmaServerDetailedSettings>;
    setDetailedSettings(
      createDefaultArmaDetailedSettings({
        ...savedDetailed,
        serverName: savedDetailed.serverName || srv.name || '[RU] Arma Server',
        rconPassword: savedDetailed.rconPassword ?? nc.rconPassword ?? '',
        playerLimit:
          savedDetailed.playerLimit ?? (Number(nc.maxPlayers ?? srv.maxPlayers) || 64),
        loadMods: savedDetailed.loadMods ?? modsJoined,
        loadServerMods: savedDetailed.loadServerMods ?? serverModsJoined,
        headlessClientsToLaunch:
          savedDetailed.headlessClientsToLaunch ?? (Number(nc.headlessClientsCount) || 0),
        additionalServerStartupParams:
          savedDetailed.additionalServerStartupParams ?? extraArgsJoined,
      })
    );

    setBasicCfgSettings(createDefaultArmaBasicCfgSettings(nc.basicCfgSettings || {}));
    setDifficultySettings(createDefaultArmaDifficultySettings(nc.difficultySettings || {}));
    setCliFlags(createDefaultArmaCliFlags(nc.cliFlags || {}));
    setMissions(Array.isArray(nc.missions) ? nc.missions : []);
    setSteamBranch(nc.steamBranch || 'public');
    setSteamBranchPassword(nc.steamBranchPassword || '');
    setSteamValidateFiles(nc.steamValidateFiles !== false);
    setCreatorDlcs(Array.isArray(nc.creatorDlcs) ? nc.creatorDlcs : []);
    setAdditionalModPaths(Array.isArray(nc.additionalModPaths) ? nc.additionalModPaths : []);
    setModLinkMode(nc.modLinkMode === 'copy' ? 'copy' : 'junction');
    setCleanupUnusedKeys(Boolean(nc.cleanupUnusedKeys));
    setProcessPriority(nc.processPriority || 'Normal');
    setServerCpuAffinity(nc.serverCpuAffinity || '');
    setHcCpuAffinity(nc.hcCpuAffinity || '');
    setRawOverrides(createDefaultArmaRawCfgOverrides(nc.rawOverrides || {}));
    setScheduler(createDefaultArmaSchedulerConfig(nc.scheduler || {}));
    setDiscordWebhook(createDefaultDiscordWebhookConfig(nc.discordWebhook || {}));
  }, []);

  useEffect(() => {
    if (!activeServer) return;
    const srvSig = buildServerConfigSig(activeServer);
    const serverChanged = activeServer.id !== lastHydratedServerIdRef.current;

    if (serverChanged) {
      lastHydratedServerIdRef.current = activeServer.id;
      lastHydratedConfigSigRef.current = srvSig;
      isDirtyRef.current = false;
      setHasUnsavedChanges(false);
      hydrateFormFromServer(activeServer);
      return;
    }

    if (!isDirtyRef.current && srvSig !== lastHydratedConfigSigRef.current) {
      lastHydratedConfigSigRef.current = srvSig;
      hydrateFormFromServer(activeServer);
    }
  }, [activeServer, buildServerConfigSig, hydrateFormFromServer]);

  const handleDetailedSettingsChange = (next: ArmaServerDetailedSettings) => {
    markConfigDirty();
    setDetailedSettings(next);
    setCfgRconPassword(next.rconPassword);
    setCfgMaxPlayers(Number(next.playerLimit) || 64);
    setCfgModsText(next.loadMods);
    setCfgServerModsText(next.loadServerMods);
    setCfgHcCount(Math.max(0, Number(next.headlessClientsToLaunch) || 0));
    setCfgExtraArgsText(next.additionalServerStartupParams);
  };

  const buildCurrentNodeConfigSnapshot = (): ArmaServerNodeConfig => {
    const resolvedRconPassword =
      detailedSettings.rconPassword !== undefined ? detailedSettings.rconPassword : cfgRconPassword;
    const resolvedModsRaw =
      detailedSettings.loadMods !== undefined ? detailedSettings.loadMods : cfgModsText;
    const resolvedServerModsRaw =
      detailedSettings.loadServerMods !== undefined
        ? detailedSettings.loadServerMods
        : cfgServerModsText;
    const resolvedExtraArgsRaw =
      detailedSettings.additionalServerStartupParams !== undefined
        ? detailedSettings.additionalServerStartupParams
        : cfgExtraArgsText;

    return {
      nodeId: cfgNodeId.trim(),
      gameType: cfgGameType,
      installPath: cfgInstallPath.trim(),
      modsPath: cfgModsPath.trim(),
      additionalModPaths,
      modLinkMode,
      cleanupUnusedKeys,
      creatorDlcs,
      processPriority,
      serverCpuAffinity: serverCpuAffinity.trim(),
      hcCpuAffinity: hcCpuAffinity.trim(),
      port: Number(cfgPort) || 2302,
      queryPort: Number(cfgQueryPort) || (Number(cfgPort) || 2302) + 1,
      rconPort: Number(cfgRconPort) > 0 ? Number(cfgRconPort) : undefined,
      rconPassword: resolvedRconPassword || undefined,
      maxPlayers: Number(detailedSettings.playerLimit || cfgMaxPlayers) || 64,
      configFile: cfgConfigFile.trim(),
      basicCfgFile: cfgBasicCfgFile.trim(),
      profilesPath: cfgProfilesPath.trim(),
      bePath: cfgBePath.trim(),
      mods: parseListInput(resolvedModsRaw),
      serverMods: parseListInput(resolvedServerModsRaw),
      extraArgs: resolvedExtraArgsRaw
        .split(/\s+/)
        .map((x) => x.trim())
        .filter(Boolean),
      headlessClientsCount: Math.max(
        0,
        Number(detailedSettings.headlessClientsToLaunch ?? cfgHcCount) || 0
      ),
      hcMods: parseListInput(cfgHcModsText),
      isAutoStart: cfgIsAutoStart,
      autoRestart: cfgAutoRestart,
      steamBranch,
      steamBranchPassword,
      steamValidateFiles,
      detailedSettings,
      basicCfgSettings,
      difficultySettings,
      missions,
      cliFlags,
      rawOverrides,
      scheduler,
      discordWebhook,
    };
  };

  const handleApplyPresetSnapshot = (presetCfg: ArmaServerNodeConfig) => {
    if (!presetCfg) return;
    markConfigDirty();
    if (presetCfg.port) setCfgPort(Number(presetCfg.port));
    if (presetCfg.queryPort) setCfgQueryPort(Number(presetCfg.queryPort));
    if (presetCfg.rconPort) setCfgRconPort(Number(presetCfg.rconPort));
    if (presetCfg.configFile) setCfgConfigFile(presetCfg.configFile);
    if (presetCfg.basicCfgFile) setCfgBasicCfgFile(presetCfg.basicCfgFile);
    if (presetCfg.profilesPath) setCfgProfilesPath(presetCfg.profilesPath);
    if (presetCfg.bePath) setCfgBePath(presetCfg.bePath);
    if (Array.isArray(presetCfg.mods)) setCfgModsText(presetCfg.mods.join('; '));
    if (Array.isArray(presetCfg.serverMods)) setCfgServerModsText(presetCfg.serverMods.join('; '));
    if (Array.isArray(presetCfg.hcMods)) setCfgHcModsText(presetCfg.hcMods.join('; '));
    if (Array.isArray(presetCfg.creatorDlcs)) setCreatorDlcs(presetCfg.creatorDlcs);
    if (Array.isArray(presetCfg.additionalModPaths)) setAdditionalModPaths(presetCfg.additionalModPaths);
    if (presetCfg.modLinkMode) setModLinkMode(presetCfg.modLinkMode);
    if (presetCfg.cleanupUnusedKeys !== undefined) setCleanupUnusedKeys(Boolean(presetCfg.cleanupUnusedKeys));
    if (presetCfg.processPriority) setProcessPriority(presetCfg.processPriority);
    if (presetCfg.serverCpuAffinity !== undefined) setServerCpuAffinity(presetCfg.serverCpuAffinity);
    if (presetCfg.hcCpuAffinity !== undefined) setHcCpuAffinity(presetCfg.hcCpuAffinity);
    if (presetCfg.rawOverrides) setRawOverrides(createDefaultArmaRawCfgOverrides(presetCfg.rawOverrides));
    if (presetCfg.scheduler) setScheduler(createDefaultArmaSchedulerConfig(presetCfg.scheduler));
    if (presetCfg.discordWebhook) setDiscordWebhook(createDefaultDiscordWebhookConfig(presetCfg.discordWebhook));
    if (presetCfg.detailedSettings) {
      handleDetailedSettingsChange(createDefaultArmaDetailedSettings(presetCfg.detailedSettings));
    }
    if (presetCfg.basicCfgSettings) {
      setBasicCfgSettings(createDefaultArmaBasicCfgSettings(presetCfg.basicCfgSettings));
    }
    if (presetCfg.difficultySettings) {
      setDifficultySettings(createDefaultArmaDifficultySettings(presetCfg.difficultySettings));
    }
    if (presetCfg.cliFlags) {
      setCliFlags(createDefaultArmaCliFlags(presetCfg.cliFlags));
    }
    if (Array.isArray(presetCfg.missions)) {
      setMissions(presetCfg.missions);
    }
    if (presetCfg.steamBranch) setSteamBranch(presetCfg.steamBranch);
    if (presetCfg.steamBranchPassword !== undefined) {
      setSteamBranchPassword(presetCfg.steamBranchPassword);
    }
    if (presetCfg.steamValidateFiles !== undefined) {
      setSteamValidateFiles(presetCfg.steamValidateFiles);
    }
  };

  // Состояния операций и проверок
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{
    success: boolean;
    message: string;
  } | null>(null);
  const [gameUpdateReport, setGameUpdateReport] = useState<any | null>(null);
  const [modsUpdateReport, setModsUpdateReport] = useState<any | null>(null);

  // Форма добавления нового мода
  const [newModName, setNewModName] = useState('');
  const [newModType, setNewModType] = useState<'workshop' | 'local'>('workshop');
  const [newModWorkshopId, setNewModWorkshopId] = useState('');
  const [isAddingMod, setIsAddingMod] = useState(false);

  const lastNodesJsonSigRef = useRef('');

  const loadNodes = useCallback(async (isBackgroundTick = false) => {
    if (
      isBackgroundTick &&
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    if (!isBackgroundTick) {
      setIsLoadingNodes(true);
    }
    try {
      let resp: Response;
      const nodeHeaders = getActiveAdminAuthHeaders();
      try {
        resp = await fetch(`${apiBaseUrl}/api/nodes`, { headers: nodeHeaders });
      } catch (networkErr) {
        if (apiBaseUrl && typeof window !== 'undefined' && (window.location.protocol === 'http:' || window.location.protocol === 'https:')) {
          resp = await fetch('/api/nodes', { headers: nodeHeaders });
        } else {
          throw networkErr;
        }
      }
      if (!resp.ok) return;
      const json = await resp.json();
      if (json?.success && Array.isArray(json.data)) {
        const nextSig = JSON.stringify(json.data);
        if (nextSig !== lastNodesJsonSigRef.current) {
          lastNodesJsonSigRef.current = nextSig;
          setNodes(json.data as NodeSummary[]);
        }
      }
    } catch {
      // ignore temporary network errors
    } finally {
      if (!isBackgroundTick) {
        setIsLoadingNodes(false);
      }
    }
  }, [apiBaseUrl]);

  useEffect(() => {
    void loadNodes(false);
    const timer = setInterval(() => void loadNodes(true), 10000);
    return () => clearInterval(timer);
  }, [loadNodes]);

  const runServerAction = async (
    actionKey: string,
    endpoint: string,
    body: Record<string, any> = {},
    method: 'POST' | 'PUT' = 'POST'
  ) => {
    setBusyAction(actionKey);
    setActionFeedback(null);
    try {
      const reqHeaders: Record<string, string> = {
        'Content-Type': 'application/json',
        ...getActiveAdminAuthHeaders(),
      };
      if (adminId) reqHeaders['X-Arma-Admin-Id'] = adminId;
      if (adminLogin) reqHeaders['X-Admin-Login'] = adminLogin;
      const reqInit: RequestInit = {
        method,
        headers: reqHeaders,
        body: JSON.stringify(body),
      };
      let resp: Response;
      try {
        resp = await fetch(`${apiBaseUrl}${endpoint}`, reqInit);
      } catch (networkErr) {
        if (
          apiBaseUrl &&
          typeof window !== 'undefined' &&
          (window.location.protocol === 'http:' || window.location.protocol === 'https:')
        ) {
          resp = await fetch(endpoint, reqInit);
        } else {
          throw networkErr;
        }
      }
      const json = await resp.json();
      const ok = Boolean(resp.ok && json?.success);
      setActionFeedback({
        success: ok,
        message: json?.message || (ok ? 'Операция выполнена успешно.' : 'Ошибка выполнения операции.'),
      });
      return { ok, data: json?.data, message: json?.message };
    } catch (err: any) {
      const msg = err instanceof Error ? err.message : 'Сетевая ошибка при обращении к Управляющему Серверу.';
      setActionFeedback({ success: false, message: msg });
      return { ok: false, data: null, message: msg };
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckGameUpdates = async () => {
    if (!activeServer) return;
    const res = await runServerAction(
      'check_game',
      `/api/servers/${encodeURIComponent(activeServer.id)}/check-game-updates`,
      {
        nodeId: cfgNodeId.trim(),
        installPath: cfgInstallPath.trim(),
        gameType: cfgGameType,
      }
    );
    if (res.data) {
      setGameUpdateReport(res.data);
    }
  };

  const autoReadAttemptedKeyRef = useRef<string>('');

  const handleReadServerCfgFromNode = useCallback(
    async (
      silent = false,
      pathOverride?: { installPath?: string; modsPath?: string }
    ) => {
      if (!activeServer || !canManageNodeConfig) return;
      const targetNodeId = cfgNodeId.trim();
      if (!targetNodeId) return;
      const effectiveInstallPath = (
        pathOverride?.installPath !== undefined ? pathOverride.installPath : cfgInstallPath
      ).trim();

      const res = await runServerAction(
        'read_cfg',
        `/api/servers/${encodeURIComponent(activeServer.id)}/read-cfg`,
        {
          nodeId: targetNodeId,
          installPath: effectiveInstallPath,
          gameType: cfgGameType,
          port: cfgPort,
          rconPort: Number(cfgRconPort) > 0 ? Number(cfgRconPort) : undefined,
          configFile: cfgConfigFile.trim() || 'server.cfg',
          basicCfgFile: cfgBasicCfgFile.trim() || 'basic.cfg',
          profilesPath: cfgProfilesPath.trim() || 'profiles',
          bePath: cfgBePath.trim() || 'battleye',
        }
      );

      if (!res.ok || !res.data) {
        if (silent) {
          setActionFeedback(null);
        }
        return;
      }

      const d = res.data;
      markConfigDirty();
      if (d.installPath) setCfgInstallPath(String(d.installPath));
      if (d.gameType === 'arma2oa' || d.gameType === 'arma3') setCfgGameType(d.gameType);
      if (d.configFile) setCfgConfigFile(String(d.configFile));
      if (d.basicCfgFile) setCfgBasicCfgFile(String(d.basicCfgFile));
      if (d.profilesPath) setCfgProfilesPath(String(d.profilesPath));
      if (d.bePath) setCfgBePath(String(d.bePath));
      if (Number(d.port) > 0) setCfgPort(Number(d.port));
      if (Number(d.queryPort) > 0) setCfgQueryPort(Number(d.queryPort));
      if (Number(d.rconPort) > 0) setCfgRconPort(Number(d.rconPort));
      if (d.rconPassword !== undefined && d.rconPassword !== '') {
        setCfgRconPassword(String(d.rconPassword));
      }
      if (Number(d.maxPlayers) > 0) setCfgMaxPlayers(Number(d.maxPlayers));
      if (Array.isArray(d.mods) && d.mods.length > 0) {
        setCfgModsText(d.mods.join('; '));
      }
      if (Array.isArray(d.serverMods) && d.serverMods.length > 0) {
        setCfgServerModsText(d.serverMods.join('; '));
      }
      if (Array.isArray(d.extraArgs) && d.extraArgs.length > 0) {
        setCfgExtraArgsText(d.extraArgs.join(' '));
      }
      if (d.detailedSettings && typeof d.detailedSettings === 'object') {
        setDetailedSettings((prev) => ({
          ...prev,
          ...d.detailedSettings,
        }));
      }
      if (d.basicCfgSettings && typeof d.basicCfgSettings === 'object') {
        setBasicCfgSettings((prev) => ({
          ...prev,
          ...d.basicCfgSettings,
        }));
      }
      if (Array.isArray(d.missions) && d.missions.length > 0) {
        setMissions(d.missions);
      }
      if (d.cliFlags && typeof d.cliFlags === 'object') {
        setCliFlags((prev) => ({
          ...prev,
          ...d.cliFlags,
        }));
      }
      if (d.rawServerCfgText || d.rawBasicCfgText) {
        setRawOverrides((prev) => ({
          ...prev,
          serverCfgText: d.rawServerCfgText || prev.serverCfgText,
          basicCfgText: d.rawBasicCfgText || prev.basicCfgText,
        }));
      }
    },
    [
      activeServer,
      canManageNodeConfig,
      cfgNodeId,
      cfgInstallPath,
      cfgGameType,
      cfgPort,
      cfgRconPort,
      cfgConfigFile,
      cfgBasicCfgFile,
      cfgProfilesPath,
      cfgBePath,
      markConfigDirty,
    ]
  );

  // Автоматически считываем server.cfg / basic.cfg при подключении ноды к ещё не настроенному серверу
  useEffect(() => {
    if (!activeServer || !canManageNodeConfig) return;
    const nodeId = cfgNodeId.trim();
    if (!nodeId) return;
    const isConnected = nodes.some((n) => n.nodeId === nodeId && n.connected);
    if (!isConnected) return;
    const attemptKey = `${activeServer.id}:${nodeId}`;
    if (autoReadAttemptedKeyRef.current === attemptKey) return;
    const nc = activeServer.nodeConfig;
    const hasConfiguredDetails = Boolean(
      nc?.detailedSettings?.rconPassword ||
        nc?.rconPassword ||
        (Array.isArray(nc?.missions) && nc.missions.length > 0) ||
        (nc?.detailedSettings?.motd && nc.detailedSettings.motd.trim() !== '"Добро пожаловать на сервер!"')
    );
    if (!hasConfiguredDetails && !isDirtyRef.current) {
      autoReadAttemptedKeyRef.current = attemptKey;
      void handleReadServerCfgFromNode(true);
    }
  }, [activeServer, canManageNodeConfig, cfgNodeId, nodes, handleReadServerCfgFromNode]);

  const handleBatchNodeServersCheck = async () => {
    const targetServers = servers.filter((s) => Boolean(s.nodeId || s.nodeConfig?.nodeId));
    if (targetServers.length === 0) {
      setActionFeedback({
        success: false,
        message: 'Нет серверов с привязанным ID ноды для пакетного запроса.',
      });
      return;
    }
    const items = targetServers.map((s) => ({
      serverId: s.id,
      nodeId: s.nodeId || s.nodeConfig?.nodeId,
      action: 'check_game_updates',
      payload: {
        installPath: s.installPath || s.nodeConfig?.installPath || '',
        gameType: s.nodeConfig?.gameType || 'arma3',
      },
    }));
    await runServerAction('batch_check', '/api/servers/batch-action', { items });
    await loadNodes(false);
  };

  const handleCheckModsUpdates = async () => {
    if (!activeServer) return;
    const res = await runServerAction(
      'check_mods',
      `/api/servers/${encodeURIComponent(activeServer.id)}/check-mods-updates`,
      {
        nodeId: cfgNodeId.trim(),
        installPath: cfgInstallPath.trim(),
        modsPath: cfgModsPath.trim(),
      }
    );
    if (res.data) {
      setModsUpdateReport(res.data);
    }
    await onRefreshMods();
  };

  const handleStartServer = async () => {
    if (!activeServer) return;
    await runServerAction('start', `/api/servers/${encodeURIComponent(activeServer.id)}/start`, {
      nodeId: cfgNodeId.trim(),
      installPath: cfgInstallPath.trim(),
      modsPath: cfgModsPath.trim(),
      gameType: cfgGameType,
      port: cfgPort,
      queryPort: cfgQueryPort,
      rconPort: Number(cfgRconPort) > 0 ? Number(cfgRconPort) : undefined,
      rconPassword: detailedSettings.rconPassword || cfgRconPassword || undefined,
      configFile: cfgConfigFile.trim(),
      basicCfgFile: cfgBasicCfgFile.trim(),
      profilesPath: cfgProfilesPath.trim(),
      bePath: cfgBePath.trim(),
      mods: parseListInput(detailedSettings.loadMods || cfgModsText),
      serverMods: parseListInput(detailedSettings.loadServerMods || cfgServerModsText),
      extraArgs: (detailedSettings.additionalServerStartupParams || cfgExtraArgsText)
        .split(/\s+/)
        .map((x) => x.trim())
        .filter(Boolean),
      creatorDlcs,
      processPriority,
      serverCpuAffinity: serverCpuAffinity.trim(),
      hcCpuAffinity: hcCpuAffinity.trim(),
      rawOverrides,
      scheduler,
      discordWebhook,
      detailedSettings,
      basicCfgSettings,
      difficultySettings,
      missions,
      cliFlags,
    });
  };

  const handleRestartServer = async () => {
    if (!activeServer) return;
    await runServerAction('restart', `/api/servers/${encodeURIComponent(activeServer.id)}/restart`, {
      nodeId: cfgNodeId.trim(),
      installPath: cfgInstallPath.trim(),
      modsPath: cfgModsPath.trim(),
      gameType: cfgGameType,
      port: cfgPort,
      queryPort: cfgQueryPort,
      rconPort: Number(cfgRconPort) > 0 ? Number(cfgRconPort) : undefined,
      rconPassword: detailedSettings.rconPassword || cfgRconPassword || undefined,
      configFile: cfgConfigFile.trim(),
      basicCfgFile: cfgBasicCfgFile.trim(),
      profilesPath: cfgProfilesPath.trim(),
      bePath: cfgBePath.trim(),
      mods: parseListInput(detailedSettings.loadMods || cfgModsText),
      serverMods: parseListInput(detailedSettings.loadServerMods || cfgServerModsText),
      extraArgs: (detailedSettings.additionalServerStartupParams || cfgExtraArgsText)
        .split(/\s+/)
        .map((x) => x.trim())
        .filter(Boolean),
      creatorDlcs,
      processPriority,
      serverCpuAffinity: serverCpuAffinity.trim(),
      hcCpuAffinity: hcCpuAffinity.trim(),
      rawOverrides,
      scheduler,
      discordWebhook,
      detailedSettings,
      basicCfgSettings,
      difficultySettings,
      missions,
      cliFlags,
    });
  };

  const handleStopServer = async () => {
    if (!activeServer || !canManageNodeConfig) return;
    await runServerAction('stop', `/api/servers/${encodeURIComponent(activeServer.id)}/stop`, {
      nodeId: cfgNodeId.trim(),
    });
  };

  const handleUpdateGame = async () => {
    if (!activeServer || !canManageNodeConfig) return;
    await runServerAction('update_game', `/api/servers/${encodeURIComponent(activeServer.id)}/update-game`, {
      nodeId: cfgNodeId.trim(),
      installPath: cfgInstallPath.trim(),
      gameType: cfgGameType,
      branch: steamBranch,
      branchPassword: steamBranchPassword || undefined,
      validate: steamValidateFiles,
    });
  };

  const handleUpdateMods = async () => {
    if (!activeServer || !canManageNodeConfig) return;
    const modIds = modsList.map((m) => m.id);
    const workshopIds = modsList.map((m) => m.workshopId).filter((x): x is string => Boolean(x));
    const res = await runServerAction(
      'update_mods',
      `/api/servers/${encodeURIComponent(activeServer.id)}/mods/update`,
      {
        nodeId: cfgNodeId.trim(),
        installPath: cfgInstallPath.trim(),
        modsPath: cfgModsPath.trim(),
        gameType: cfgGameType,
        modIds,
        mods: parseListInput(cfgModsText),
        workshopIds,
        linkMode: modLinkMode,
        cleanupUnusedKeys,
      }
    );
    if (res.ok) {
      onModsUpdated(modIds);
    }
  };

  const handleStartHc = async () => {
    if (!activeServer || !canManageNodeConfig) return;
    await runServerAction('start_hc', `/api/servers/${encodeURIComponent(activeServer.id)}/start-hc`, {
      nodeId: cfgNodeId.trim(),
      installPath: cfgInstallPath.trim(),
      gameType: cfgGameType,
      port: cfgPort,
      count: Math.max(1, cfgHcCount || 1),
      profilesPath: cfgProfilesPath.trim(),
      hcMods: parseListInput(cfgHcModsText),
      processPriority,
      hcCpuAffinity: hcCpuAffinity.trim(),
    });
  };

  const saveFullNodeConfig = async () => {
    if (!activeServer || !canManageNodeConfig) return;

    const snapshot = buildCurrentNodeConfigSnapshot();
    const payload = {
      ...snapshot,
      ip: activeServer.ip || '127.0.0.1',
      name: detailedSettings.serverName || activeServer.name,
      generatedServerCfgText:
        rawOverrides.useRawServerCfg && rawOverrides.serverCfgText.trim()
          ? rawOverrides.serverCfgText
          : generateServerCfgContent(detailedSettings, missions),
      generatedBasicCfgText:
        rawOverrides.useRawBasicCfg && rawOverrides.basicCfgText.trim()
          ? rawOverrides.basicCfgText
          : generateBasicCfgContent(basicCfgSettings),
      generatedProfileCfgText:
        rawOverrides.useRawProfileCfg && rawOverrides.profileCfgText.trim()
          ? rawOverrides.profileCfgText
          : generateArmaProfileContent(difficultySettings),
      applyToNode: true,
    };

    const res = await runServerAction(
      'save_config',
      `/api/servers/${encodeURIComponent(activeServer.id)}/node-config`,
      payload,
      'PUT'
    );

    if (res.ok) {
      const savedNodeConfig = (res.data?.nodeConfig || snapshot) as ArmaServerNodeConfig;
      const updatedServer: ArmaServer = {
        ...activeServer,
        name: detailedSettings.serverName || activeServer.name,
        port: savedNodeConfig.port ?? activeServer.port,
        rconPort: savedNodeConfig.rconPort ?? activeServer.rconPort,
        maxPlayers: savedNodeConfig.maxPlayers ?? activeServer.maxPlayers,
        gameType: cfgGameType === 'arma2oa' ? 'Arma 2' : 'Arma 3',
        nodeId: savedNodeConfig.nodeId ?? payload.nodeId,
        installPath: savedNodeConfig.installPath ?? payload.installPath,
        modsPath: savedNodeConfig.modsPath ?? payload.modsPath,
        isAutoStart:
          savedNodeConfig.isAutoStart !== undefined
            ? savedNodeConfig.isAutoStart
            : payload.isAutoStart,
        nodeConfig: savedNodeConfig,
      };
      lastHydratedServerIdRef.current = updatedServer.id;
      lastHydratedConfigSigRef.current = buildServerConfigSig(updatedServer);
      isDirtyRef.current = false;
      setHasUnsavedChanges(false);
      setIsCustomNodeIdMode(false);
      onServerConfigSaved?.(updatedServer);
      void loadNodes(true);
    }
  };

  const handleSaveFullNodeConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    await saveFullNodeConfig();
  };

  const availableNodesList = useMemo(() => {
    const map = new Map<string, NodeSummary>();
    for (const n of nodes) {
      if (n && n.nodeId) map.set(n.nodeId, n);
    }
    for (const srv of servers) {
      const nid = String(srv.nodeId || srv.nodeConfig?.nodeId || '').trim();
      if (nid && !map.has(nid)) {
        map.set(nid, {
          nodeId: nid,
          connected: false,
          cpuLoad: 0,
          ramUsage: 0,
          uptime: 0,
          activeServers: [],
        });
      }
    }
    const cleanCfg = cfgNodeId.trim();
    if (cleanCfg && !map.has(cleanCfg)) {
      map.set(cleanCfg, {
        nodeId: cleanCfg,
        connected: false,
        cpuLoad: 0,
        ramUsage: 0,
        uptime: 0,
        activeServers: [],
      });
    }
    if (map.size === 0) {
      map.set('node-default', {
        nodeId: 'node-default',
        connected: false,
        cpuLoad: 0,
        ramUsage: 0,
        uptime: 0,
        activeServers: [],
      });
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      return a.nodeId.localeCompare(b.nodeId);
    });
  }, [nodes, servers, cfgNodeId]);

  const computeNextFreePortsForNode = useCallback(
    (targetNodeId: string) => {
      const nodeServers = servers.filter(
        (s) => String(s.nodeId || s.nodeConfig?.nodeId || 'node-default').trim() === targetNodeId
      );
      const usedPorts = new Set(nodeServers.map((s) => Number(s.nodeConfig?.port ?? s.port) || 2302));
      let nextPort = 2302;
      while (usedPorts.has(nextPort)) {
        nextPort += 100;
      }
      const nextRconPort = nextPort + 4;
      const sampleOnNode = nodeServers[0];
      return {
        port: nextPort,
        rconPort: nextRconPort,
        configFile: nextPort === 2302 ? 'server.cfg' : `server_${nextPort}.cfg`,
        profilesPath: nextPort === 2302 ? 'profiles' : `profiles_${nextPort}`,
        installPath:
          sampleOnNode?.installPath ||
          sampleOnNode?.nodeConfig?.installPath ||
          'C:\\Servers\\Arma3Server',
        modsPath:
          sampleOnNode?.modsPath ||
          sampleOnNode?.nodeConfig?.modsPath ||
          'C:\\Servers\\Arma3Server\\Mods',
        nextIndex: nodeServers.length + 1,
      };
    },
    [servers]
  );

  const openAddServerOnNodeModal = useCallback(
    (preferredNodeId?: string) => {
      const targetNode =
        preferredNodeId ||
        cfgNodeId.trim() ||
        availableNodesList[0]?.nodeId ||
        'node-default';
      const suggested = computeNextFreePortsForNode(targetNode);
      setNewSrvNodeId(targetNode);
      setNewSrvName(`Arma 3 Server #${suggested.nextIndex}`);
      setNewSrvGameType('arma3');
      setNewSrvPort(suggested.port);
      setNewSrvRconPort(suggested.rconPort);
      setNewSrvRconPassword('');
      setNewSrvInstallPath(suggested.installPath);
      setNewSrvModsPath(suggested.modsPath);
      setNewSrvConfigFile(suggested.configFile);
      setNewSrvProfilesPath(suggested.profilesPath);
      setNewSrvAutoStart(true);
      setNewSrvError('');
      setShowAddNodeServerModal(true);
    },
    [cfgNodeId, availableNodesList, computeNextFreePortsForNode]
  );

  const handleCreateServerOnNode = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = newSrvName.trim();
    const cleanNodeId = newSrvNodeId.trim() || 'node-default';
    if (!cleanName) {
      setNewSrvError('Укажите название сервера.');
      return;
    }
    const cleanPort = Number(newSrvPort) || 2302;
    const cleanRconPort = Number(newSrvRconPort) || cleanPort + 4;
    const cleanInstall = newSrvInstallPath.trim();
    const cleanMods = newSrvModsPath.trim();
    const cleanCfgFile = newSrvConfigFile.trim() || `server_${cleanPort}.cfg`;
    const cleanProfiles = newSrvProfilesPath.trim() || `profiles_${cleanPort}`;
    const serverId = `srv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const initialDetailed = createDefaultArmaDetailedSettings({
      serverName: cleanName,
      rconPassword: newSrvRconPassword,
      playerLimit: 64,
    });
    const initialBasic = createDefaultArmaBasicCfgSettings();
    const initialDiff = createDefaultArmaDifficultySettings();
    const initialNodeConfig: ArmaServerNodeConfig = {
      nodeId: cleanNodeId,
      gameType: newSrvGameType,
      installPath: cleanInstall,
      modsPath: cleanMods,
      port: cleanPort,
      queryPort: cleanPort + 1,
      rconPort: cleanRconPort,
      rconPassword: newSrvRconPassword || undefined,
      maxPlayers: 64,
      configFile: cleanCfgFile,
      basicCfgFile: cleanPort === 2302 ? 'basic.cfg' : `basic_${cleanPort}.cfg`,
      profilesPath: cleanProfiles,
      bePath: cleanPort === 2302 ? 'battleye' : `battleye_${cleanPort}`,
      mods: [],
      serverMods: [],
      extraArgs: ['-autoInit', '-enableHT'],
      headlessClientsCount: 0,
      hcMods: [],
      isAutoStart: newSrvAutoStart,
      autoRestart: true,
      detailedSettings: initialDetailed,
      basicCfgSettings: initialBasic,
      difficultySettings: initialDiff,
      missions: [],
      cliFlags: createDefaultArmaCliFlags(),
    };

    setIsCreatingNodeServer(true);
    setNewSrvError('');
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...getActiveAdminAuthHeaders(),
      };
      if (adminId) headers['X-Arma-Admin-Id'] = adminId;
      if (adminLogin) headers['X-Admin-Login'] = adminLogin;

      if (newSrvAttachExisting && cleanInstall) {
        // Безопасное подключение уже существующего/запущенного сервера к ноде БЕЗ перезапуска и БЕЗ перезаписи server.cfg
        const attachResp = await fetch(
          `${apiBaseUrl}/api/nodes/${encodeURIComponent(cleanNodeId)}/attach-server`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              serverId,
              name: cleanName,
              ip: newSrvIp.trim() || '127.0.0.1',
              port: cleanPort,
              rconPort: cleanRconPort,
              rconPassword: newSrvRconPassword,
              gameType: newSrvGameType,
              installPath: cleanInstall,
              modsPath: cleanMods || cleanInstall,
              configFile: cleanCfgFile,
              profilesPath: cleanProfiles,
              isAutoStart: newSrvAutoStart,
            }),
          }
        );
        const attachJson = await attachResp.json().catch(() => ({}));
        if (!attachResp.ok || attachJson?.success === false) {
          throw new Error(
            attachJson?.error || attachJson?.message || 'Ошибка подключения существующего сервера на ноде.'
          );
        }
        const attachedSrv: ArmaServer = {
          id: attachJson?.data?.serverId || serverId,
          name: cleanName,
          ip: newSrvIp.trim() || '127.0.0.1',
          port: cleanPort,
          rconPort: cleanRconPort,
          rconPassword: newSrvRconPassword,
          playersOnline: 0,
          maxPlayers: 64,
          currentMap: '',
          mission: '',
          gameType: newSrvGameType === 'arma2oa' ? 'Arma 2' : 'Arma 3',
          status: attachJson?.data?.attachedPid ? 'online' : 'offline',
          isOnline: Boolean(attachJson?.data?.attachedPid),
          enabled: true,
          uptime: attachJson?.data?.attachedPid ? 'Онлайн' : 'Офлайн',
          queryLatencyMs: 0,
          lastQueryTime: new Date().toISOString(),
          nodeId: cleanNodeId,
          installPath: cleanInstall,
          modsPath: cleanMods || cleanInstall,
          isAutoStart: newSrvAutoStart,
          nodeConfig: {
            ...initialNodeConfig,
            detailedSettings: { ...initialDetailed, manageCfgs: false },
          },
          ...(attachJson?.data?.server && typeof attachJson.data.server === 'object'
            ? attachJson.data.server
            : {}),
        };
        onServerCreated?.(attachedSrv);
        setActiveServerId(attachedSrv.id);
        onSelectServer?.(attachedSrv.id);
        setShowAddNodeServerModal(false);
        setActionFeedback({
          success: true,
          message:
            attachJson?.message ||
            `Существующий сервер «${cleanName}» подключён к ноде «${cleanNodeId}» без перезапуска.`,
        });
        void loadNodes(true);
        return;
      }

      const createResp = await fetch(`${apiBaseUrl}/api/servers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: serverId,
          name: cleanName,
          ip: newSrvIp.trim() || '127.0.0.1',
          port: cleanPort,
          rconPort: cleanRconPort,
          rconPassword: newSrvRconPassword,
          maxPlayers: 64,
          gameType: newSrvGameType === 'arma2oa' ? 'Arma 2' : 'Arma 3',
          nodeId: cleanNodeId,
          installPath: cleanInstall,
          modsPath: cleanMods,
          isAutoStart: newSrvAutoStart,
          enabled: true,
          allowNew: true,
          isExplicitAdminSave: true,
          skipRconProbe: true,
          nodeConfig: initialNodeConfig,
        }),
      });
      const createJson = await createResp.json();
      if (!createResp.ok || createJson?.success === false) {
        throw new Error(createJson?.error || createJson?.message || 'Ошибка создания сервера на ноде.');
      }

      // Сохраняем конфигурацию в БД без перезаписи файлов на диске по умолчанию
      await fetch(`${apiBaseUrl}/api/servers/${encodeURIComponent(serverId)}/node-config`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          ...initialNodeConfig,
          ip: newSrvIp.trim() || '127.0.0.1',
          name: cleanName,
          generatedServerCfgText: generateServerCfgContent(initialDetailed, []),
          generatedBasicCfgText: generateBasicCfgContent(initialBasic),
          generatedProfileCfgText: generateArmaProfileContent(initialDiff),
          applyToNode: false,
        }),
      }).catch(() => {});

      const createdRecord: ArmaServer = {
        id: serverId,
        name: cleanName,
        ip: newSrvIp.trim() || '127.0.0.1',
        port: cleanPort,
        rconPort: cleanRconPort,
        rconPassword: newSrvRconPassword,
        playersOnline: 0,
        maxPlayers: 64,
        currentMap: '',
        mission: '',
        gameType: newSrvGameType === 'arma2oa' ? 'Arma 2' : 'Arma 3',
        status: 'offline',
        isOnline: false,
        enabled: true,
        uptime: 'Офлайн',
        queryLatencyMs: 0,
        lastQueryTime: new Date().toISOString(),
        nodeId: cleanNodeId,
        installPath: cleanInstall,
        modsPath: cleanMods,
        isAutoStart: newSrvAutoStart,
        nodeConfig: initialNodeConfig,
        ...(createJson?.server && typeof createJson.server === 'object' ? createJson.server : {}),
      };

      onServerCreated?.(createdRecord);
      setActiveServerId(createdRecord.id);
      onSelectServer?.(createdRecord.id);
      setShowAddNodeServerModal(false);
      setActionFeedback({
        success: true,
        message: `Сервер "${cleanName}" добавлен на ноду "${cleanNodeId}" (порт ${cleanPort}).`,
      });
      void loadNodes(true);
    } catch (err: any) {
      setNewSrvError(err instanceof Error ? err.message : 'Не удалось создать сервер на ноде.');
    } finally {
      setIsCreatingNodeServer(false);
    }
  };

  // === Обработчики обнаружения и подключения существующих серверов ===
  const openDiscoverServersModal = useCallback(
    (preselectedNodeId?: string) => {
      const onlineNode = nodes.find((n) => n.connected)?.nodeId;
      const target =
        preselectedNodeId ||
        (cfgNodeId && nodes.some((n) => n.nodeId === cfgNodeId && n.connected) ? cfgNodeId : '') ||
        onlineNode ||
        availableNodesList[0]?.nodeId ||
        '';
      setDiscoverNodeId(target);
      setDiscoverError('');
      setDiscoveredServers([]);
      setShowDiscoverModal(true);
    },
    [nodes, cfgNodeId, availableNodesList]
  );

  const handleScanNodeForServers = async (targetNodeOverride?: string) => {
    const targetNode = (targetNodeOverride || discoverNodeId).trim();
    if (!targetNode) {
      setDiscoverError('Выберите подключённую (ONLINE) ноду для сканирования.');
      return;
    }
    setIsDiscovering(true);
    setDiscoverError('');
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...getActiveAdminAuthHeaders(),
      };
      if (adminId) headers['X-Arma-Admin-Id'] = adminId;
      if (adminLogin) headers['X-Admin-Login'] = adminLogin;

      const resp = await fetch(
        `${apiBaseUrl}/api/nodes/${encodeURIComponent(targetNode)}/discover-servers`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            scanPaths: parseListInput(discoverScanPaths),
            includeStoppedFolders: true,
          }),
        }
      );
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || json?.success === false) {
        throw new Error(json?.error || json?.message || 'Ошибка поиска серверов на ноде.');
      }
      const list = Array.isArray(json?.data?.servers) ? json.data.servers : [];
      setDiscoveredServers(list);
      if (list.length === 0) {
        setDiscoverError(
          'Запущенные процессы Arma не обнаружены. Укажите корневую папку серверов ниже (например, C:\\Servers), чтобы найти установленные серверы.'
        );
      }
    } catch (err: any) {
      setDiscoverError(err instanceof Error ? err.message : 'Ошибка сканирования ноды.');
    } finally {
      setIsDiscovering(false);
    }
  };

  const handleAttachDiscoveredServer = async (item: any, itemKey: string, bindExistingId?: string) => {
    const targetNode = discoverNodeId.trim();
    if (!targetNode) return;
    setAttachingKey(itemKey);
    setDiscoverError('');
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...getActiveAdminAuthHeaders(),
      };
      if (adminId) headers['X-Arma-Admin-Id'] = adminId;
      if (adminLogin) headers['X-Admin-Login'] = adminLogin;

      const existingSrv = bindExistingId
        ? servers.find((s) => s.id === bindExistingId)
        : undefined;
      const existingInstallPath = String(
        existingSrv?.installPath || (existingSrv as any)?.nodeConfig?.installPath || ''
      ).trim();
      const resolvedInstallPath = String(
        attachPathMap[itemKey] !== undefined
          ? attachPathMap[itemKey]
          : item.installPath || existingInstallPath
      ).trim();
      const resolvedIp = existingSrv
        ? String(existingSrv.ip || attachIpMap[itemKey] || '127.0.0.1').trim()
        : (attachIpMap[itemKey] || '127.0.0.1').trim() || '127.0.0.1';
      const defaultGameLabel =
        item.gameType === 'arma2oa'
          ? 'Arma 2 OA'
          : item.gameType === 'reforger'
          ? 'Arma Reforger'
          : 'Arma 3';

      const resp = await fetch(
        `${apiBaseUrl}/api/nodes/${encodeURIComponent(targetNode)}/attach-server`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            serverId: bindExistingId || undefined,
            preserveExistingConnection: Boolean(bindExistingId),
            pid: item.pid || undefined,
            name: existingSrv
              ? existingSrv.name
              : item.hostname || `${defaultGameLabel} :${item.port || 2302}`,
            ip: resolvedIp,
            port: existingSrv ? Number(existingSrv.port) || 2302 : Number(item.port) || 2302,
            rconPort: existingSrv
              ? (Number(existingSrv.rconPort) > 0 ? Number(existingSrv.rconPort) : undefined)
              : (Number(item.rconPort) > 0 ? Number(item.rconPort) : undefined),
            rconPassword: existingSrv
              ? (existingSrv.rconPassword || item.rconPassword || undefined)
              : (item.rconPassword || undefined),
            maxPlayers: existingSrv
              ? Number(existingSrv.maxPlayers) || 64
              : Number(item.maxPlayers) || 64,
            gameType: existingSrv
              ? existingSrv.gameType || item.gameType || 'arma3'
              : item.gameType || 'arma3',
            executable: item.executable || '',
            installPath: resolvedInstallPath,
            modsPath: resolvedInstallPath || item.modsPath || '',
            configFile: item.configFile || 'server.cfg',
            basicCfgFile: item.basicCfgFile || 'basic.cfg',
            profilesPath: item.profilesPath || 'profiles',
            bePath: item.bePath || '',
            mods: Array.isArray(item.mods) ? item.mods : [],
            serverMods: Array.isArray(item.serverMods) ? item.serverMods : [],
            isAutoStart: true,
          }),
        }
      );
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || json?.success === false) {
        throw new Error(json?.error || json?.message || 'Не удалось подключить сервер.');
      }
      const srvData = json?.data?.server;
      if (srvData && srvData.id) {
        if (bindExistingId) {
          onServerConfigSaved?.(srvData);
        } else {
          onServerCreated?.(srvData);
        }
        setActiveServerId(srvData.id);
        onSelectServer?.(srvData.id);
      }
      setActionFeedback({
        success: true,
        message:
          json?.message ||
          `Сервер успешно подключён к ноде «${targetNode}» без перезапуска.`,
      });
      void loadNodes(true);
      void handleScanNodeForServers(targetNode);
    } catch (err: any) {
      setDiscoverError(err instanceof Error ? err.message : 'Ошибка подключения сервера.');
    } finally {
      setAttachingKey(null);
    }
  };

  // === Обработчики чистой установки сервера с нуля ===
  const openCleanInstallModal = useCallback(
    (preselectedNodeId?: string) => {
      const onlineNode = nodes.find((n) => n.connected)?.nodeId;
      const target =
        preselectedNodeId ||
        (cfgNodeId && nodes.some((n) => n.nodeId === cfgNodeId && n.connected) ? cfgNodeId : '') ||
        onlineNode ||
        availableNodesList[0]?.nodeId ||
        '';
      const suggested = computeNextFreePortsForNode(target || 'node-default');
      setCiNodeId(target);
      setCiPort(suggested.port);
      setCiRconPort(suggested.rconPort);
      setCiInstallPath(suggested.installPath || `C:\\Servers\\Arma3_${suggested.port}`);
      setCiModsPath(suggested.modsPath || `C:\\Servers\\Arma3_${suggested.port}\\Mods`);
      setCiName(`Arma 3 Server :${suggested.port}`);
      setCiError('');
      setCiLogs([]);
      setCiPercent(0);
      setCiGuardRequired(false);
      setCiGuardCode('');
      setShowCleanInstallModal(true);
    },
    [nodes, cfgNodeId, availableNodesList, computeNextFreePortsForNode]
  );

  // Живой поллинг логов SteamCMD во время чистой установки
  useEffect(() => {
    if (!showCleanInstallModal || !isCleanInstalling || !ciNodeId.trim()) return;
    const poll = async () => {
      try {
        const resp = await fetch(
          `${apiBaseUrl}/api/nodes/${encodeURIComponent(ciNodeId.trim())}/steamcmd-logs`,
          { headers: getActiveAdminAuthHeaders() }
        );
        if (!resp.ok) return;
        const json = await resp.json().catch(() => null);
        if (json?.success && json.data) {
          const lines = Array.isArray(json.data.logs)
            ? json.data.logs
            : Array.isArray(json.data.lines)
            ? json.data.lines
            : [];
          setCiLogs(lines);
          if (typeof json.data.percent === 'number') setCiPercent(json.data.percent);
          setCiGuardRequired(Boolean(json.data.guardRequired));
        }
      } catch {}
    };
    void poll();
    const timer = setInterval(() => void poll(), 1500);
    return () => clearInterval(timer);
  }, [showCleanInstallModal, isCleanInstalling, ciNodeId, apiBaseUrl]);

  const handleSubmitCleanInstallGuard = async () => {
    if (!ciNodeId.trim() || !ciGuardCode.trim()) return;
    setIsSendingCiGuard(true);
    try {
      await fetch(`${apiBaseUrl}/api/nodes/${encodeURIComponent(ciNodeId.trim())}/steam-guard`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
        body: JSON.stringify({ code: ciGuardCode.trim() }),
      });
      setCiGuardCode('');
      setCiGuardRequired(false);
    } finally {
      setIsSendingCiGuard(false);
    }
  };

  const handleRunCleanInstall = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetNode = ciNodeId.trim();
    if (!targetNode) {
      setCiError('Выберите подключённую (ONLINE) ноду для установки.');
      return;
    }
    if (!ciInstallPath.trim()) {
      setCiError('Укажите папку установки сервера (installPath).');
      return;
    }
    setIsCleanInstalling(true);
    setCiError('');
    setCiLogs([`Отправка команды чистой установки на ноду «${targetNode}»...`]);
    setCiPercent(2);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...getActiveAdminAuthHeaders(),
      };
      if (adminId) headers['X-Arma-Admin-Id'] = adminId;
      if (adminLogin) headers['X-Admin-Login'] = adminLogin;

      const resp = await fetch(
        `${apiBaseUrl}/api/nodes/${encodeURIComponent(targetNode)}/install-server`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            name: ciName.trim() || 'Arma Server',
            ip: ciIp.trim() || '127.0.0.1',
            gameType: ciGameType,
            branch: ciBranch.trim() || 'public',
            branchPassword: ciBranchPassword.trim(),
            installPath: ciInstallPath.trim(),
            modsPath: ciModsPath.trim() || ciInstallPath.trim(),
            port: Number(ciPort) || 2302,
            rconPort: Number(ciRconPort) || 2306,
            rconPassword: ciRconPassword.trim(),
            maxPlayers: Number(ciMaxPlayers) || 64,
            steamLogin: ciSteamLogin.trim() || 'anonymous',
            steamPassword: ciSteamPassword,
            workshopModIds: parseListInput(ciWorkshopMods).filter((x) => /^\d+$/.test(x)),
            validate: ciValidate,
            autoStartAfterInstall: ciAutoStartAfter,
            isAutoStart: true,
          }),
        }
      );
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || json?.success === false) {
        throw new Error(json?.error || json?.message || 'Ошибка чистой установки сервера.');
      }
      setCiPercent(100);
      if (json?.data?.server) {
        onServerCreated?.(json.data.server);
        setActiveServerId(json.data.server.id);
        onSelectServer?.(json.data.server.id);
      }
      setActionFeedback({
        success: true,
        message:
          json?.message ||
          `Сервер «${ciName.trim()}» полностью установлен с нуля на ноде «${targetNode}» и добавлен в панель!`,
      });
      void loadNodes(true);
      setShowCleanInstallModal(false);
    } catch (err: any) {
      setCiError(err instanceof Error ? err.message : 'Ошибка установки сервера.');
    } finally {
      setIsCleanInstalling(false);
    }
  };

  const handleDeleteNodeServer = async (targetId: string) => {
    if (!targetId || !canManageNodeConfig) return;
    setIsDeletingServer(true);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...getActiveAdminAuthHeaders(),
      };
      if (adminId) headers['X-Arma-Admin-Id'] = adminId;
      if (adminLogin) headers['X-Admin-Login'] = adminLogin;

      const resp = await fetch(`${apiBaseUrl}/api/servers/${encodeURIComponent(targetId)}`, {
        method: 'DELETE',
        headers,
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || json?.success === false) {
        throw new Error(json?.error || json?.message || 'Не удалось убрать сервер из панели.');
      }
      setConfirmDeleteServerId(null);
      setActionFeedback({
        success: true,
        message:
          json?.message ||
          'Сервер убран из панели. Файлы сервера, конфиги и моды на диске ноды НЕ удалены.',
      });
      onServerDeleted?.(targetId);
      void loadNodes(true);
    } catch (err: any) {
      setActionFeedback({
        success: false,
        message: err instanceof Error ? err.message : 'Ошибка удаления сервера.',
      });
    } finally {
      setIsDeletingServer(false);
    }
  };

  const handleAddMod = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newModName.trim()) return;
    setIsAddingMod(true);
    try {
      const reqInit: RequestInit = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getActiveAdminAuthHeaders(),
        },
        body: JSON.stringify({
          name: newModName.trim(),
          modType: newModType,
          workshopId: newModType === 'workshop' ? newModWorkshopId.trim() : '',
        }),
      };
      let resp: Response;
      try {
        resp = await fetch(`${apiBaseUrl}/api/mods`, reqInit);
      } catch (networkErr) {
        if (
          apiBaseUrl &&
          typeof window !== 'undefined' &&
          (window.location.protocol === 'http:' || window.location.protocol === 'https:')
        ) {
          resp = await fetch('/api/mods', reqInit);
        } else {
          throw networkErr;
        }
      }
      const json = await resp.json();
      if (resp.ok && json?.success) {
        setNewModName('');
        setNewModWorkshopId('');
        await onRefreshMods();
      }
    } finally {
      setIsAddingMod(false);
    }
  };

  if (!canControlNodes) {
    return (
      <div className="rounded-2xl bg-slate-900 border border-rose-500/30 p-6 text-center space-y-2">
        <ShieldAlert className="w-8 h-8 text-rose-400 mx-auto" />
        <h3 className="text-sm font-bold text-white">Недостаточно прав доступа</h3>
        <p className="text-xs text-slate-400">
          Управление серверами и нодами доступно только администраторам с соответствующим разрешением.
        </p>
      </div>
    );
  }

  const pendingModsCount = modsList.filter((m) => m.is_update_available === true).length;

  return (
    <div className="space-y-4">
      {/* 1. МОНИТОРИНГ ПОДКЛЮЧЕННЫХ УЗЛОВ (НОД) */}
      <div className="rounded-2xl bg-slate-900/90 border border-slate-800 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-2">
            <Cpu className="w-4 h-4 text-amber-400 shrink-0" />
            <h2 className="text-sm font-bold text-white">
              Удаленные узлы (Ноды) и серверная инфраструктура
            </h2>
            <span className="px-2 py-0.5 rounded bg-slate-800 text-[11px] font-mono text-slate-300">
              Онлайн: {nodes.filter((n) => n.connected).length} / {nodes.length}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShowAddNodeModal(true)}
              className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-extrabold text-xs cursor-pointer shadow transition-all"
            >
              <PackagePlus className="w-3.5 h-3.5" />
              <span>Добавить ноду</span>
            </button>

            {canManageNodeConfig && (
              <>
                <button
                  type="button"
                  onClick={() => openDiscoverServersModal()}
                  title="Найти уже запущенные или установленные на ноде серверы Arma и подключить их без перезапуска"
                  className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 font-bold text-xs cursor-pointer transition-all"
                >
                  <Search className="w-3.5 h-3.5 text-cyan-400" />
                  <span>Найти работающие серверы</span>
                </button>

                <button
                  type="button"
                  onClick={() => openAddServerOnNodeModal()}
                  title="Подключить уже установленный/запущенный сервер к ноде по пути на диске"
                  className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 font-bold text-xs cursor-pointer transition-all"
                >
                  <Link2 className="w-3.5 h-3.5 text-emerald-400" />
                  <span>+ Подключить сервер</span>
                </button>

                <button
                  type="button"
                  onClick={() => openCleanInstallModal()}
                  title="Полная чистая установка нового сервера Arma 3 / Arma 2 OA с нуля через SteamCMD на развернутой ноде"
                  className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-violet-500/20 hover:bg-violet-500/30 border border-violet-500/40 text-violet-200 font-bold text-xs cursor-pointer transition-all"
                >
                  <DownloadCloud className="w-3.5 h-3.5 text-violet-400" />
                  <span>Установить с нуля</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => void handleBatchNodeServersCheck()}
              disabled={busyAction !== null}
              title="Пакетный API-запрос ко всем серверам нод за один HTTP-вызов"
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-xs text-sky-300 font-semibold cursor-pointer disabled:opacity-50"
            >
              <Activity className={`w-3.5 h-3.5 ${busyAction === 'batch_check' ? 'animate-pulse text-sky-400' : ''}`} />
              <span>Пакетный опрос API</span>
            </button>

            <button
              type="button"
              onClick={() => void loadNodes(false)}
              disabled={isLoadingNodes}
              className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs text-slate-200 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingNodes ? 'animate-spin text-amber-400' : ''}`} />
              <span>Обновить статус нод</span>
            </button>
          </div>
        </div>

        {nodes.length === 0 ? (
          <div className="rounded-xl bg-slate-950/70 border border-slate-800/80 p-3 text-xs text-slate-400 flex items-center justify-between">
            <span>Подключенные удаленные агенты (Ноды) не обнаружены. Привяжите nodeId к серверу или запустите агента.</span>
            <span className="font-mono text-[11px] text-slate-500">ws://host:3000/ws/node</span>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {nodes.map((node) => {
              const boundServers = servers.filter(
                (s) => String(s.nodeId || s.nodeConfig?.nodeId || '').trim() === node.nodeId
              );
              return (
                <div
                  key={node.nodeId}
                  className={`rounded-xl border p-3 text-xs space-y-2 ${
                    node.connected
                      ? 'bg-emerald-500/5 border-emerald-500/30'
                      : 'bg-slate-950 border-slate-800'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center space-x-2">
                      {node.connected ? (
                        <Wifi className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <WifiOff className="w-3.5 h-3.5 text-slate-500" />
                      )}
                      <span className="font-mono font-bold text-white">{node.nodeId}</span>
                    </div>
                    <div className="flex items-center space-x-1.5">
                      {canManageNodeConfig && (
                        <>
                          {node.connected && (
                            <button
                              type="button"
                              onClick={() => {
                                openDiscoverServersModal(node.nodeId);
                                void handleScanNodeForServers(node.nodeId);
                              }}
                              title={`Найти уже запущенные серверы на ноде ${node.nodeId}`}
                              className="px-2 py-0.5 rounded bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-300 text-[10px] font-bold cursor-pointer"
                            >
                              Найти
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => openAddServerOnNodeModal(node.nodeId)}
                            title={`Подключить существующий сервер на ноде ${node.nodeId}`}
                            className="px-2 py-0.5 rounded bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold cursor-pointer"
                          >
                            + Сервер
                          </button>
                          {node.connected && (
                            <button
                              type="button"
                              onClick={() => openCleanInstallModal(node.nodeId)}
                              title={`Полная чистая установка сервера с нуля на ноде ${node.nodeId}`}
                              className="px-2 py-0.5 rounded bg-violet-500/15 hover:bg-violet-500/25 border border-violet-500/40 text-violet-300 text-[10px] font-bold cursor-pointer"
                            >
                              С нуля
                            </button>
                          )}
                        </>
                      )}
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                          node.connected
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                            : 'bg-slate-800 text-slate-400 border border-slate-700'
                        }`}
                      >
                        {node.connected ? 'ONLINE' : 'OFFLINE'}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-1.5 text-[11px] font-mono text-slate-300">
                    <div className="bg-slate-950/80 rounded px-2 py-1 border border-slate-800/70">
                      CPU: <span className="text-amber-300">{node.cpuLoad}%</span>
                    </div>
                    <div className="bg-slate-950/80 rounded px-2 py-1 border border-slate-800/70">
                      RAM: <span className="text-sky-300">{node.ramUsage}%</span>
                    </div>
                    <div className="bg-slate-950/80 rounded px-2 py-1 border border-slate-800/70">
                      Up: <span className="text-emerald-300">{formatNodeUptime(node.uptime)}</span>
                    </div>
                  </div>

                  {boundServers.length > 0 && (
                    <div className="pt-1 border-t border-slate-800/70 space-y-1">
                      <div className="text-[10px] text-slate-400 font-semibold">
                        Серверы на ноде ({boundServers.length}):
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {boundServers.map((bs) => {
                          const isSelectedSrv = bs.id === activeServer?.id;
                          const isProcRunning =
                            Array.isArray(node.activeServers) && node.activeServers.includes(bs.id);
                          return (
                            <button
                              key={bs.id}
                              type="button"
                              onClick={() => {
                                setActiveServerId(bs.id);
                                onSelectServer?.(bs.id);
                              }}
                              className={`inline-flex items-center space-x-1 px-2 py-0.5 rounded text-[10px] font-mono border cursor-pointer transition-colors ${
                                isSelectedSrv
                                  ? 'bg-amber-500/20 border-amber-500/50 text-amber-200 font-bold'
                                  : 'bg-slate-900/90 border-slate-800 text-slate-300 hover:border-slate-600'
                              }`}
                            >
                              <span
                                className={`w-1.5 h-1.5 rounded-full ${
                                  isProcRunning || bs.isOnline ? 'bg-emerald-400' : 'bg-slate-500'
                                }`}
                              />
                              <span className="truncate max-w-[130px]">{bs.name}</span>
                              <span className="text-slate-500">:{bs.nodeConfig?.port ?? bs.port}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <AddNodeModal
        isOpen={showAddNodeModal}
        apiBaseUrl={apiBaseUrl}
        adminId={adminId}
        adminLogin={adminLogin}
        onClose={() => {
          setShowAddNodeModal(false);
          void loadNodes();
        }}
      />

      {showAddNodeServerModal && (
        <div className="fixed inset-0 z-[130] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <form
            onSubmit={handleCreateServerOnNode}
            className="w-full max-w-lg rounded-2xl bg-slate-900 border border-slate-700 shadow-2xl p-5 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between pb-2 border-b border-slate-800">
              <div className="flex items-center space-x-2">
                <Link2 className="w-4 h-4 text-emerald-400" />
                <h3 className="text-sm font-bold text-white">
                  Подключить существующий сервер на ноде
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowAddNodeServerModal(false)}
                className="text-slate-400 hover:text-white px-2 py-1 rounded cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="px-3 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 text-[11px]">
              Подключает уже установленный или работающий сервер для запуска, перезапуска, обновлений игры и модов. Существующие файлы и конфиги на диске не перезаписываются.
            </div>

            {newSrvError && (
              <div className="px-3 py-2 rounded-lg bg-rose-500/15 border border-rose-500/40 text-rose-300">
                {newSrvError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Нода (nodeId)</label>
                <select
                  value={newSrvNodeId}
                  onChange={(e) => {
                    const nextNode = e.target.value;
                    setNewSrvNodeId(nextNode);
                    const s = computeNextFreePortsForNode(nextNode);
                    setNewSrvPort(s.port);
                    setNewSrvRconPort(s.rconPort);
                    setNewSrvConfigFile(s.configFile);
                    setNewSrvProfilesPath(s.profilesPath);
                    setNewSrvInstallPath(s.installPath);
                    setNewSrvModsPath(s.modsPath);
                  }}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                >
                  {availableNodesList.map((n) => (
                    <option key={n.nodeId} value={n.nodeId}>
                      {n.connected ? '🟢' : '⚪'} {n.nodeId} ({n.connected ? 'Онлайн' : 'Офлайн'})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Профиль игры</label>
                <select
                  value={newSrvGameType}
                  onChange={(e) => setNewSrvGameType(e.target.value as GameProfileKey)}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white"
                >
                  <option value="arma3">Arma 3 (arma3server_x64.exe)</option>
                  <option value="arma2oa">Arma 2 OA (arma2oaserver.exe)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Название сервера</label>
                <input
                  type="text"
                  required
                  value={newSrvName}
                  onChange={(e) => setNewSrvName(e.target.value)}
                  placeholder="Arma 3 Server #2"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">IP-адрес сервера (для RCON/A2S)</label>
                <input
                  type="text"
                  value={newSrvIp}
                  onChange={(e) => setNewSrvIp(e.target.value)}
                  placeholder="127.0.0.1 или внешний IP"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Игровой порт</label>
                <input
                  type="number"
                  value={newSrvPort}
                  onChange={(e) => {
                    const p = Number(e.target.value) || 2302;
                    setNewSrvPort(p);
                    setNewSrvRconPort(p + 4);
                    setNewSrvConfigFile(p === 2302 ? 'server.cfg' : `server_${p}.cfg`);
                    setNewSrvProfilesPath(p === 2302 ? 'profiles' : `profiles_${p}`);
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">RCON порт</label>
                <input
                  type="number"
                  value={newSrvRconPort}
                  onChange={(e) => setNewSrvRconPort(Number(e.target.value) || 2306)}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">RCON пароль</label>
                <input
                  type="text"
                  value={newSrvRconPassword}
                  onChange={(e) => setNewSrvRconPassword(e.target.value)}
                  placeholder="Считается из BEServer.cfg"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
            </div>

            {servers.some(
              (s) =>
                String(s.nodeId || s.nodeConfig?.nodeId || '').trim() === newSrvNodeId.trim() &&
                Number(s.nodeConfig?.port ?? s.port) === Number(newSrvPort)
            ) && (
              <div className="px-3 py-1.5 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[11px]">
                Внимание: порт {newSrvPort} уже используется другим сервером на ноде {newSrvNodeId}. Рекомендуется указать свободный порт.
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Папка сервера (installPath)</label>
                <input
                  type="text"
                  value={newSrvInstallPath}
                  onChange={(e) => setNewSrvInstallPath(e.target.value)}
                  placeholder="C:\Servers\Arma3Server"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Папка модов (modsPath)</label>
                <input
                  type="text"
                  value={newSrvModsPath}
                  onChange={(e) => setNewSrvModsPath(e.target.value)}
                  placeholder="C:\Servers\Arma3Server\Mods"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Файл конфига (-config=)</label>
                <input
                  type="text"
                  value={newSrvConfigFile}
                  onChange={(e) => setNewSrvConfigFile(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Папка профилей (-profiles=)</label>
                <input
                  type="text"
                  value={newSrvProfilesPath}
                  onChange={(e) => setNewSrvProfilesPath(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
            </div>

            <div className="space-y-2">
              <label className="flex items-center space-x-2 text-emerald-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newSrvAttachExisting}
                  onChange={(e) => setNewSrvAttachExisting(e.target.checked)}
                  className="rounded border-slate-700 text-emerald-500"
                />
                <span>Подхватить запущенный процесс (PID) и считать server.cfg / BEServer.cfg без перезапуска</span>
              </label>

              <label className="flex items-center space-x-2 text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newSrvAutoStart}
                  onChange={(e) => setNewSrvAutoStart(e.target.checked)}
                  className="rounded border-slate-700 text-emerald-500"
                />
                <span>Автостарт сервера при запуске ноды</span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                onClick={() => setShowAddNodeServerModal(false)}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold cursor-pointer"
              >
                Отмена
              </button>
              <button
                type="submit"
                disabled={isCreatingNodeServer}
                className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black font-bold cursor-pointer disabled:opacity-50"
              >
                {isCreatingNodeServer && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{newSrvAttachExisting ? 'Подключить сервер к ноде' : 'Добавить запись сервера'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* МОДАЛКА: ОБНАРУЖЕНИЕ И ПОДКЛЮЧЕНИЕ УЖЕ ЗАПУЩЕННЫХ / УСТАНОВЛЕННЫХ СЕРВЕРОВ НА НОДЕ */}
      {showDiscoverModal && (
        <div className="fixed inset-0 z-[135] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="w-full max-w-3xl max-h-[88vh] overflow-y-auto rounded-2xl bg-slate-900 border border-cyan-500/40 shadow-2xl p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between pb-2 border-b border-slate-800">
              <div className="flex items-center space-x-2">
                <Search className="w-4 h-4 text-cyan-400" />
                <div>
                  <h3 className="text-sm font-bold text-white">
                    Обнаружение и подключение работающих / установленных серверов
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    Нода просканирует запущенные процессы Arma 3 / Arma 2 OA (и указанные папки), прочитает конфиги и подключит сервер без перезапуска.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowDiscoverModal(false)}
                className="text-slate-400 hover:text-white px-2 py-1 rounded cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
              <div className="sm:col-span-4">
                <label className="block text-[11px] text-slate-400 mb-1">Целевая нода</label>
                <select
                  value={discoverNodeId}
                  onChange={(e) => setDiscoverNodeId(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                >
                  {availableNodesList.map((n) => (
                    <option key={n.nodeId} value={n.nodeId}>
                      {n.connected ? '🟢' : '⚪'} {n.nodeId} ({n.connected ? 'Онлайн' : 'Офлайн'})
                    </option>
                  ))}
                </select>
              </div>
              <div className="sm:col-span-5">
                <label className="block text-[11px] text-slate-400 mb-1">
                  Доп. папки для поиска остановленных серверов (опционально)
                </label>
                <input
                  type="text"
                  value={discoverScanPaths}
                  onChange={(e) => setDiscoverScanPaths(e.target.value)}
                  placeholder="C:\Servers; D:\ArmaServers"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div className="sm:col-span-3">
                <button
                  type="button"
                  disabled={isDiscovering || !discoverNodeId}
                  onClick={() => void handleScanNodeForServers()}
                  className="w-full inline-flex items-center justify-center space-x-1.5 px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-black font-bold cursor-pointer disabled:opacity-50"
                >
                  {isDiscovering ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Search className="w-3.5 h-3.5" />
                  )}
                  <span>Сканировать</span>
                </button>
              </div>
            </div>

            {discoverError && (
              <div className="px-3 py-2 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-200">
                {discoverError}
              </div>
            )}

            {discoveredServers.length > 0 && (
              <div className="space-y-2.5">
                {discoveredServers.map((item, idx) => {
                  const key = `${item.pid || 'dir'}-${item.installPath}-${item.port}-${idx}`;
                  const bindTarget = attachTargetMap[key] || '';
                  const itemIp = attachIpMap[key] ?? '127.0.0.1';
                  const itemPath =
                    attachPathMap[key] !== undefined
                      ? attachPathMap[key]
                      : String(item.installPath || '');
                  const gameLabel =
                    item.gameType === 'arma2oa'
                      ? 'Arma 2 OA'
                      : item.gameType === 'reforger'
                      ? 'Arma Reforger'
                      : 'Arma 3';
                  const udpList = Array.isArray(item.listeningPorts)
                    ? item.listeningPorts.filter((p: number) => p >= 1024 && p < 49152)
                    : [];
                  return (
                    <div
                      key={key}
                      className="rounded-xl bg-slate-950 border border-slate-800 p-3 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center space-x-2">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                              item.running
                                ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                                : 'bg-slate-800 text-slate-300 border-slate-700'
                            }`}
                          >
                            {item.running ? `ЗАПУЩЕН • PID ${item.pid}` : 'УСТАНОВЛЕН НА ДИСКЕ'}
                          </span>
                          <span className="font-bold text-white">
                            {item.hostname || item.executable}
                          </span>
                          <span className="font-mono text-[11px] text-amber-300">
                            :{item.port || 2302}
                          </span>
                          <span className="text-[10px] text-slate-400">({gameLabel})</span>
                        </div>
                        {item.linkedServerId && (
                          <span className="px-2 py-0.5 rounded bg-sky-500/15 border border-sky-500/30 text-sky-300 text-[10px] font-semibold">
                            Уже в панели: {item.linkedServerName || item.linkedServerId}
                          </span>
                        )}
                      </div>

                      <div className="text-[11px] font-mono text-slate-400 break-all">
                        EXE: <span className="text-slate-300">{item.executable}</span> • RCON:{' '}
                        <span className="text-slate-300">
                          {Number(item.rconPort) > 0
                            ? `:${item.rconPort}`
                            : (item as any).hasRconPort
                            ? 'скрыт (на сервере)'
                            : 'авто'}
                        </span>
                        {udpList.length > 0 && (
                          <>
                            {' '}• UDP порты:{' '}
                            <span className="text-emerald-300">{udpList.slice(0, 6).join(', ')}</span>
                          </>
                        )}
                        {Array.isArray(item.mods) && item.mods.length > 0 && (
                          <> • Моды: <span className="text-cyan-300">{item.mods.length}</span></>
                        )}
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] text-slate-400 shrink-0">Папка сервера:</span>
                          <input
                            type="text"
                            value={itemPath}
                            onChange={(e) =>
                              setAttachPathMap((prev) => ({ ...prev, [key]: e.target.value }))
                            }
                            placeholder="Например: C:\Servers\Arma3 (можно оставить пустым при привязке по PID)"
                            className={`flex-1 px-2.5 py-1 rounded bg-slate-900 border font-mono text-[11px] text-white ${
                              !itemPath && item.accessLimited
                                ? 'border-amber-500/50'
                                : 'border-slate-700'
                            }`}
                          />
                        </div>
                        {!itemPath && item.running && (
                          <p className="text-[10px] text-amber-300/90">
                            Windows скрыла путь процесса (запущен от Администратора или службы). Вы можете привязать его по PID прямо сейчас или указать папку вручную (либо запустить Ноду от имени Администратора).
                          </p>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-800/80">
                        <input
                          type="text"
                          value={itemIp}
                          onChange={(e) =>
                            setAttachIpMap((prev) => ({ ...prev, [key]: e.target.value }))
                          }
                          placeholder="IP сервера"
                          title="IP-адрес этого сервера для подключения RCON/A2S"
                          className="w-36 px-2 py-1 rounded bg-slate-900 border border-slate-700 text-white font-mono text-[11px]"
                        />

                        <button
                          type="button"
                          disabled={attachingKey !== null}
                          onClick={() => void handleAttachDiscoveredServer(item, key)}
                          className="inline-flex items-center space-x-1 px-3 py-1 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 font-bold cursor-pointer disabled:opacity-50"
                        >
                          {attachingKey === key && <Loader2 className="w-3 h-3 animate-spin" />}
                          <span>+ Подключить как новый сервер</span>
                        </button>

                        {servers.length > 0 && (
                          <div className="inline-flex items-center space-x-1.5">
                            <select
                              value={bindTarget}
                              onChange={(e) => {
                                const nextId = e.target.value;
                                setAttachTargetMap((prev) => ({ ...prev, [key]: nextId }));
                                if (nextId && !itemPath) {
                                  const targetSrv = servers.find((s) => s.id === nextId);
                                  const savedPath = String(
                                    targetSrv?.installPath ||
                                      (targetSrv as any)?.nodeConfig?.installPath ||
                                      ''
                                  ).trim();
                                  if (savedPath) {
                                    setAttachPathMap((prev) => ({ ...prev, [key]: savedPath }));
                                  }
                                }
                              }}
                              className="px-2 py-1 rounded bg-slate-900 border border-slate-700 text-slate-200 text-[11px]"
                            >
                              <option value="">Привязать к существующему...</option>
                              {servers.map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.name} (:{s.port})
                                </option>
                              ))}
                            </select>
                            {bindTarget && (
                              <button
                                type="button"
                                disabled={attachingKey !== null}
                                onClick={() =>
                                  void handleAttachDiscoveredServer(item, key, bindTarget)
                                }
                                className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-bold cursor-pointer disabled:opacity-50"
                              >
                                {attachingKey === key && <Loader2 className="w-3 h-3 animate-spin" />}
                                <span>Привязать</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* МОДАЛКА: ПОЛНАЯ ЧИСТАЯ УСТАНОВКА СЕРВЕРА С НУЛЯ НА РАЗВЕРНУТОЙ НОДЕ */}
      {showCleanInstallModal && (
        <div className="fixed inset-0 z-[135] flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <form
            onSubmit={handleRunCleanInstall}
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-slate-900 border border-violet-500/40 shadow-2xl p-5 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between pb-2 border-b border-slate-800">
              <div className="flex items-center space-x-2">
                <DownloadCloud className="w-4 h-4 text-violet-400" />
                <div>
                  <h3 className="text-sm font-bold text-white">
                    Полная чистая установка сервера с нуля (SteamCMD)
                  </h3>
                  <p className="text-[11px] text-slate-400">
                    Нода автоматически проверит/загрузит SteamCMD, скачает чистые файлы сервера, создаст server.cfg / basic.cfg / BEServer.cfg и зарегистрирует сервер в панели.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isCleanInstalling}
                onClick={() => setShowCleanInstallModal(false)}
                className="text-slate-400 hover:text-white px-2 py-1 rounded cursor-pointer disabled:opacity-40"
              >
                ✕
              </button>
            </div>

            {ciError && (
              <div className="px-3 py-2 rounded-lg bg-rose-500/15 border border-rose-500/40 text-rose-300">
                {ciError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Нода (ONLINE)</label>
                <select
                  value={ciNodeId}
                  onChange={(e) => setCiNodeId(e.target.value)}
                  disabled={isCleanInstalling}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                >
                  {availableNodesList.map((n) => (
                    <option key={n.nodeId} value={n.nodeId}>
                      {n.connected ? '🟢' : '⚪'} {n.nodeId}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Игра (Steam AppID)</label>
                <select
                  value={ciGameType}
                  onChange={(e) => setCiGameType(e.target.value as GameProfileKey)}
                  disabled={isCleanInstalling}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white"
                >
                  <option value="arma3">Arma 3 Dedicated (233780)</option>
                  <option value="arma2oa">Arma 2 OA Dedicated (33930)</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Ветка Steam (branch)</label>
                <select
                  value={ciBranch}
                  onChange={(e) => setCiBranch(e.target.value)}
                  disabled={isCleanInstalling}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                >
                  <option value="public">public (стабильная)</option>
                  <option value="creatordlc">creatordlc</option>
                  <option value="profiling">profiling</option>
                  <option value="legacy">legacy</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Название сервера</label>
                <input
                  type="text"
                  required
                  disabled={isCleanInstalling}
                  value={ciName}
                  onChange={(e) => setCiName(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">IP-адрес сервера</label>
                <input
                  type="text"
                  disabled={isCleanInstalling}
                  value={ciIp}
                  onChange={(e) => setCiIp(e.target.value)}
                  placeholder="127.0.0.1 или внешний IP"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Целевая папка установки (installPath)</label>
                <input
                  type="text"
                  required
                  disabled={isCleanInstalling}
                  value={ciInstallPath}
                  onChange={(e) => setCiInstallPath(e.target.value)}
                  placeholder="C:\Servers\Arma3_Server1"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Папка модов (modsPath)</label>
                <input
                  type="text"
                  disabled={isCleanInstalling}
                  value={ciModsPath}
                  onChange={(e) => setCiModsPath(e.target.value)}
                  placeholder="C:\Servers\Arma3_Server1\Mods"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Игровой порт</label>
                <input
                  type="number"
                  disabled={isCleanInstalling}
                  value={ciPort}
                  onChange={(e) => {
                    const p = Number(e.target.value) || 2302;
                    setCiPort(p);
                    setCiRconPort(p + 4);
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">RCON порт</label>
                <input
                  type="number"
                  disabled={isCleanInstalling}
                  value={ciRconPort}
                  onChange={(e) => setCiRconPort(Number(e.target.value) || 2306)}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">RCON пароль</label>
                <input
                  type="text"
                  disabled={isCleanInstalling}
                  value={ciRconPassword}
                  onChange={(e) => setCiRconPassword(e.target.value)}
                  placeholder="Автогенерация"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Макс. игроков</label>
                <input
                  type="number"
                  disabled={isCleanInstalling}
                  value={ciMaxPlayers}
                  onChange={(e) => setCiMaxPlayers(Number(e.target.value) || 64)}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 rounded-xl bg-slate-950/70 border border-slate-800">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Логин Steam (или anonymous)</label>
                <input
                  type="text"
                  disabled={isCleanInstalling}
                  value={ciSteamLogin}
                  onChange={(e) => setCiSteamLogin(e.target.value)}
                  placeholder="anonymous"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Пароль Steam (если не anonymous)</label>
                <input
                  type="password"
                  disabled={isCleanInstalling}
                  value={ciSteamPassword}
                  onChange={(e) => setCiSteamPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-white font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Пароль ветки (опционально)</label>
                <input
                  type="text"
                  disabled={isCleanInstalling}
                  value={ciBranchPassword}
                  onChange={(e) => setCiBranchPassword(e.target.value)}
                  placeholder="Если требуется"
                  className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-white font-mono"
                />
              </div>
            </div>

            {ciGameType === 'arma3' && (
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Начальные моды Steam Workshop ID (через запятую, опционально; нужен аккаунт Steam)
                </label>
                <input
                  type="text"
                  disabled={isCleanInstalling}
                  value={ciWorkshopMods}
                  onChange={(e) => setCiWorkshopMods(e.target.value)}
                  placeholder="450814997, 463939057"
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-white font-mono"
                />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-4">
              <label className="inline-flex items-center space-x-2 text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={isCleanInstalling}
                  checked={ciValidate}
                  onChange={(e) => setCiValidate(e.target.checked)}
                />
                <span>Проверять целостность файлов (validate)</span>
              </label>
              <label className="inline-flex items-center space-x-2 text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={isCleanInstalling}
                  checked={ciAutoStartAfter}
                  onChange={(e) => setCiAutoStartAfter(e.target.checked)}
                />
                <span>Запустить сервер сразу после установки</span>
              </label>
            </div>

            {(isCleanInstalling || ciLogs.length > 0) && (
              <div className="space-y-2 p-3 rounded-xl bg-black/70 border border-slate-800">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-bold text-violet-300">Консоль установки SteamCMD</span>
                  <span className="font-mono text-emerald-300">{ciPercent}%</span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                  <div
                    style={{ width: `${Math.min(100, Math.max(0, ciPercent))}%` }}
                    className="h-full bg-gradient-to-r from-violet-500 to-emerald-400 transition-all duration-300"
                  />
                </div>
                <pre className="max-h-40 overflow-y-auto text-[10px] font-mono text-slate-300 whitespace-pre-wrap leading-relaxed">
                  {ciLogs.slice(-30).join('\n')}
                </pre>
                {ciGuardRequired && (
                  <div className="flex items-center gap-2 pt-2 border-t border-slate-800">
                    <input
                      type="text"
                      value={ciGuardCode}
                      onChange={(e) => setCiGuardCode(e.target.value)}
                      placeholder="Введите код Steam Guard (2FA)"
                      className="flex-1 px-2.5 py-1.5 rounded bg-slate-900 border border-amber-500/60 text-amber-200 font-mono"
                    />
                    <button
                      type="button"
                      disabled={isSendingCiGuard || !ciGuardCode.trim()}
                      onClick={() => void handleSubmitCleanInstallGuard()}
                      className="px-3 py-1.5 rounded bg-amber-500 hover:bg-amber-400 text-black font-bold cursor-pointer disabled:opacity-50"
                    >
                      Отправить код
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800">
              <button
                type="button"
                disabled={isCleanInstalling}
                onClick={() => setShowCleanInstallModal(false)}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold cursor-pointer disabled:opacity-40"
              >
                Отмена
              </button>
              <button
                type="submit"
                disabled={isCleanInstalling}
                className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-lg bg-violet-500 hover:bg-violet-400 text-white font-bold cursor-pointer disabled:opacity-50"
              >
                {isCleanInstalling && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{isCleanInstalling ? 'Идёт установка...' : 'Начать чистую установку'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 2. ВЫБОР СЕРВЕРА И ПАНЕЛЬ ОПЕРАЦИОННОГО УПРАВЛЕНИЯ */}
      <div className="rounded-2xl bg-slate-900/90 border border-slate-800 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-800">
          <div className="flex items-center space-x-2.5">
            <Server className="w-4 h-4 text-emerald-400 shrink-0" />
            <div>
              <h3 className="text-sm font-bold text-white">
                Управление сервером через ноду
              </h3>
              <p className="text-[11px] text-slate-400">
                {isMasterAdmin
                  ? 'Режим Главного Администратора: полный доступ (запуск, перезапуск, остановка, установка, SteamCMD, пути)'
                  : canManageNodeConfig
                  ? 'Режим Старшего Администратора: запуск, перезапуск, подключение/установка серверов, SteamCMD и параметры'
                  : 'Режим Администратора: запуск, перезапуск и проверка обновлений игры/модов'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={activeServer?.id || ''}
              onChange={(e) => {
                const nextId = e.target.value;
                setActiveServerId(nextId);
                setConfirmDeleteServerId(null);
                onSelectServer?.(nextId);
                setGameUpdateReport(null);
                setModsUpdateReport(null);
              }}
              className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-700 text-xs text-white font-semibold focus:outline-none focus:border-amber-500"
            >
              {servers.map((srv) => (
                <option key={srv.id} value={srv.id}>
                  {srv.name} ({srv.nodeId || srv.nodeConfig?.nodeId || 'node-default'} :{srv.nodeConfig?.port ?? srv.port})
                </option>
              ))}
            </select>

            {canManageNodeConfig && activeServer && (
              confirmDeleteServerId === activeServer.id ? (
                <div className="inline-flex items-center space-x-1.5 px-2 py-1 rounded-xl bg-rose-950/70 border border-rose-500/40">
                  <span className="text-[10px] text-rose-200 hidden sm:inline">
                    Убрать из панели? Файлы на диске НЕ удаляются
                  </span>
                  <button
                    type="button"
                    disabled={isDeletingServer}
                    onClick={() => void handleDeleteNodeServer(activeServer.id)}
                    className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                  >
                    {isDeletingServer ? 'Убираем...' : 'Убрать из панели'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteServerId(null)}
                    className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs cursor-pointer"
                  >
                    Отмена
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteServerId(activeServer.id)}
                  title="Убрать сервер из панели управления (файлы сервера, конфиги и моды на диске ноды НЕ удаляются)"
                  className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-300 text-xs cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Убрать из панели</span>
                </button>
              )
            )}

            {pendingModsCount > 0 && (
              <span className="inline-flex items-center space-x-1 px-2.5 py-1 rounded-lg bg-amber-500/20 border border-amber-500/50 text-amber-300 text-xs font-bold">
                <ArrowUpCircle className="w-3.5 h-3.5 text-amber-400" />
                <span>Update ({pendingModsCount})</span>
              </span>
            )}
          </div>
        </div>

        {!activeServer ? (
          <div className="text-xs text-slate-400 py-4 text-center">
            Нет доступных серверов для управления.
          </div>
        ) : (
          <>
            {/* КНОПКИ УПРАВЛЕНИЯ ДЛЯ АДМИНИСТРАТОРОВ И СТАРШЕГО АДМИНИСТРАТОРА */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleStartServer()}
                className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 disabled:opacity-50 border border-emerald-500/40 text-emerald-200 text-xs font-bold cursor-pointer"
              >
                {busyAction === 'start' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Play className="w-3.5 h-3.5 text-emerald-400" />
                )}
                <span>Запуск</span>
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleRestartServer()}
                className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 disabled:opacity-50 border border-amber-500/40 text-amber-200 text-xs font-bold cursor-pointer"
              >
                {busyAction === 'restart' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RotateCw className="w-3.5 h-3.5 text-amber-400" />
                )}
                <span>Перезапуск</span>
              </button>

              {isMasterAdmin && (
                <button
                  type="button"
                  disabled={busyAction !== null}
                  onClick={() => void handleStopServer()}
                  className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 disabled:opacity-50 border border-rose-500/40 text-rose-200 text-xs font-bold cursor-pointer"
                >
                  {busyAction === 'stop' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Square className="w-3.5 h-3.5 text-rose-400" />
                  )}
                  <span>Остановка</span>
                </button>
              )}

              <div className="h-6 w-px bg-slate-800 mx-1 hidden sm:block" />

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleCheckGameUpdates()}
                className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-sky-500/20 hover:bg-sky-500/30 disabled:opacity-50 border border-sky-500/40 text-sky-200 text-xs font-bold cursor-pointer"
              >
                {busyAction === 'check_game' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Activity className="w-3.5 h-3.5 text-sky-400" />
                )}
                <span>Проверить обновления игры</span>
              </button>

              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleCheckModsUpdates()}
                className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-indigo-500/20 hover:bg-indigo-500/30 disabled:opacity-50 border border-indigo-500/40 text-indigo-200 text-xs font-bold cursor-pointer"
              >
                {busyAction === 'check_mods' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="w-3.5 h-3.5 text-indigo-400" />
                )}
                <span>Проверить обновления модов</span>
              </button>

              {canManageNodeConfig && (
                <>
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleUpdateGame()}
                    className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-purple-500/20 hover:bg-purple-500/30 disabled:opacity-50 border border-purple-500/40 text-purple-200 text-xs font-bold cursor-pointer"
                  >
                    {busyAction === 'update_game' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <DownloadCloud className="w-3.5 h-3.5 text-purple-400" />
                    )}
                    <span>Обновить сервер (SteamCMD)</span>
                  </button>

                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={() => void handleUpdateMods()}
                    className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-cyan-500/20 hover:bg-cyan-500/30 disabled:opacity-50 border border-cyan-500/40 text-cyan-200 text-xs font-bold cursor-pointer"
                  >
                    {busyAction === 'update_mods' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <DownloadCloud className="w-3.5 h-3.5 text-cyan-400" />
                    )}
                    <span>Обновить моды</span>
                  </button>
                </>
              )}
            </div>

            {actionFeedback && (
              <div
                className={`px-3 py-2 rounded-xl text-xs border ${
                  actionFeedback.success
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                }`}
              >
                {actionFeedback.message}
              </div>
            )}

            {/* РЕЗУЛЬТАТЫ ПРОВЕРКИ ОБНОВЛЕНИЙ ИГРЫ И МОДОВ */}
            {(gameUpdateReport || modsUpdateReport) && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {gameUpdateReport && (
                  <div className="rounded-xl bg-slate-950 border border-sky-500/30 p-3 text-xs space-y-1.5">
                    <div className="font-bold text-sky-300 flex items-center justify-between">
                      <span>Проверка обновлений игры (AppID {gameUpdateReport.steamAppId})</span>
                      <span className="font-mono text-[10px] text-slate-400">
                        {gameUpdateReport.expectedExe}
                      </span>
                    </div>
                    <div className="text-slate-300 space-y-0.5 text-[11px]">
                      <div>
                        Узел: <span className="font-mono text-white">{gameUpdateReport.nodeId || '—'}</span> (
                        {gameUpdateReport.nodeOnline ? 'Онлайн' : 'Офлайн'})
                      </div>
                      {gameUpdateReport.nodeLocal && (
                        <div>
                          EXE на узле:{' '}
                          <span className="font-bold">
                            {gameUpdateReport.nodeLocal.exeExists ? '✅ Найден' : '❌ Не найден'}
                          </span>
                          {gameUpdateReport.nodeLocal.localBuildId && (
                            <span className="ml-2 font-mono text-amber-300">
                              Build: {gameUpdateReport.nodeLocal.localBuildId}
                            </span>
                          )}
                        </div>
                      )}
                      {gameUpdateReport.steamApi && (
                        <div>
                          Steam API:{' '}
                          <span className="text-emerald-300 font-mono">
                            {gameUpdateReport.steamApi.message ||
                              `required_version=${gameUpdateReport.steamApi.required_version ?? 'latest'}`}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {modsUpdateReport && (
                  <div className="rounded-xl bg-slate-950 border border-indigo-500/30 p-3 text-xs space-y-1.5">
                    <div className="font-bold text-indigo-300 flex items-center justify-between">
                      <span>Проверка обновлений модов</span>
                      <span className="font-mono text-[10px] text-slate-400">
                        Проверено: {modsUpdateReport.checkedCount ?? 0}
                      </span>
                    </div>
                    <div className="text-slate-300 space-y-0.5 text-[11px]">
                      <div>
                        Найдено новых обновлений:{' '}
                        <span className="font-bold text-amber-300">
                          {modsUpdateReport.updatedCount ?? 0}
                        </span>
                      </div>
                      {modsUpdateReport.nodeLocal && (
                        <div>
                          Локальных папок @модов на узле:{' '}
                          <span className="font-mono text-emerald-300">
                            {modsUpdateReport.nodeLocal.installedModFolders?.length ?? 0}
                          </span>{' '}
                          • .bikey ключей: {modsUpdateReport.nodeLocal.bikeyCount ?? 0}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* 3. ПОЛНАЯ НАСТРОЙКА СЕРВЕРОВ (СТАРШИЙ АДМИНИСТРАТОР) И СПИСОК МОДОВ */}
      {activeServer && (
        <div className="space-y-4">
          {canManageNodeConfig && (
            <div className="rounded-2xl bg-slate-900/90 border border-amber-500/30 p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
                <div className="flex items-center space-x-2">
                  <Wrench className="w-4 h-4 text-amber-400 shrink-0" />
                  <h3 className="text-sm font-bold text-white">
                    Полная конфигурация сервера — {activeServer.name}
                  </h3>
                  {hasUnsavedChanges && (
                    <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-semibold">
                      Не сохранено
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setConfigSubTab('paths')}
                    className={`px-3 py-1 rounded-lg text-xs font-semibold flex items-center space-x-1.5 cursor-pointer ${
                      configSubTab === 'paths'
                        ? 'bg-amber-500 text-black'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <FolderCog className="w-3.5 h-3.5" />
                    <span>Пути и нода</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfigSubTab('params')}
                    className={`px-3 py-1 rounded-lg text-xs font-semibold flex items-center space-x-1.5 cursor-pointer ${
                      configSubTab === 'params'
                        ? 'bg-amber-500 text-black'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <Sliders className="w-3.5 h-3.5" />
                    <span>Параметры запуска</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfigSubTab('missions')}
                    className={`px-3 py-1 rounded-lg text-xs font-semibold flex items-center space-x-1.5 cursor-pointer ${
                      configSubTab === 'missions'
                        ? 'bg-amber-500 text-black'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <MapPin className="w-3.5 h-3.5" />
                    <span>Миссии ({missions.filter((m) => m.enabled).length})</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfigSubTab('mods_steam')}
                    className={`px-3 py-1 rounded-lg text-xs font-semibold flex items-center space-x-1.5 cursor-pointer ${
                      configSubTab === 'mods_steam'
                        ? 'bg-amber-500 text-black'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>SteamCMD и пресеты</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfigSubTab('logs')}
                    className={`px-3 py-1 rounded-lg text-xs font-semibold flex items-center space-x-1.5 cursor-pointer ${
                      configSubTab === 'logs'
                        ? 'bg-amber-500 text-black'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <FileText className="w-3.5 h-3.5" />
                    <span>RPT-логи и дампы</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfigSubTab('automation')}
                    className={`px-3 py-1 rounded-lg text-xs font-semibold flex items-center space-x-1.5 cursor-pointer ${
                      configSubTab === 'automation'
                        ? 'bg-amber-500 text-black'
                        : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    <Clock className="w-3.5 h-3.5" />
                    <span>Автоматизация / ОС / Discord</span>
                  </button>

                  <button
                    type="button"
                    disabled={busyAction === 'save_config'}
                    onClick={() => void saveFullNodeConfig()}
                    className="ml-1 inline-flex items-center space-x-1.5 px-3 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-extrabold cursor-pointer disabled:opacity-50 shadow"
                  >
                    {busyAction === 'save_config' ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Save className="w-3.5 h-3.5" />
                    )}
                    <span>Сохранить все настройки</span>
                  </button>
                </div>
              </div>

              {configSubTab === 'paths' && (
                <form onSubmit={handleSaveFullNodeConfig} className="space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">
                        Идентификатор узла (nodeId)
                      </label>
                      {!isCustomNodeIdMode ? (
                        <select
                          value={
                            availableNodesList.some((n) => n.nodeId === cfgNodeId.trim())
                              ? cfgNodeId.trim()
                              : '__custom__'
                          }
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === '__custom__') {
                              setIsCustomNodeIdMode(true);
                              return;
                            }
                            markConfigDirty();
                            setCfgNodeId(val);
                          }}
                          className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white font-mono focus:outline-none focus:border-amber-500"
                        >
                          {availableNodesList.map((n) => (
                            <option key={n.nodeId} value={n.nodeId}>
                              {n.connected ? '🟢' : '⚪'} {n.nodeId} ({n.connected ? 'Онлайн' : 'Офлайн'})
                            </option>
                          ))}
                          <option value="__custom__">✏️ Ввести nodeId вручную...</option>
                        </select>
                      ) : (
                        <div className="flex items-center gap-1.5">
                          <input
                            type="text"
                            value={cfgNodeId}
                            onChange={(e) => {
                              markConfigDirty();
                              setCfgNodeId(e.target.value);
                            }}
                            placeholder="node-default"
                            className="flex-1 px-3 py-1.5 rounded-lg bg-slate-950 border border-amber-500/60 text-xs text-white font-mono focus:outline-none focus:border-amber-500"
                          />
                          <button
                            type="button"
                            onClick={() => setIsCustomNodeIdMode(false)}
                            className="px-2 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-300 cursor-pointer"
                            title="Вернуться к выпадающему списку нод"
                          >
                            Список
                          </button>
                        </div>
                      )}
                    </div>

                    <div>
                      <label className="block text-[11px] font-medium text-slate-400 mb-1">
                        Профиль игры (EXE и Workshop)
                      </label>
                      <select
                        value={cfgGameType}
                        onChange={(e) => {
                          markConfigDirty();
                          setCfgGameType(e.target.value as GameProfileKey);
                        }}
                        className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-amber-500"
                      >
                        <option value="arma3">Arma 3 (arma3server_x64.exe / AppID 233780)</option>
                        <option value="arma2oa">Arma 2 OA (arma2oaserver.exe / AppID 33930)</option>
                      </select>
                    </div>

                    <div className="flex items-end space-x-4 pb-1">
                      <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={cfgIsAutoStart}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgIsAutoStart(e.target.checked);
                          }}
                          className="rounded border-slate-700 text-amber-500"
                        />
                        <span>Автостарт при запуске ноды</span>
                      </label>
                      <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={cfgAutoRestart}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgAutoRestart(e.target.checked);
                          }}
                          className="rounded border-slate-700 text-emerald-500"
                        />
                        <span>Авторестарт при падении</span>
                      </label>
                    </div>
                  </div>

                  <ServerPathSettings
                    key={activeServer.id}
                    serverId={activeServer.id}
                    nodeId={cfgNodeId}
                    gameType={cfgGameType}
                    initialInstallPath={cfgInstallPath}
                    initialModsPath={cfgModsPath}
                    apiBaseUrl={apiBaseUrl}
                    onPathsChange={({ installPath, modsPath }) => {
                      markConfigDirty();
                      setCfgInstallPath(installPath);
                      setCfgModsPath(modsPath);
                    }}
                    onValidated={(result) => {
                      markConfigDirty();
                      setCfgInstallPath(result.installPath);
                      setCfgModsPath(result.modsPath);
                      if (result.valid) {
                        void handleReadServerCfgFromNode(true, {
                          installPath: result.installPath,
                          modsPath: result.modsPath,
                        });
                      }
                    }}
                  />

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={busyAction === 'read_cfg' || busyAction === 'save_config'}
                      onClick={() => void handleReadServerCfgFromNode(false)}
                      title="Прочитать server.cfg, basic.cfg, BEServer*.cfg и параметры запущенного процесса Arma с ноды"
                      className="inline-flex items-center space-x-2 px-4 py-2 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-sky-300 text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      {busyAction === 'read_cfg' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <FileText className="w-3.5 h-3.5" />
                      )}
                      <span>Считать server.cfg / basic.cfg с ноды</span>
                    </button>
                    <button
                      type="submit"
                      disabled={busyAction === 'save_config'}
                      className="inline-flex items-center space-x-2 px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      {busyAction === 'save_config' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Save className="w-3.5 h-3.5" />
                      )}
                      <span>Сохранить пути и привязку к ноде</span>
                    </button>
                  </div>
                </form>
              )}

              {configSubTab === 'params' && (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-sky-950/25 border border-sky-500/30 px-3 py-2">
                    <span className="text-[11px] text-sky-200">
                      Импорт настроек уже работающего или настроенного сервера с ноды (server.cfg, basic.cfg, BEServer, CLI):
                    </span>
                    <button
                      type="button"
                      disabled={busyAction === 'read_cfg'}
                      onClick={() => void handleReadServerCfgFromNode(false)}
                      className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-xs font-bold cursor-pointer disabled:opacity-50"
                    >
                      {busyAction === 'read_cfg' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <FileText className="w-3.5 h-3.5" />
                      )}
                      <span>Считать с ноды</span>
                    </button>
                  </div>
                  {/* Базовые порты, пути конфигов и моды HC */}
                  <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-3 space-y-3">
                    <div className="grid grid-cols-2 md:grid-cols-6 gap-3">
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">Игровой порт</label>
                        <input
                          type="number"
                          value={cfgPort}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgPort(Number(e.target.value));
                          }}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">A2S Query порт</label>
                        <input
                          type="number"
                          value={cfgQueryPort}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgQueryPort(Number(e.target.value));
                          }}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">RCON порт</label>
                        <input
                          type="number"
                          value={cfgRconPort > 0 ? cfgRconPort : ''}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgRconPort(e.target.value ? Number(e.target.value) : 0);
                          }}
                          placeholder={
                            activeServer?.hasRconPort
                              ? 'Сохранён на сервере'
                              : '2306'
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">Файл (-config=)</label>
                        <input
                          type="text"
                          value={cfgConfigFile}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgConfigFile(e.target.value);
                          }}
                          placeholder="server.cfg"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">Базовый (-cfg=)</label>
                        <input
                          type="text"
                          value={cfgBasicCfgFile}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgBasicCfgFile(e.target.value);
                          }}
                          placeholder="basic.cfg"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">BattlEye (-bepath=)</label>
                        <input
                          type="text"
                          value={cfgBePath}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgBePath(e.target.value);
                          }}
                          placeholder="battleye"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">
                          Папка профилей (-profiles=)
                        </label>
                        <input
                          type="text"
                          value={cfgProfilesPath}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgProfilesPath(e.target.value);
                          }}
                          placeholder="profiles"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] text-slate-400 mb-1">
                          Моды для Headless Client (через «;», по умолчанию совпадают с -mod=)
                        </label>
                        <input
                          type="text"
                          value={cfgHcModsText}
                          onChange={(e) => {
                            markConfigDirty();
                            setCfgHcModsText(e.target.value);
                          }}
                          placeholder="@CBA_A3; @ace"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Полная 6-вкладочная панель настроек FASTER (Server / Gameplay / Misc / Limits / basic.cfg & CLI / Difficulty) */}
                  <DetailedServerConfigTabs
                    settings={detailedSettings}
                    onChange={handleDetailedSettingsChange}
                    basicCfgSettings={basicCfgSettings}
                    onChangeBasicCfg={(next) => {
                      markConfigDirty();
                      setBasicCfgSettings(next);
                    }}
                    difficultySettings={difficultySettings}
                    onChangeDifficulty={(next) => {
                      markConfigDirty();
                      setDifficultySettings(next);
                    }}
                    cliFlags={cliFlags}
                    onChangeCliFlags={(next) => {
                      markConfigDirty();
                      setCliFlags(next);
                    }}
                    missions={missions}
                    creatorDlcs={creatorDlcs}
                    onChangeCreatorDlcs={(next) => {
                      markConfigDirty();
                      setCreatorDlcs(next);
                    }}
                    processPriority={processPriority}
                    onChangeProcessPriority={(next) => {
                      markConfigDirty();
                      setProcessPriority(next);
                    }}
                    serverCpuAffinity={serverCpuAffinity}
                    onChangeServerCpuAffinity={(next) => {
                      markConfigDirty();
                      setServerCpuAffinity(next);
                    }}
                    hcCpuAffinity={hcCpuAffinity}
                    onChangeHcCpuAffinity={(next) => {
                      markConfigDirty();
                      setHcCpuAffinity(next);
                    }}
                    rawOverrides={rawOverrides}
                    onChangeRawOverrides={(next) => {
                      markConfigDirty();
                      setRawOverrides(next);
                    }}
                    onSaveAndApply={() => void saveFullNodeConfig()}
                    isSaving={busyAction === 'save_config'}
                    gameType={cfgGameType}
                    onStartHc={() => void handleStartHc()}
                    isStartingHc={busyAction === 'start_hc'}
                  />
                </div>
              )}

              {configSubTab === 'missions' && (
                <ServerOperationsSuite
                  mode="missions"
                  serverId={activeServer.id}
                  serverName={detailedSettings.serverName || activeServer.name}
                  nodeId={cfgNodeId}
                  installPath={cfgInstallPath}
                  modsPath={cfgModsPath}
                  profilesPath={cfgProfilesPath}
                  gameType={cfgGameType}
                  port={cfgPort}
                  rconPort={cfgRconPort}
                  apiBaseUrl={apiBaseUrl}
                  missions={missions}
                  onChangeMissions={(next) => {
                    markConfigDirty();
                    setMissions(next);
                  }}
                  onSaveConfig={saveFullNodeConfig}
                  isSavingConfig={busyAction === 'save_config'}
                  steamBranch={steamBranch}
                  steamBranchPassword={steamBranchPassword}
                  steamValidateFiles={steamValidateFiles}
                  onChangeSteamBranch={(next) => {
                    markConfigDirty();
                    setSteamBranch(next.steamBranch);
                    setSteamBranchPassword(next.steamBranchPassword);
                    setSteamValidateFiles(next.steamValidateFiles);
                  }}
                  onUpdateGameWithBranch={handleUpdateGame}
                  isUpdatingGame={busyAction === 'update_game'}
                  currentLoadModsText={detailedSettings.loadMods}
                  onApplyImportedMods={(text) =>
                    handleDetailedSettingsChange({ ...detailedSettings, loadMods: text })
                  }
                  onAddServerModsText={(modToken) => {
                    const existing = parseListInput(detailedSettings.loadServerMods || cfgServerModsText);
                    const merged = Array.from(new Set([...existing, modToken]));
                    handleDetailedSettingsChange({
                      ...detailedSettings,
                      loadServerMods: merged.join('; '),
                    });
                  }}
                  modsList={modsList}
                  onRefreshMods={onRefreshMods}
                  additionalModPaths={additionalModPaths}
                  onChangeAdditionalModPaths={(next) => {
                    markConfigDirty();
                    setAdditionalModPaths(next);
                  }}
                  modLinkMode={modLinkMode}
                  onChangeModLinkMode={(next) => {
                    markConfigDirty();
                    setModLinkMode(next);
                  }}
                  cleanupUnusedKeys={cleanupUnusedKeys}
                  onChangeCleanupUnusedKeys={(next) => {
                    markConfigDirty();
                    setCleanupUnusedKeys(next);
                  }}
                  scheduler={scheduler}
                  onChangeScheduler={(next) => {
                    markConfigDirty();
                    setScheduler(next);
                  }}
                  discordWebhook={discordWebhook}
                  onChangeDiscordWebhook={(next) => {
                    markConfigDirty();
                    setDiscordWebhook(next);
                  }}
                  buildCurrentNodeConfigSnapshot={buildCurrentNodeConfigSnapshot}
                  onApplyPresetSnapshot={handleApplyPresetSnapshot}
                />
              )}

              {configSubTab === 'logs' && (
                <ServerOperationsSuite
                  mode="logs"
                  serverId={activeServer.id}
                  serverName={detailedSettings.serverName || activeServer.name}
                  nodeId={cfgNodeId}
                  installPath={cfgInstallPath}
                  modsPath={cfgModsPath}
                  profilesPath={cfgProfilesPath}
                  bePath={cfgBePath}
                  gameType={cfgGameType}
                  port={cfgPort}
                  rconPort={cfgRconPort}
                  apiBaseUrl={apiBaseUrl}
                  missions={missions}
                  onChangeMissions={(next) => {
                    markConfigDirty();
                    setMissions(next);
                  }}
                  onSaveConfig={saveFullNodeConfig}
                  isSavingConfig={busyAction === 'save_config'}
                  steamBranch={steamBranch}
                  steamBranchPassword={steamBranchPassword}
                  steamValidateFiles={steamValidateFiles}
                  onChangeSteamBranch={(next) => {
                    markConfigDirty();
                    setSteamBranch(next.steamBranch);
                    setSteamBranchPassword(next.steamBranchPassword);
                    setSteamValidateFiles(next.steamValidateFiles);
                  }}
                  onUpdateGameWithBranch={handleUpdateGame}
                  isUpdatingGame={busyAction === 'update_game'}
                  currentLoadModsText={detailedSettings.loadMods}
                  onApplyImportedMods={(text) =>
                    handleDetailedSettingsChange({ ...detailedSettings, loadMods: text })
                  }
                  modsList={modsList}
                  onRefreshMods={onRefreshMods}
                  buildCurrentNodeConfigSnapshot={buildCurrentNodeConfigSnapshot}
                  onApplyPresetSnapshot={handleApplyPresetSnapshot}
                />
              )}

              {configSubTab === 'automation' && (
                <ServerOperationsSuite
                  mode="automation"
                  serverId={activeServer.id}
                  serverName={detailedSettings.serverName || activeServer.name}
                  nodeId={cfgNodeId}
                  installPath={cfgInstallPath}
                  modsPath={cfgModsPath}
                  profilesPath={cfgProfilesPath}
                  gameType={cfgGameType}
                  port={cfgPort}
                  rconPort={cfgRconPort}
                  apiBaseUrl={apiBaseUrl}
                  missions={missions}
                  onChangeMissions={(next) => {
                    markConfigDirty();
                    setMissions(next);
                  }}
                  onSaveConfig={saveFullNodeConfig}
                  isSavingConfig={busyAction === 'save_config'}
                  steamBranch={steamBranch}
                  steamBranchPassword={steamBranchPassword}
                  steamValidateFiles={steamValidateFiles}
                  onChangeSteamBranch={(next) => {
                    markConfigDirty();
                    setSteamBranch(next.steamBranch);
                    setSteamBranchPassword(next.steamBranchPassword);
                    setSteamValidateFiles(next.steamValidateFiles);
                  }}
                  onUpdateGameWithBranch={handleUpdateGame}
                  isUpdatingGame={busyAction === 'update_game'}
                  currentLoadModsText={detailedSettings.loadMods}
                  onApplyImportedMods={(text) =>
                    handleDetailedSettingsChange({ ...detailedSettings, loadMods: text })
                  }
                  modsList={modsList}
                  onRefreshMods={onRefreshMods}
                  scheduler={scheduler}
                  onChangeScheduler={(next) => {
                    markConfigDirty();
                    setScheduler(next);
                  }}
                  discordWebhook={discordWebhook}
                  onChangeDiscordWebhook={(next) => {
                    markConfigDirty();
                    setDiscordWebhook(next);
                  }}
                  buildCurrentNodeConfigSnapshot={buildCurrentNodeConfigSnapshot}
                  onApplyPresetSnapshot={handleApplyPresetSnapshot}
                />
              )}

              {configSubTab === 'mods_steam' && (
                <div className="space-y-4">
                  <SteamCredentialsForm
                    nodeId={cfgNodeId}
                    apiBaseUrl={apiBaseUrl}
                    onSaved={() => void loadNodes()}
                  />

                  <ServerOperationsSuite
                    mode="presets_steam"
                    serverId={activeServer.id}
                    serverName={detailedSettings.serverName || activeServer.name}
                    nodeId={cfgNodeId}
                    installPath={cfgInstallPath}
                    modsPath={cfgModsPath}
                    profilesPath={cfgProfilesPath}
                    gameType={cfgGameType}
                    port={cfgPort}
                    rconPort={cfgRconPort}
                    apiBaseUrl={apiBaseUrl}
                    missions={missions}
                    onChangeMissions={(next) => {
                      markConfigDirty();
                      setMissions(next);
                    }}
                    onSaveConfig={saveFullNodeConfig}
                    isSavingConfig={busyAction === 'save_config'}
                    steamBranch={steamBranch}
                    steamBranchPassword={steamBranchPassword}
                    steamValidateFiles={steamValidateFiles}
                    onChangeSteamBranch={(next) => {
                      markConfigDirty();
                      setSteamBranch(next.steamBranch);
                      setSteamBranchPassword(next.steamBranchPassword);
                      setSteamValidateFiles(next.steamValidateFiles);
                    }}
                    onUpdateGameWithBranch={handleUpdateGame}
                    isUpdatingGame={busyAction === 'update_game'}
                    currentLoadModsText={detailedSettings.loadMods}
                    onApplyImportedMods={(text) =>
                      handleDetailedSettingsChange({ ...detailedSettings, loadMods: text })
                    }
                    onAddServerModsText={(modToken) => {
                      const existing = parseListInput(
                        detailedSettings.loadServerMods || cfgServerModsText
                      );
                      const merged = Array.from(new Set([...existing, modToken]));
                      handleDetailedSettingsChange({
                        ...detailedSettings,
                        loadServerMods: merged.join('; '),
                      });
                    }}
                    modsList={modsList}
                    onRefreshMods={onRefreshMods}
                    additionalModPaths={additionalModPaths}
                    onChangeAdditionalModPaths={(next) => {
                      markConfigDirty();
                      setAdditionalModPaths(next);
                    }}
                    modLinkMode={modLinkMode}
                    onChangeModLinkMode={(next) => {
                      markConfigDirty();
                      setModLinkMode(next);
                    }}
                    cleanupUnusedKeys={cleanupUnusedKeys}
                    onChangeCleanupUnusedKeys={(next) => {
                      markConfigDirty();
                      setCleanupUnusedKeys(next);
                    }}
                    scheduler={scheduler}
                    onChangeScheduler={(next) => {
                      markConfigDirty();
                      setScheduler(next);
                    }}
                    discordWebhook={discordWebhook}
                    onChangeDiscordWebhook={(next) => {
                      markConfigDirty();
                      setDiscordWebhook(next);
                    }}
                    buildCurrentNodeConfigSnapshot={buildCurrentNodeConfigSnapshot}
                    onApplyPresetSnapshot={handleApplyPresetSnapshot}
                  />

                  <form
                    onSubmit={handleAddMod}
                    className="rounded-xl bg-slate-950 border border-slate-800 p-3 flex flex-wrap items-end gap-2.5"
                  >
                    <div className="flex-1 min-w-[160px]">
                      <label className="block text-[11px] text-slate-400 mb-1">
                        Название мода (напр. @CBA_A3)
                      </label>
                      <input
                        type="text"
                        required
                        value={newModName}
                        onChange={(e) => setNewModName(e.target.value)}
                        placeholder="@CBA_A3"
                        className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Источник</label>
                      <select
                        value={newModType}
                        onChange={(e) => setNewModType(e.target.value as 'workshop' | 'local')}
                        className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white"
                      >
                        <option value="workshop">Steam Workshop</option>
                        <option value="local">Локальная папка</option>
                      </select>
                    </div>
                    {newModType === 'workshop' && (
                      <div className="min-w-[140px]">
                        <label className="block text-[11px] text-slate-400 mb-1">Workshop ID</label>
                        <input
                          type="text"
                          value={newModWorkshopId}
                          onChange={(e) => setNewModWorkshopId(e.target.value)}
                          placeholder="450814997"
                          className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                        />
                      </div>
                    )}
                    <button
                      type="submit"
                      disabled={isAddingMod}
                      className="inline-flex items-center space-x-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-xs font-semibold cursor-pointer"
                    >
                      <PackagePlus className="w-3.5 h-3.5" />
                      <span>Добавить мод</span>
                    </button>
                  </form>
                </div>
              )}
            </div>
          )}

          {/* ТАБЛИЦА МОДОВ И УВЕДОМЛЕНИЙ ОБ ОБНОВЛЕНИИ */}
          <ModListTable
            serverId={activeServer.id}
            nodeId={cfgNodeId}
            installPath={cfgInstallPath}
            modsPath={cfgModsPath}
            gameType={cfgGameType}
            apiBaseUrl={apiBaseUrl}
            mods={modsList}
            onModsChange={onModsChange}
            onModsUpdated={onModsUpdated}
            canManageMods={canManageNodeConfig}
          />
        </div>
      )}
    </div>
  );
};

export default NodeManagementPanel;
