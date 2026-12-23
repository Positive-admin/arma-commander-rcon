import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Download,
  FileCode2,
  ListFilter,
  Loader2,
  MessageSquareWarning,
  Plus,
  RefreshCw,
  Save,
  Search,
  Shield,
  ShieldCheck,
  Terminal,
  Trash2,
  UserCheck,
  Users,
  UserX,
} from 'lucide-react';
import type { AdminAccount, ArmaServer } from '../types/arma';
import { formatMoscowDateTime } from '../utils/moscowTime';
import { getActiveAdminAuthHeaders } from '../services/clientServerConfig';
import {
  createDefaultModerationConfig,
  createDefaultModerationProfile,
  type ModerationAdminLevel,
  type ModerationAuditEntry,
  type ModerationBadWordRule,
  type ModerationChatCommandRule,
  type ModerationCommandActionType,
  type ModerationConfig,
  type ModerationMatchType,
  type ModerationProfileConfig,
} from '../types/serverModeration';

export interface ModerationModerationWorkspaceProps {
  apiBaseUrl: string;
  servers: ArmaServer[];
  currentServer?: ArmaServer;
  currentUser: AdminAccount | null;
  adminAccounts: AdminAccount[];
  onShowToast: (msg: string) => void;
  /** Существующий блок «Запрещённые и оскорбительные ники», отображаемый на первой подвкладке */
  children: React.ReactNode;
}

type ModerationSubTabId =
  | 'nicks'
  | 'chat_flood'
  | 'access_slots'
  | 'commands'
  | 'audit_export';

const ADMIN_LEVEL_LABELS: Record<number, string> = {
  0: '0 — Мастер-админ',
  1: '1 — Старший админ',
  2: '2 — Администратор',
  3: '3 — Модератор',
  99: '99 — Все игроки',
};

export const ServerModerationWorkspace: React.FC<ModerationModerationWorkspaceProps> = ({
  apiBaseUrl,
  servers,
  currentServer,
  currentUser,
  onShowToast,
  children,
}) => {
  const [subTab, setSubTab] = useState<ModerationSubTabId>('nicks');
  const STORAGE_KEY = 'arma_moderation_config_draft_v1';

  const [config, setConfig] = useState<ModerationConfig>(() => {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    } catch {}
    return createDefaultModerationConfig();
  });
  const [auditLogs, setAuditLogs] = useState<ModerationAuditEntry[]>([]);
  const [selectedScope, setSelectedScope] = useState<'global' | string>('global');
  const [isLoading, setIsLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  // BadWords input states
  const [newWordPattern, setNewWordPattern] = useState('');
  const [newWordMatchType, setNewWordMatchType] = useState<ModerationMatchType>('contains');
  const [newWordNote, setNewWordNote] = useState('');
  const [bulkBadWordsText, setBulkBadWordsText] = useState('');
  const [showBulkBadWords, setShowBulkBadWords] = useState(false);

  // Whitelist & VIP inputs
  const [newWhitelistGuid, setNewWhitelistGuid] = useState('');
  const [newWhitelistNote, setNewWhitelistNote] = useState('');
  const [newVipGuid, setNewVipGuid] = useState('');
  const [newVipNote, setNewVipNote] = useState('');

  // Custom Command & Admin GUID override inputs
  const [newCmdName, setNewCmdName] = useState('');
  const [newCmdDesc, setNewCmdDesc] = useState('');
  const [newCmdAction, setNewCmdAction] = useState<ModerationCommandActionType>('reply_text');
  const [newCmdTemplate, setNewCmdTemplate] = useState('');
  const [newCmdLevel, setNewCmdLevel] = useState<ModerationAdminLevel>(99);
  const [testCmdInput, setTestCmdInput] = useState('!uptime');
  const [testCmdResult, setTestCmdResult] = useState<string | null>(null);

  const [newOverrideGuid, setNewOverrideGuid] = useState('');
  const [newOverrideName, setNewOverrideName] = useState('');
  const [newOverrideLevel, setNewOverrideLevel] = useState<0 | 1 | 2 | 3>(2);

  // Audit & Native Export
  const [auditFilter, setAuditFilter] = useState<string>('all');
  const [auditSearch, setAuditSearch] = useState('');
  const [exportedFiles, setExportedFiles] = useState<Record<string, string> | null>(null);
  const [selectedExportFile, setSelectedExportFile] = useState<string>('Config.cfg');
  const [isExporting, setIsExporting] = useState(false);

  const isDirtyRef = useRef(false);
  const saveSeqRef = useRef(0);
  const lastLocalSaveTsRef = useRef(0);
  const latestConfigRef = useRef<ModerationConfig>(config);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    latestConfigRef.current = config;
  }, [config]);

  // Real-time synchronization across ALL connected admin clients when any admin updates moderation settings or audit logs
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onModerationRealtime = (ev: Event) => {
      const detail = (ev as CustomEvent)?.detail;
      if (!detail || typeof detail !== 'object') return;
      if (detail.type === 'moderation:config_updated' && detail.data?.config) {
        // Never overwrite active unsaved local edits or echo from our own save within the last 1.2s
        if (isDirtyRef.current || Date.now() - lastLocalSaveTsRef.current < 1200) return;
        const merged = createDefaultModerationConfig(detail.data.config);
        setConfig(merged);
        latestConfigRef.current = merged;
      } else if (detail.type === 'moderation:audit_entry' && detail.data) {
        const entry = detail.data as ModerationAuditEntry;
        setAuditLogs((prev) => {
          if (prev.some((x) => x.id === entry.id)) return prev;
          return [entry, ...prev].slice(0, 300);
        });
      } else if (detail.type === 'moderation:audit_cleared') {
        setAuditLogs([]);
      }
    };
    window.addEventListener('arma:moderation_realtime', onModerationRealtime);
    return () => window.removeEventListener('arma:moderation_realtime', onModerationRealtime);
  }, []);

  const fetchModerationData = useCallback(async (force = false) => {
    setIsLoading(true);
    try {
      const resp = await fetch(`${apiBaseUrl}/api/moderation/config`, {
        headers: getActiveAdminAuthHeaders(),
      });
      if (!resp.ok) return;
      const json = await resp.json();
      if (json?.success && json?.config && (force || !isDirtyRef.current)) {
        const merged = createDefaultModerationConfig(json.config);
        setConfig(merged);
        latestConfigRef.current = merged;
        if (force) isDirtyRef.current = false;
      }
      if (Array.isArray(json?.auditLogs)) {
        setAuditLogs(json.auditLogs);
      }
    } catch {
      // ignore offline
    } finally {
      setIsLoading(false);
    }
  }, [apiBaseUrl]);

  useEffect(() => {
    void fetchModerationData(true);
  }, [fetchModerationData]);

  // Активный профиль (глобальный или оверрайд для конкретного сервера)
  const buildMergedProfile = useCallback(
    (cfg: ModerationConfig, scope: string): ModerationProfileConfig => {
      if (scope === 'global') return cfg.global;
      const ov = cfg.perServerOverrides?.[scope];
      if (!ov) return cfg.global;
      return createDefaultModerationProfile({
        ...cfg.global,
        ...ov,
        nickValidation: { ...cfg.global.nickValidation, ...(ov.nickValidation || {}) },
        badWords: { ...cfg.global.badWords, ...(ov.badWords || {}) },
        floodControl: { ...cfg.global.floodControl, ...(ov.floodControl || {}) },
        whitelist: { ...cfg.global.whitelist, ...(ov.whitelist || {}) },
        reservedSlots: { ...cfg.global.reservedSlots, ...(ov.reservedSlots || {}) },
        lobbyIdle: { ...cfg.global.lobbyIdle, ...(ov.lobbyIdle || {}) },
        ts3: { ...cfg.global.ts3, ...(ov.ts3 || {}) },
        rss: { ...cfg.global.rss, ...(ov.rss || {}) },
        logging: { ...cfg.global.logging, ...(ov.logging || {}) },
        commands: Array.isArray(ov.commands) ? ov.commands : cfg.global.commands,
        adminOverrides: Array.isArray(ov.adminOverrides)
          ? ov.adminOverrides
          : cfg.global.adminOverrides,
      });
    },
    []
  );

  const activeProfile: ModerationProfileConfig = useMemo(
    () => buildMergedProfile(config, selectedScope),
    [config, selectedScope, buildMergedProfile]
  );

  const persistModerationConfigToServer = useCallback(
    async (payloadCfg: ModerationConfig, silent = false) => {
      const seq = ++saveSeqRef.current;
      lastLocalSaveTsRef.current = Date.now();
      if (!silent) setIsSaving(true);
      try {
        const resp = await fetch(`${apiBaseUrl}/api/moderation/config`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            ...getActiveAdminAuthHeaders(),
          },
          body: JSON.stringify({
            config: payloadCfg,
            updatedBy: currentUser?.nickname || currentUser?.login || 'Admin',
          }),
        });
        const json = await resp.json().catch(() => null);
        if (resp.ok && json?.success) {
          if (seq === saveSeqRef.current) {
            isDirtyRef.current = false;
            lastLocalSaveTsRef.current = Date.now();
            if (json.config) {
              const merged = createDefaultModerationConfig(json.config);
              setConfig(merged);
              latestConfigRef.current = merged;
            }
          }
          try {
            if (typeof window !== 'undefined' && window.localStorage) {
              window.localStorage.removeItem(STORAGE_KEY);
            }
          } catch {}
          if (!silent) {
            onShowToast('Настройки модерации сохранены и применены.');
          }
        } else {
          onShowToast(json?.error || `Ошибка сохранения настроек модерации (HTTP ${resp.status}).`);
        }
      } catch (err: any) {
        onShowToast(err instanceof Error ? err.message : 'Сетевая ошибка сохранения модерации.');
      } finally {
        if (!silent && seq === saveSeqRef.current) {
          setIsSaving(false);
        }
      }
    },
    [apiBaseUrl, currentUser, onShowToast]
  );

  // Сбрасываем отложенное автосохранение при уходе со вкладки, чтобы переключатели не терялись
  useEffect(() => {
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
        if (isDirtyRef.current) {
          try {
            void fetch(`${apiBaseUrl}/api/moderation/config`, {
              method: 'PUT',
              keepalive: true,
              headers: {
                'Content-Type': 'application/json',
                ...getActiveAdminAuthHeaders(),
              },
              body: JSON.stringify({
                config: latestConfigRef.current,
                updatedBy: currentUser?.nickname || currentUser?.login || 'Admin',
              }),
            });
          } catch {}
        }
      }
    };
  }, [apiBaseUrl, currentUser]);

  const updateActiveProfile = (updater: (prev: ModerationProfileConfig) => ModerationProfileConfig) => {
    isDirtyRef.current = true;
    setConfig((prev) => {
      const next = selectedScope === 'global'
        ? {
            ...prev,
            global: updater(prev.global),
          }
        : (() => {
            const baseProf = buildMergedProfile(prev, selectedScope);
            const nextProf = updater(baseProf);
            return {
              ...prev,
              perServerOverrides: {
                ...prev.perServerOverrides,
                [selectedScope]: nextProf,
              },
            };
          })();
      latestConfigRef.current = next;
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
      }
      autoSaveTimerRef.current = setTimeout(() => {
        autoSaveTimerRef.current = null;
        void persistModerationConfigToServer(latestConfigRef.current, true);
      }, 350);
      return next;
    });
  };

  const handleSaveModerationConfig = async (overrideCfg?: ModerationConfig) => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    const payloadCfg = overrideCfg || latestConfigRef.current;
    await persistModerationConfigToServer(payloadCfg, false);
  };

  const handleClearServerOverride = async () => {
    if (selectedScope === 'global') return;
    const nextOverrides = { ...(config.perServerOverrides || {}) };
    delete nextOverrides[selectedScope];
    const nextCfg: ModerationConfig = { ...config, perServerOverrides: nextOverrides };
    isDirtyRef.current = false;
    setConfig(nextCfg);
    await handleSaveModerationConfig(nextCfg);
  };

  const handleAddBadWord = () => {
    const pat = newWordPattern.trim();
    if (!pat) return;
    const rule: ModerationBadWordRule = {
      id: `bw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      pattern: pat,
      matchType: newWordMatchType,
      enabled: true,
      note: newWordNote.trim() || undefined,
    };
    updateActiveProfile((p) => ({
      ...p,
      badWords: { ...p.badWords, rules: [rule, ...p.badWords.rules] },
    }));
    setNewWordPattern('');
    setNewWordNote('');
  };

  const handleBulkAddBadWords = () => {
    const lines = bulkBadWordsText
      .split(/[\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length === 0) return;
    const existingSet = new Set(
      activeProfile.badWords.rules.map((r) => r.pattern.toLowerCase())
    );
    const added: ModerationBadWordRule[] = [];
    for (const word of lines) {
      if (existingSet.has(word.toLowerCase())) continue;
      existingSet.add(word.toLowerCase());
      added.push({
        id: `bw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        pattern: word,
        matchType: 'contains',
        enabled: true,
      });
    }
    updateActiveProfile((p) => ({
      ...p,
      badWords: { ...p.badWords, rules: [...added, ...p.badWords.rules] },
    }));
    setBulkBadWordsText('');
    setShowBulkBadWords(false);
    onShowToast(`Добавлено слов в фильтр чата: ${added.length}`);
  };

  const handleAddWhitelistGuid = () => {
    const guid = newWhitelistGuid.trim();
    if (!guid) return;
    if (
      activeProfile.whitelist.entries.some(
        (e) => e.guid.toLowerCase() === guid.toLowerCase()
      )
    ) {
      onShowToast('Этот GUID уже есть в Whitelist.');
      return;
    }
    updateActiveProfile((p) => ({
      ...p,
      whitelist: {
        ...p.whitelist,
        entries: [
          {
            guid,
            note: newWhitelistNote.trim(),
            addedAt: new Date().toISOString(),
            addedBy: currentUser?.nickname || 'Admin',
          },
          ...p.whitelist.entries,
        ],
      },
    }));
    setNewWhitelistGuid('');
    setNewWhitelistNote('');
  };

  const handleAddVipGuid = () => {
    const guid = newVipGuid.trim();
    if (!guid) return;
    if (
      activeProfile.reservedSlots.vipEntries.some(
        (e) => e.guid.toLowerCase() === guid.toLowerCase()
      )
    ) {
      onShowToast('Этот GUID уже есть в списке VIP слотов.');
      return;
    }
    updateActiveProfile((p) => ({
      ...p,
      reservedSlots: {
        ...p.reservedSlots,
        vipEntries: [
          {
            guid,
            note: newVipNote.trim(),
            addedAt: new Date().toISOString(),
          },
          ...p.reservedSlots.vipEntries,
        ],
      },
    }));
    setNewVipGuid('');
    setNewVipNote('');
  };

  const handleAddCustomCommand = () => {
    const rawCmd = newCmdName.trim();
    if (!rawCmd) return;
    const normalized = rawCmd.startsWith('!') ? rawCmd : `!${rawCmd}`;
    const cmd: ModerationChatCommandRule = {
      id: `cmd-${Date.now()}`,
      command: normalized.toLowerCase(),
      aliases: [],
      description: newCmdDesc.trim() || 'Пользовательская команда',
      actionType: newCmdAction,
      rconTemplate: newCmdAction === 'rcon_template' ? newCmdTemplate.trim() : undefined,
      responseTemplate: newCmdAction === 'reply_text' ? newCmdTemplate.trim() : undefined,
      minLevel: newCmdLevel,
      enabled: true,
      announceGlobal: true,
    };
    updateActiveProfile((p) => ({
      ...p,
      commands: [...p.commands, cmd],
    }));
    setNewCmdName('');
    setNewCmdDesc('');
    setNewCmdTemplate('');
  };

  const handleTestCommand = async () => {
    if (!testCmdInput.trim()) return;
    setTestCmdResult(null);
    try {
      const resp = await fetch(`${apiBaseUrl}/api/moderation/execute-command-test`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getActiveAdminAuthHeaders(),
        },
        body: JSON.stringify({
          serverId: currentServer?.id || '',
          command: testCmdInput.trim(),
          senderName: currentUser?.nickname || 'AdminConsole',
          senderGuid: currentUser?.playerGuid || '',
        }),
      });
      const json = await resp.json();
      setTestCmdResult(json?.message || 'Выполнено.');
      if (Array.isArray(json?.auditLogs)) {
        await fetchModerationData();
      }
    } catch (err: any) {
      setTestCmdResult(err instanceof Error ? err.message : 'Ошибка теста команды.');
    }
  };

  const handleExportNativeFiles = async () => {
    setIsExporting(true);
    try {
      const targetSrvId =
        selectedScope !== 'global' ? selectedScope : currentServer?.id || '';
      const resp = await fetch(`${apiBaseUrl}/api/moderation/export-native`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getActiveAdminAuthHeaders(),
        },
        body: JSON.stringify({ serverId: targetSrvId }),
      });
      const json = await resp.json();
      if (json?.success && json.files) {
        setExportedFiles(json.files);
        setSelectedExportFile('Config.cfg');
        onShowToast('Конфигурационные файлы модерации сгенерированы.');
      }
    } finally {
      setIsExporting(false);
    }
  };

  const handleDownloadFile = (fileName: string, content: string) => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  };

  const filteredAuditLogs = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    return auditLogs.filter((item) => {
      if (auditFilter !== 'all' && item.category !== auditFilter) return false;
      if (!q) return true;
      return (
        item.playerName.toLowerCase().includes(q) ||
        item.detail.toLowerCase().includes(q) ||
        item.serverName.toLowerCase().includes(q)
      );
    });
  }, [auditLogs, auditFilter, auditSearch]);

  const hasServerOverride =
    selectedScope !== 'global' &&
    Boolean(config.perServerOverrides?.[selectedScope]);

  return (
    <div className="space-y-5">
      {/* Верхняя панель статуса серверного движка BattlEye */}
      <div className="bg-slate-900/95 border border-amber-500/30 rounded-2xl p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-4 shadow-lg">
        <div className="flex items-start space-x-3">
          <div className="w-10 h-10 rounded-xl bg-amber-500/20 border border-amber-500/40 flex items-center justify-center shrink-0">
            <ShieldCheck className="w-5 h-5 text-amber-400" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base sm:text-lg font-bold text-white">
                Встроенный движок модерации серверов
              </h2>
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                  activeProfile.enabled
                    ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                    : 'bg-rose-500/20 text-rose-300 border-rose-500/40'
                }`}
              >
                {activeProfile.enabled ? 'МОДЕРАЦИЯ АКТИВНА' : 'МОДЕРАЦИЯ ОТКЛЮЧЕНА'}
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              Работает непрерывно на стороне сервера поверх RCON: фильтр ников и чата, антифлуд, чат-команды (!), Whitelist, резерв слотов и кик из лобби.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center space-x-2 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={activeProfile.enabled}
              onChange={(e) =>
                updateActiveProfile((p) => ({ ...p, enabled: e.target.checked }))
              }
              className="rounded border-slate-700 text-amber-500"
            />
            <span className="font-semibold">Включить модерацию</span>
          </label>

          <select
            value={selectedScope}
            onChange={(e) => setSelectedScope(e.target.value)}
            className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-amber-300 font-semibold"
          >
            <option value="global">Профиль: Глобальный (все серверы)</option>
            {servers.map((s) => (
              <option key={s.id} value={s.id}>
                Сервер: {s.name}
                {config.perServerOverrides?.[s.id] ? ' [Свой профиль]' : ''}
              </option>
            ))}
          </select>

          {hasServerOverride && (
            <button
              type="button"
              onClick={() => void handleClearServerOverride()}
              className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs cursor-pointer"
              title="Удалить индивидуальный профиль и вернуть глобальные настройки"
            >
              Сбросить к глобальным
            </button>
          )}

          <button
            type="button"
            disabled={isLoading}
            onClick={() => void fetchModerationData()}
            className="p-2 rounded-xl bg-slate-950 hover:bg-slate-800 border border-slate-800 text-slate-300 cursor-pointer"
            title="Обновить состояние модерации с сервера"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          </button>

          <button
            type="button"
            disabled={isSaving}
            onClick={() => void handleSaveModerationConfig()}
            className="inline-flex items-center space-x-1.5 px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-bold text-xs cursor-pointer shadow-lg shadow-amber-500/20 disabled:opacity-50"
          >
            {isSaving ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Save className="w-4 h-4" />
            )}
            <span>Сохранить настройки</span>
          </button>
        </div>
      </div>

      {/* Внутренние подвкладки BattlEye */}
      <div className="flex flex-wrap gap-2 border-b border-slate-800 pb-3">
        {(
          [
            { id: 'nicks', label: 'Ники и Правила', icon: UserX },
            { id: 'chat_flood', label: 'Чат: BadWords и Антифлуд', icon: MessageSquareWarning },
            { id: 'access_slots', label: 'Whitelist, Слоты и Лобби', icon: Users },
            { id: 'commands', label: 'Чат-команды (!) и Права GUID', icon: Terminal },
            { id: 'audit_export', label: 'Журнал модерации, Чат-файлы и Экспорт', icon: FileCode2 },
          ] as const
        ).map((t) => {
          const Icon = t.icon;
          const active = subTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`inline-flex items-center space-x-2 px-3.5 py-2 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                active
                  ? 'bg-amber-500 text-black shadow-md shadow-amber-500/20'
                  : 'bg-slate-900 text-slate-300 border border-slate-800 hover:bg-slate-800 hover:text-white'
              }`}
            >
              <Icon className="w-4 h-4" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* ПОДВКЛАДКА 1: НИКИ И ПРАВИЛА ([Misc] + Запрещённые ники) */}
      {subTab === 'nicks' && (
        <div className="space-y-6">
          <div className="bg-slate-900/90 border border-amber-500/30 rounded-2xl p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center space-x-2">
                  <Shield className="w-4 h-4 text-amber-400" />
                  <span>Правила валидации никнеймов игроков</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Проверка минимальной и максимальной длины ника, запрещённых спецсимволов и режима только-ASCII при входе на сервер.
                </p>
              </div>
              <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.nickValidation.enabled}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      nickValidation: { ...p.nickValidation, enabled: e.target.checked },
                    }))
                  }
                />
                <span className="font-semibold">Включить проверку правил ника</span>
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Мин. длина ника (MinPlayerNameLength)
                </label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={activeProfile.nickValidation.minLength}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      nickValidation: {
                        ...p.nickValidation,
                        minLength: Math.max(1, Number(e.target.value) || 2),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Макс. длина ника (MaxPlayerNameLength)
                </label>
                <input
                  type="number"
                  min={4}
                  max={64}
                  value={activeProfile.nickValidation.maxLength}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      nickValidation: {
                        ...p.nickValidation,
                        maxLength: Math.max(4, Number(e.target.value) || 28),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div className="md:col-span-2">
                <label className="block text-[11px] text-slate-400 mb-1">
                  Запрещённые символы в нике (DisallowPlayerNameChars)
                </label>
                <input
                  type="text"
                  value={activeProfile.nickValidation.disallowChars}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      nickValidation: { ...p.nickValidation, disallowChars: e.target.value },
                    }))
                  }
                  placeholder="{}[]%$<>`~"
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-amber-300 font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Причина кика при нарушении длины ({'{min}'}, {'{max}'})
                </label>
                <input
                  type="text"
                  value={activeProfile.nickValidation.customLengthKickReason}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      nickValidation: {
                        ...p.nickValidation,
                        customLengthKickReason: e.target.value,
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Причина кика за запрещённые символы ({'{chars}'})
                </label>
                <input
                  type="text"
                  value={activeProfile.nickValidation.customCharsKickReason}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      nickValidation: {
                        ...p.nickValidation,
                        customCharsKickReason: e.target.value,
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-4 text-xs text-slate-300">
              <label className="inline-flex items-center space-x-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.nickValidation.asciiOnly}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      nickValidation: { ...p.nickValidation, asciiOnly: e.target.checked },
                    }))
                  }
                />
                <span>Только латинские ASCII символы в нике (AsciiNickOnly)</span>
              </label>
              <label className="inline-flex items-center space-x-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.nickValidation.protectAdmins}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      nickValidation: { ...p.nickValidation, protectAdmins: e.target.checked },
                    }))
                  }
                />
                <span>Не применять к администраторам</span>
              </label>
              <label className="inline-flex items-center space-x-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.nickValidation.announceInGlobalChat}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      nickValidation: {
                        ...p.nickValidation,
                        announceInGlobalChat: e.target.checked,
                      },
                    }))
                  }
                />
                <span>Писать причину кика в глобальный чат</span>
              </label>
            </div>
          </div>

          {/* Существующая таблица и словарь запрещённых ников (BadNames) */}
          {children}
        </div>
      )}

      {/* ПОДВКЛАДКА 2: ФИЛЬТР ЧАТА (BadWords) И МГНОВЕННЫЙ АНТИФЛУД (FloodControl) */}
      {subTab === 'chat_flood' && (
        <div className="space-y-5">
          {/* Блок 1: BadWords.txt & AsciiChatOnly */}
          <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center space-x-2">
                  <MessageSquareWarning className="w-4 h-4 text-rose-400" />
                  <span>Фильтр чата (BadWords) и система предупреждений</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Мгновенная серверная фильтрация мата, оскорблений, рекламы и запрещённых символов в игровом чате с накопительными предупреждениями.
                </p>
              </div>
              <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.badWords.enabled}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      badWords: { ...p.badWords, enabled: e.target.checked },
                    }))
                  }
                />
                <span className="font-bold">Включить фильтр чата</span>
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Лимит предупреждений (Warnings)
                </label>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={activeProfile.badWords.maxWarnings}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      badWords: {
                        ...p.badWords,
                        maxWarnings: Math.max(1, Number(e.target.value) || 3),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Сброс предупреждений (мин.)
                </label>
                <input
                  type="number"
                  min={1}
                  max={1440}
                  value={activeProfile.badWords.warningExpiryMinutes}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      badWords: {
                        ...p.badWords,
                        warningExpiryMinutes: Math.max(1, Number(e.target.value) || 30),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Длительность авто-бана (мин., если включен)
                </label>
                <input
                  type="number"
                  min={1}
                  max={43200}
                  value={activeProfile.badWords.banMinutes}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      badWords: {
                        ...p.badWords,
                        banMinutes: Math.max(1, Number(e.target.value) || 60),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div className="flex flex-col justify-end space-y-1.5 text-xs text-slate-300">
                <label className="inline-flex items-center space-x-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={activeProfile.badWords.autoBanOnMaxWarnings}
                    onChange={(e) =>
                      updateActiveProfile((p) => ({
                        ...p,
                        badWords: { ...p.badWords, autoBanOnMaxWarnings: e.target.checked },
                      }))
                    }
                  />
                  <span>Банить вместо кика на последнем варне</span>
                </label>
                <label className="inline-flex items-center space-x-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={activeProfile.badWords.protectAdmins}
                    onChange={(e) =>
                      updateActiveProfile((p) => ({
                        ...p,
                        badWords: { ...p.badWords, protectAdmins: e.target.checked },
                      }))
                    }
                  />
                  <span>Не наказывать админов</span>
                </label>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Текст предупреждения ({'{warn}'}, {'{max}'}, {'{player}'})
                </label>
                <input
                  type="text"
                  value={activeProfile.badWords.warningMessageTemplate}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      badWords: { ...p.badWords, warningMessageTemplate: e.target.value },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Причина кика/бана при превышении ({'{max}'}, {'{player}'})
                </label>
                <input
                  type="text"
                  value={activeProfile.badWords.kickReasonTemplate}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      badWords: { ...p.badWords, kickReasonTemplate: e.target.value },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>

            <div className="rounded-xl bg-slate-950 border border-slate-800 p-3 space-y-2">
              <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.badWords.asciiChatOnly}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      badWords: { ...p.badWords, asciiChatOnly: e.target.checked },
                    }))
                  }
                />
                <span>Контроль разрешённых символов в чате (AsciiChatOnly + IgnoreChatChars)</span>
              </label>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Допустимые не-ASCII символы (кириллица и спецзнаки уже включены по умолчанию):
                </label>
                <input
                  type="text"
                  value={activeProfile.badWords.ignoreChatChars}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      badWords: { ...p.badWords, ignoreChatChars: e.target.value },
                    }))
                  }
                  className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-[11px] text-slate-300 font-mono"
                />
              </div>
            </div>

            {/* Добавление слов в BadWords */}
            <div className="pt-2 border-t border-slate-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-bold text-white">
                  Список запрещённых слов и фраз ({activeProfile.badWords.rules.length})
                </span>
                <button
                  type="button"
                  onClick={() => setShowBulkBadWords((v) => !v)}
                  className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-amber-300 cursor-pointer"
                >
                  {showBulkBadWords ? 'Скрыть массовый ввод' : 'Добавить списком'}
                </button>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
                <input
                  type="text"
                  value={newWordPattern}
                  onChange={(e) => setNewWordPattern(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleAddBadWord();
                  }}
                  placeholder="Слово, фраза или RegExp..."
                  className="md:col-span-4 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
                <select
                  value={newWordMatchType}
                  onChange={(e) => setNewWordMatchType(e.target.value as ModerationMatchType)}
                  className="md:col-span-2 px-2.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                >
                  <option value="contains">Содержит</option>
                  <option value="exact">Точно</option>
                  <option value="regex">RegExp</option>
                </select>
                <input
                  type="text"
                  value={newWordNote}
                  onChange={(e) => setNewWordNote(e.target.value)}
                  placeholder="Заметка (необязательно)"
                  className="md:col-span-4 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-300"
                />
                <button
                  type="button"
                  onClick={handleAddBadWord}
                  className="md:col-span-2 px-3 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs flex items-center justify-center space-x-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Добавить</span>
                </button>
              </div>

              {showBulkBadWords && (
                <div className="rounded-xl bg-slate-950 border border-slate-800 p-3 space-y-2">
                  <textarea
                    rows={3}
                    value={bulkBadWordsText}
                    onChange={(e) => setBulkBadWordsText(e.target.value)}
                    placeholder="По одному слову в строке или через запятую..."
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-xs text-white font-mono"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={handleBulkAddBadWords}
                      className="px-4 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black font-bold text-xs cursor-pointer"
                    >
                      Добавить все слова
                    </button>
                  </div>
                </div>
              )}

              {activeProfile.badWords.rules.length > 0 && (
                <div className="max-h-56 overflow-y-auto grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
                  {activeProfile.badWords.rules.map((r) => (
                    <div
                      key={r.id}
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-mono text-rose-300 font-semibold truncate">
                          {r.pattern}{' '}
                          <span className="text-[10px] text-slate-500">[{r.matchType}]</span>
                        </div>
                        {r.note && (
                          <div className="text-[10px] text-slate-400 truncate">{r.note}</div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          updateActiveProfile((p) => ({
                            ...p,
                            badWords: {
                              ...p.badWords,
                              rules: p.badWords.rules.filter((x) => x.id !== r.id),
                            },
                          }))
                        }
                        className="p-1 text-slate-400 hover:text-rose-400 cursor-pointer shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Блок 2: Мгновенный FloodControl */}
          <div className="bg-slate-900/90 border border-amber-500/30 rounded-2xl p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center space-x-2">
                  <AlertTriangle className="w-4 h-4 text-amber-400" />
                  <span>Мгновенный антифлуд (RCON FloodControl)</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Реагирует на частый спам или повторяющиеся сообщения в реальном времени с минимальной нагрузкой на сервер.
                </p>
              </div>
              <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.floodControl.enabled}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      floodControl: { ...p.floodControl, enabled: e.target.checked },
                    }))
                  }
                />
                <span className="font-bold">Включить FloodControl</span>
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Макс. сообщений (FloodControl)
                </label>
                <input
                  type="number"
                  min={2}
                  max={30}
                  value={activeProfile.floodControl.maxMessages}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      floodControl: {
                        ...p.floodControl,
                        maxMessages: Math.max(2, Number(e.target.value) || 5),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Окно времени (сек)</label>
                <input
                  type="number"
                  min={2}
                  max={120}
                  value={activeProfile.floodControl.windowSeconds}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      floodControl: {
                        ...p.floodControl,
                        windowSeconds: Math.max(2, Number(e.target.value) || 10),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Порог дублей подряд
                </label>
                <input
                  type="number"
                  min={2}
                  max={15}
                  value={activeProfile.floodControl.maxDuplicates}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      floodControl: {
                        ...p.floodControl,
                        maxDuplicates: Math.max(2, Number(e.target.value) || 3),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Действие при флуде</label>
                <select
                  value={activeProfile.floodControl.action}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      floodControl: {
                        ...p.floodControl,
                        action: e.target.value as 'warn' | 'kick',
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                >
                  <option value="warn">Предупредить игрока</option>
                  <option value="kick">Кикнуть с сервера</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Сообщение предупреждения ({'{player}'})
                </label>
                <input
                  type="text"
                  value={activeProfile.floodControl.warningMessage}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      floodControl: { ...p.floodControl, warningMessage: e.target.value },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Причина кика</label>
                <input
                  type="text"
                  value={activeProfile.floodControl.kickReason}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      floodControl: { ...p.floodControl, kickReason: e.target.value },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ПОДВКЛАДКА 3: WHITELIST, РЕЗЕРВ СЛОТОВ (SlotLimit) И ЛОББИ-КИКЕР */}
      {subTab === 'access_slots' && (
        <div className="space-y-5">
          {/* 1. GUID Whitelist */}
          <div className="bg-slate-900/90 border border-emerald-500/30 rounded-2xl p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center space-x-2">
                  <UserCheck className="w-4 h-4 text-emerald-400" />
                  <span>Белый список GUID игроков</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Когда включен — на сервер пускаются только игроки с GUID из списка (и администраторы, если отмечено).
                </p>
              </div>
              <div className="flex items-center gap-4 text-xs">
                <label className="inline-flex items-center space-x-2 text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={activeProfile.whitelist.autoAllowAdmins}
                    onChange={(e) =>
                      updateActiveProfile((p) => ({
                        ...p,
                        whitelist: { ...p.whitelist, autoAllowAdmins: e.target.checked },
                      }))
                    }
                  />
                  <span>Пропускать админов автоматически</span>
                </label>
                <label className="inline-flex items-center space-x-2 text-white font-bold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={activeProfile.whitelist.enabled}
                    onChange={(e) =>
                      updateActiveProfile((p) => ({
                        ...p,
                        whitelist: { ...p.whitelist, enabled: e.target.checked },
                      }))
                    }
                  />
                  <span>Включить Whitelist</span>
                </label>
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-slate-400 mb-1">
                Сообщение при отказе (кике) игрокам не из Whitelist
              </label>
              <input
                type="text"
                value={activeProfile.whitelist.kickMessage}
                onChange={(e) =>
                  updateActiveProfile((p) => ({
                    ...p,
                    whitelist: { ...p.whitelist, kickMessage: e.target.value },
                  }))
                }
                className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
              <input
                type="text"
                value={newWhitelistGuid}
                onChange={(e) => setNewWhitelistGuid(e.target.value)}
                placeholder="BattlEye GUID игрока (32 символа)"
                className="md:col-span-5 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
              />
              <input
                type="text"
                value={newWhitelistNote}
                onChange={(e) => setNewWhitelistNote(e.target.value)}
                placeholder="Позывной / Заметка"
                className="md:col-span-5 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-300"
              />
              <button
                type="button"
                onClick={handleAddWhitelistGuid}
                className="md:col-span-2 px-3 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black font-bold text-xs cursor-pointer flex items-center justify-center space-x-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Добавить GUID</span>
              </button>
            </div>

            {activeProfile.whitelist.entries.length > 0 && (
              <div className="max-h-48 overflow-y-auto grid grid-cols-1 md:grid-cols-2 gap-2">
                {activeProfile.whitelist.entries.map((entry) => (
                  <div
                    key={entry.guid}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-emerald-300 truncate">{entry.guid}</div>
                      <div className="text-[10px] text-slate-400 truncate">
                        {entry.note || 'Без заметки'} • {entry.addedBy}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        updateActiveProfile((p) => ({
                          ...p,
                          whitelist: {
                            ...p.whitelist,
                            entries: p.whitelist.entries.filter((x) => x.guid !== entry.guid),
                          },
                        }))
                      }
                      className="p-1 text-slate-400 hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 2. Резерв слотов (SlotLimit) */}
          <div className="bg-slate-900/90 border border-sky-500/30 rounded-2xl p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center space-x-2">
                  <Users className="w-4 h-4 text-sky-400" />
                  <span>Резервирование слотов сервера</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Резервирует последние N слотов сервера для администраторов и VIP GUID. Обычные игроки сверх порога автоматически кикаются.
                </p>
              </div>
              <label className="inline-flex items-center space-x-2 text-xs text-white font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.reservedSlots.enabled}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      reservedSlots: { ...p.reservedSlots, enabled: e.target.checked },
                    }))
                  }
                />
                <span>Включить резерв слотов</span>
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Количество зарезервированных слотов
                </label>
                <input
                  type="number"
                  min={1}
                  max={64}
                  value={activeProfile.reservedSlots.reservedCount}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      reservedSlots: {
                        ...p.reservedSlots,
                        reservedCount: Math.max(1, Number(e.target.value) || 2),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>
              <div className="md:col-span-2">
                <label className="block text-[11px] text-slate-400 mb-1">
                  Сообщение кика при занятии VIP-слота
                </label>
                <input
                  type="text"
                  value={activeProfile.reservedSlots.kickMessage}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      reservedSlots: { ...p.reservedSlots, kickMessage: e.target.value },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
              <input
                type="text"
                value={newVipGuid}
                onChange={(e) => setNewVipGuid(e.target.value)}
                placeholder="VIP BattlEye GUID"
                className="md:col-span-5 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
              />
              <input
                type="text"
                value={newVipNote}
                onChange={(e) => setNewVipNote(e.target.value)}
                placeholder="Ник VIP игрока"
                className="md:col-span-5 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-300"
              />
              <button
                type="button"
                onClick={handleAddVipGuid}
                className="md:col-span-2 px-3 py-2 rounded-xl bg-sky-500 hover:bg-sky-400 text-black font-bold text-xs cursor-pointer flex items-center justify-center space-x-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Добавить VIP</span>
              </button>
            </div>

            {activeProfile.reservedSlots.vipEntries.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {activeProfile.reservedSlots.vipEntries.map((v) => (
                  <div
                    key={v.guid}
                    className="flex items-center space-x-2 px-2.5 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs"
                  >
                    <span className="font-mono text-sky-300">{v.note || v.guid}</span>
                    <button
                      type="button"
                      onClick={() =>
                        updateActiveProfile((p) => ({
                          ...p,
                          reservedSlots: {
                            ...p.reservedSlots,
                            vipEntries: p.reservedSlots.vipEntries.filter(
                              (x) => x.guid !== v.guid
                            ),
                          },
                        }))
                      }
                      className="text-slate-400 hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 3. Lobby Idle Kicker (KickLobbyIdlers) */}
          <div className="bg-slate-900/90 border border-amber-500/30 rounded-2xl p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center space-x-2">
                  <Clock className="w-4 h-4 text-amber-400" />
                  <span>Авто-кик за простой в лобби</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Освобождает слоты от игроков, застрявших в лобби дольше указанного времени (минимум 60 секунд).
                </p>
              </div>
              <label className="inline-flex items-center space-x-2 text-xs text-white font-bold cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.lobbyIdle.enabled}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      lobbyIdle: { ...p.lobbyIdle, enabled: e.target.checked },
                    }))
                  }
                />
                <span>Включить кик из лобби</span>
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">
                  Лимит времени в лобби (сек., мин. 60)
                </label>
                <input
                  type="number"
                  min={60}
                  max={3600}
                  value={activeProfile.lobbyIdle.maxIdleSeconds}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      lobbyIdle: {
                        ...p.lobbyIdle,
                        maxIdleSeconds: Math.max(60, Number(e.target.value) || 300),
                      },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
                />
              </div>

              <div className="md:col-span-2">
                <label className="block text-[11px] text-slate-400 mb-1">
                  Причина кика ({'{seconds}'})
                </label>
                <input
                  type="text"
                  value={activeProfile.lobbyIdle.kickMessage}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      lobbyIdle: { ...p.lobbyIdle, kickMessage: e.target.value },
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                />
              </div>
            </div>

            <div className="flex flex-wrap gap-4 text-xs text-slate-300">
              <label className="inline-flex items-center space-x-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.lobbyIdle.exemptAdmins}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      lobbyIdle: { ...p.lobbyIdle, exemptAdmins: e.target.checked },
                    }))
                  }
                />
                <span>Исключить администраторов</span>
              </label>
              <label className="inline-flex items-center space-x-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={activeProfile.lobbyIdle.exemptVip}
                  onChange={(e) =>
                    updateActiveProfile((p) => ({
                      ...p,
                      lobbyIdle: { ...p.lobbyIdle, exemptVip: e.target.checked },
                    }))
                  }
                />
                <span>Исключить VIP GUID</span>
              </label>
            </div>
          </div>
        </div>
      )}

      {/* ПОДВКЛАДКА 4: ИГРОВЫЕ ЧАТ-КОМАНДЫ (!) И УРОВНИ ПРАВ GUID (Commands & Admins) */}
      {subTab === 'commands' && (
        <div className="space-y-5">
          {/* Тестовая строка выполнения !-команды */}
          <div className="bg-slate-900/90 border border-amber-500/30 rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-white flex items-center space-x-2">
                <Terminal className="w-4 h-4 text-amber-400" />
                <span>Проверка выполнения игровой команды модерации (!) на сервере</span>
              </div>
              {testCmdResult && (
                <span className="text-xs text-emerald-300 font-mono">{testCmdResult}</span>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                type="text"
                value={testCmdInput}
                onChange={(e) => setTestCmdInput(e.target.value)}
                placeholder="!uptime, !help, !players, !rules..."
                className="flex-1 min-w-[200px] px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-amber-300 font-mono"
              />
              <button
                type="button"
                onClick={() => void handleTestCommand()}
                className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-bold text-xs cursor-pointer"
              >
                Выполнить тест команды
              </button>
            </div>
          </div>

          {/* Таблица чат-команд Commands.xml */}
          <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-white">
                  Команды игрового чата (`!` Commands.xml) — {activeProfile.commands.length}
                </h3>
                <p className="text-[11px] text-slate-400">
                  Уровни доступа автоматически привязаны к GUID администраторов (0=Master, 1=Senior, 2=Admin, 3=Moderator, 99=Все игроки).
                </p>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-950 text-slate-400 text-[11px] uppercase border-b border-slate-800">
                    <th className="py-2.5 px-3">Вкл</th>
                    <th className="py-2.5 px-3">Команда и алиасы</th>
                    <th className="py-2.5 px-3">Описание / Шаблон</th>
                    <th className="py-2.5 px-3">Уровень доступа</th>
                    <th className="py-2.5 px-3 text-right">Удалить</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {activeProfile.commands.map((cmd) => (
                    <tr key={cmd.id} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-3">
                        <input
                          type="checkbox"
                          checked={cmd.enabled}
                          onChange={(e) =>
                            updateActiveProfile((p) => ({
                              ...p,
                              commands: p.commands.map((x) =>
                                x.id === cmd.id ? { ...x, enabled: e.target.checked } : x
                              ),
                            }))
                          }
                        />
                      </td>
                      <td className="py-2.5 px-3 font-mono">
                        <div className="font-bold text-amber-300">{cmd.command}</div>
                        {cmd.aliases.length > 0 && (
                          <div className="text-[10px] text-slate-500">
                            {cmd.aliases.join(', ')}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-slate-300 space-y-1">
                        <div>{cmd.description}</div>
                        {(cmd.actionType === 'builtin_rules' ||
                          cmd.actionType === 'reply_text') && (
                          <input
                            type="text"
                            value={cmd.responseTemplate || ''}
                            onChange={(e) =>
                              updateActiveProfile((p) => ({
                                ...p,
                                commands: p.commands.map((x) =>
                                  x.id === cmd.id
                                    ? { ...x, responseTemplate: e.target.value }
                                    : x
                                ),
                              }))
                            }
                            placeholder="Текст ответа в чат..."
                            className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] text-slate-200"
                          />
                        )}
                        {cmd.actionType === 'rcon_template' && (
                          <input
                            type="text"
                            value={cmd.rconTemplate || ''}
                            onChange={(e) =>
                              updateActiveProfile((p) => ({
                                ...p,
                                commands: p.commands.map((x) =>
                                  x.id === cmd.id
                                    ? { ...x, rconTemplate: e.target.value }
                                    : x
                                ),
                              }))
                            }
                            placeholder="RCON шаблон (напр. #mission {args})"
                            className="w-full px-2 py-1 rounded bg-slate-950 border border-slate-800 text-[11px] font-mono text-sky-300"
                          />
                        )}
                      </td>
                      <td className="py-2.5 px-3">
                        <select
                          value={cmd.minLevel}
                          onChange={(e) =>
                            updateActiveProfile((p) => ({
                              ...p,
                              commands: p.commands.map((x) =>
                                x.id === cmd.id
                                  ? { ...x, minLevel: Number(e.target.value) as ModerationAdminLevel }
                                  : x
                              ),
                            }))
                          }
                          className="bg-slate-950 border border-slate-800 rounded-lg px-2 py-1 text-xs text-white"
                        >
                          {Object.entries(ADMIN_LEVEL_LABELS).map(([lvl, label]) => (
                            <option key={lvl} value={lvl}>
                              {label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        {!cmd.actionType.startsWith('builtin_') ? (
                          <button
                            type="button"
                            onClick={() =>
                              updateActiveProfile((p) => ({
                                ...p,
                                commands: p.commands.filter((x) => x.id !== cmd.id),
                              }))
                            }
                            className="p-1 text-rose-400 hover:bg-rose-500/20 rounded cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        ) : (
                          <span className="text-[10px] text-slate-500">встроенная</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Добавить пользовательскую !-команду */}
            <div className="pt-3 border-t border-slate-800 grid grid-cols-1 md:grid-cols-12 gap-2">
              <input
                type="text"
                value={newCmdName}
                onChange={(e) => setNewCmdName(e.target.value)}
                placeholder="!discord"
                className="md:col-span-2 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
              />
              <select
                value={newCmdAction}
                onChange={(e) => setNewCmdAction(e.target.value as ModerationCommandActionType)}
                className="md:col-span-2 px-2 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              >
                <option value="reply_text">Ответ в чат</option>
                <option value="rcon_template">RCON шаблон</option>
              </select>
              <input
                type="text"
                value={newCmdTemplate}
                onChange={(e) => setNewCmdTemplate(e.target.value)}
                placeholder={
                  newCmdAction === 'rcon_template'
                    ? 'Команда RCON: #missions'
                    : 'Текст ответа в чат: Наш Discord...'
                }
                className="md:col-span-4 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              />
              <select
                value={newCmdLevel}
                onChange={(e) => setNewCmdLevel(Number(e.target.value) as ModerationAdminLevel)}
                className="md:col-span-2 px-2 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              >
                {Object.entries(ADMIN_LEVEL_LABELS).map(([lvl, label]) => (
                  <option key={lvl} value={lvl}>
                    {label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleAddCustomCommand}
                className="md:col-span-2 px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-bold text-xs cursor-pointer"
              >
                + Команда
              </button>
            </div>
          </div>

          {/* Дополнительные GUID администраторов (Admins.xml overrides) */}
          <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 space-y-3">
            <div>
              <h3 className="text-sm font-bold text-white">
                Переопределения уровней доступа GUID администраторов
              </h3>
              <p className="text-[11px] text-slate-400">
                По умолчанию система использует BattlEye GUID из карточек учётных записей админов. Здесь можно добавить дополнительные GUID с точным уровнем (0–3).
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-12 gap-2">
              <input
                type="text"
                value={newOverrideGuid}
                onChange={(e) => setNewOverrideGuid(e.target.value)}
                placeholder="BattlEye GUID"
                className="md:col-span-4 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono"
              />
              <input
                type="text"
                value={newOverrideName}
                onChange={(e) => setNewOverrideName(e.target.value)}
                placeholder="Имя / Позывной"
                className="md:col-span-3 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              />
              <select
                value={newOverrideLevel}
                onChange={(e) => setNewOverrideLevel(Number(e.target.value) as 0 | 1 | 2 | 3)}
                className="md:col-span-3 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              >
                <option value={0}>0 — Мастер</option>
                <option value={1}>1 — Старший админ</option>
                <option value={2}>2 — Админ</option>
                <option value={3}>3 — Модератор</option>
              </select>
              <button
                type="button"
                onClick={() => {
                  if (!newOverrideGuid.trim()) return;
                  updateActiveProfile((p) => ({
                    ...p,
                    adminOverrides: [
                      ...p.adminOverrides,
                      {
                        id: `adm-${Date.now()}`,
                        guid: newOverrideGuid.trim(),
                        name: newOverrideName.trim() || 'Admin',
                        level: newOverrideLevel,
                      },
                    ],
                  }));
                  setNewOverrideGuid('');
                  setNewOverrideName('');
                }}
                className="md:col-span-2 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-300 font-bold text-xs cursor-pointer"
              >
                + GUID прав
              </button>
            </div>
            {activeProfile.adminOverrides.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {activeProfile.adminOverrides.map((ov) => (
                  <div
                    key={ov.id}
                    className="flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs"
                  >
                    <span className="font-bold text-amber-300">L{ov.level}</span>
                    <span className="text-white">{ov.name}</span>
                    <span className="font-mono text-[10px] text-slate-400">{ov.guid}</span>
                    <button
                      type="button"
                      onClick={() =>
                        updateActiveProfile((p) => ({
                          ...p,
                          adminOverrides: p.adminOverrides.filter((x) => x.id !== ov.id),
                        }))
                      }
                      className="text-slate-400 hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ПОДВКЛАДКА 5: ЖУРНАЛ BattlEye, ЛОГИ КАНАЛОВ И ЭКСПОРТ XML/CFG */}
      {subTab === 'audit_export' && (
        <div className="space-y-5">
          {/* Экспорт нативных файлов Config.cfg / Admins.xml / Commands.xml / Scheduler.xml */}
          <div className="bg-slate-900/90 border border-sky-500/30 rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center space-x-2">
                  <FileCode2 className="w-4 h-4 text-sky-400" />
                  <span>Логирование чата по каналам и экспорт конфигураций</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Сохранение отдельных файлов логов по каналам на сервере и генерация нативного пакета `Config.cfg`, `Admins.xml`, `Commands.xml`, `Scheduler.xml`, `BadWords.txt`, `WhiteList.txt`.
                </p>
              </div>
              <div className="flex items-center gap-3">
                <label className="inline-flex items-center space-x-2 text-xs text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={activeProfile.logging.chatChannelFiles}
                    onChange={(e) =>
                      updateActiveProfile((p) => ({
                        ...p,
                        logging: { ...p.logging, chatChannelFiles: e.target.checked },
                      }))
                    }
                  />
                  <span>Писать логи чата в файлы по каналам</span>
                </label>
                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => void handleExportNativeFiles()}
                  className="inline-flex items-center space-x-1.5 px-3.5 py-2 rounded-xl bg-sky-500/20 hover:bg-sky-500/30 border border-sky-500/40 text-sky-200 text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {isExporting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  <span>Сгенерировать конфигурации</span>
                </button>
              </div>
            </div>

            {exportedFiles && (
              <div className="space-y-2 pt-2 border-t border-slate-800">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap gap-1.5">
                    {Object.keys(exportedFiles).map((fname) => (
                      <button
                        key={fname}
                        type="button"
                        onClick={() => setSelectedExportFile(fname)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-mono cursor-pointer ${
                          selectedExportFile === fname
                            ? 'bg-sky-500 text-black font-bold'
                            : 'bg-slate-950 text-slate-300 border border-slate-800'
                        }`}
                      >
                        {fname}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleDownloadFile(
                        selectedExportFile,
                        exportedFiles[selectedExportFile] || ''
                      )
                    }
                    className="inline-flex items-center space-x-1 px-3 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Скачать {selectedExportFile}</span>
                  </button>
                </div>
                <pre className="h-56 overflow-auto rounded-xl bg-slate-950 border border-slate-800 p-3 text-[11px] font-mono text-slate-200 whitespace-pre-wrap">
                  {exportedFiles[selectedExportFile] || ''}
                </pre>
              </div>
            )}
          </div>

          {/* Живой журнал событий модерации BattlEye */}
          <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center space-x-2">
                <ListFilter className="w-4 h-4 text-amber-400" />
                <h3 className="text-sm font-bold text-white">
                  Журнал срабатываний модерации ({filteredAuditLogs.length})
                </h3>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2" />
                  <input
                    type="text"
                    value={auditSearch}
                    onChange={(e) => setAuditSearch(e.target.value)}
                    placeholder="Поиск игрока или события..."
                    className="pl-8 pr-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                  />
                </div>
                <select
                  value={auditFilter}
                  onChange={(e) => setAuditFilter(e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded-xl px-3 py-1.5 text-xs text-white"
                >
                  <option value="all">Все категории</option>
                  <option value="chat_command">Чат-команды (!)</option>
                  <option value="bad_word">Фильтр чата (BadWords)</option>
                  <option value="flood">Антифлуд (FloodControl)</option>
                  <option value="nick_rule">Правила ников</option>
                  <option value="whitelist">Whitelist</option>
                  <option value="reserved_slot">Резерв слотов</option>
                  <option value="lobby_idle">Лобби-кикер</option>
                  <option value="rss">RSS-лента</option>
                </select>
                <button
                  type="button"
                  onClick={async () => {
                    const resp = await fetch(`${apiBaseUrl}/api/moderation/audit-logs/clear`, {
                      method: 'POST',
                      headers: getActiveAdminAuthHeaders(),
                    });
                    if (resp.ok) {
                      setAuditLogs([]);
                      onShowToast('Журнал модерации очищен.');
                    } else {
                      const json = await resp.json().catch(() => null);
                      onShowToast(json?.error || 'Недостаточно прав для очистки журнала.');
                    }
                  }}
                  className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-rose-300 cursor-pointer"
                >
                  Очистить
                </button>
              </div>
            </div>

            {filteredAuditLogs.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-500 font-mono">
                Событий модерации и команд пока не зафиксировано.
              </div>
            ) : (
              <div className="max-h-72 overflow-y-auto divide-y divide-slate-800/70 border border-slate-800 rounded-xl bg-slate-950/60">
                {filteredAuditLogs.map((entry) => (
                  <div
                    key={entry.id}
                    className="px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] font-mono text-slate-400">
                        {formatMoscowDateTime(entry.timestamp, { withMskSuffix: true })}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-slate-800 text-amber-300 text-[10px] font-mono">
                        {entry.serverName}
                      </span>
                      <span className="px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[10px] font-bold uppercase">
                        {entry.category}
                      </span>
                      <strong className="text-white font-mono">{entry.playerName}</strong>
                    </div>
                    <div className="text-[11px] text-slate-300 font-mono truncate max-w-xl">
                      {entry.detail}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default ServerModerationWorkspace;
