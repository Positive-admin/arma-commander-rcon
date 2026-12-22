import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Copy,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  buildClientServerApiUrl,
  getActiveAdminAuthHeaders,
  type ClusterFailoverServer,
} from '../services/clientServerConfig';

interface ServerClusterFailoverPanelProps {
  adminId: string;
  adminLogin?: string;
  onNotify?: (msg: string, isError?: boolean) => void;
}

interface ClusterServerConfigForm {
  serverId: string;
  role: 'primary' | 'standby';
  name: string;
  publicUrl: string;
  effectivePublicUrl: string;
  primaryUrl: string;
  priority: number;
  hasClusterSecret: boolean;
  clusterSecretInput: string;
}

export const ServerClusterFailoverPanel: React.FC<ServerClusterFailoverPanelProps> = ({
  adminId,
  adminLogin = '',
  onNotify,
}) => {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probingPeerId, setProbingPeerId] = useState<string | null>(null);
  const [peers, setPeers] = useState<ClusterFailoverServer[]>([]);
  const [primaryReachable, setPrimaryReachable] = useState(true);
  const [activeStandbyPromoted, setActiveStandbyPromoted] = useState(false);
  const [lastSyncError, setLastSyncError] = useState('');

  const [form, setForm] = useState<ClusterServerConfigForm>({
    serverId: '',
    role: 'primary',
    name: '',
    publicUrl: '',
    effectivePublicUrl: '',
    primaryUrl: '',
    priority: 1,
    hasClusterSecret: false,
    clusterSecretInput: '',
  });

  // Manual backup URL form
  const [showManualForm, setShowManualForm] = useState(false);
  const [manualName, setManualName] = useState('');
  const [manualUrl, setManualUrl] = useState('');
  const [manualPriority, setManualPriority] = useState(1);
  const [addingManual, setAddingManual] = useState(false);
  const [copiedEnv, setCopiedEnv] = useState(false);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const isDirtyRef = useRef(false);

  const authHeaders = useCallback((): Record<string, string> => {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...getActiveAdminAuthHeaders(),
    };
    if (adminId) h['X-Arma-Admin-Id'] = adminId;
    if (adminLogin) h['X-Admin-Login'] = adminLogin;
    return h;
  }, [adminId, adminLogin]);

  const loadClusterConfig = useCallback(async (isBackground = false) => {
    if (!adminId) return;
    if (!isBackground) setLoading(true);
    try {
      const res = await fetch(buildClientServerApiUrl('/api/server/cluster/config'), {
        method: 'GET',
        headers: authHeaders(),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.config) {
        if (!isBackground || !isDirtyRef.current) {
          isDirtyRef.current = false;
          setHasUnsavedChanges(false);
          setForm((prev) => ({
            ...prev,
            serverId: String(data.config.serverId || ''),
            role: data.config.role === 'standby' ? 'standby' : 'primary',
            name: String(data.config.name || ''),
            publicUrl: String(data.config.publicUrl || ''),
            effectivePublicUrl: String(data.config.effectivePublicUrl || ''),
            primaryUrl: String(data.config.primaryUrl || ''),
            priority: Math.max(1, Number(data.config.priority) || 1),
            hasClusterSecret: Boolean(data.config.hasClusterSecret),
            clusterSecretInput: '',
          }));
        } else {
          setForm((prev) => ({
            ...prev,
            serverId: String(data.config.serverId || prev.serverId),
            effectivePublicUrl: String(data.config.effectivePublicUrl || prev.effectivePublicUrl),
            hasClusterSecret: Boolean(data.config.hasClusterSecret),
          }));
        }
      }
      if (data?.cluster) {
        setPeers(Array.isArray(data.cluster.failoverServers) ? data.cluster.failoverServers : []);
        setPrimaryReachable(data.cluster.primaryReachable !== false);
        setActiveStandbyPromoted(Boolean(data.cluster.activeStandbyPromoted));
        setLastSyncError(String(data.cluster.lastPrimarySyncError || ''));
      }
    } catch {
      // ignore temporary fetch error
    } finally {
      if (!isBackground) setLoading(false);
    }
  }, [adminId, authHeaders]);

  useEffect(() => {
    void loadClusterConfig(false);
    const timer = setInterval(() => void loadClusterConfig(true), 15000);
    return () => clearInterval(timer);
  }, [loadClusterConfig]);

  const markFormDirty = () => {
    isDirtyRef.current = true;
    setHasUnsavedChanges(true);
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch(buildClientServerApiUrl('/api/server/cluster/config'), {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          adminId,
          adminLogin,
          role: form.role,
          name: form.name.trim(),
          publicUrl: form.publicUrl.trim(),
          primaryUrl: form.primaryUrl.trim(),
          priority: Number(form.priority) || 1,
          ...(form.clusterSecretInput.trim() ? { clusterSecret: form.clusterSecretInput.trim() } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || data?.success === false) {
        onNotify?.(data?.error || 'Не удалось сохранить настройки кластера', true);
        return;
      }
      isDirtyRef.current = false;
      setHasUnsavedChanges(false);
      if (data?.cluster) {
        setPeers(Array.isArray(data.cluster.failoverServers) ? data.cluster.failoverServers : []);
        setPrimaryReachable(data.cluster.primaryReachable !== false);
        setActiveStandbyPromoted(Boolean(data.cluster.activeStandbyPromoted));
        setLastSyncError(String(data.cluster.lastPrimarySyncError || ''));
      }
      setForm((prev) => ({
        ...prev,
        role: data?.config?.role === 'standby' ? 'standby' : 'primary',
        name: String(data?.config?.name ?? prev.name),
        publicUrl: String(data?.config?.publicUrl ?? prev.publicUrl),
        primaryUrl: String(data?.config?.primaryUrl ?? prev.primaryUrl),
        priority: Math.max(1, Number(data?.config?.priority ?? prev.priority) || 1),
        hasClusterSecret: Boolean(data?.config?.hasClusterSecret),
        effectivePublicUrl: String(data?.config?.effectivePublicUrl || prev.effectivePublicUrl),
        clusterSecretInput: '',
      }));
      onNotify?.(
        form.role === 'standby'
          ? 'Сервер переведён в режим Резервного (Standby) и отправляет адрес Основному серверу'
          : 'Настройки Основного сервера кластера сохранены'
      );
    } catch (err: any) {
      onNotify?.(err?.message || 'Ошибка сохранения настроек кластера', true);
    } finally {
      setSaving(false);
    }
  };

  const handleAddManualPeer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualUrl.trim()) return;
    setAddingManual(true);
    try {
      const res = await fetch(buildClientServerApiUrl('/api/server/cluster/register'), {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          manual: true,
          adminId,
          adminLogin,
          name: manualName.trim() || manualUrl.trim(),
          url: manualUrl.trim(),
          priority: Number(manualPriority) || 1,
          role: 'standby',
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        onNotify?.(data?.error || 'Не удалось добавить резервный сервер', true);
        return;
      }
      if (data?.cluster?.failoverServers) {
        setPeers(data.cluster.failoverServers);
      }
      setManualName('');
      setManualUrl('');
      setManualPriority((peers.length || 0) + 2);
      setShowManualForm(false);
      onNotify?.('Резервный API-сервер добавлен в кластер');
    } catch (err: any) {
      onNotify?.(err?.message || 'Ошибка добавления резервного сервера', true);
    } finally {
      setAddingManual(false);
    }
  };

  const handleProbePeer = async (peerId: string) => {
    setProbingPeerId(peerId);
    try {
      const res = await fetch(
        buildClientServerApiUrl(`/api/server/cluster/peers/${encodeURIComponent(peerId)}/probe`),
        {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ adminId, adminLogin }),
        }
      );
      const data = await res.json();
      if (data?.cluster?.failoverServers) {
        setPeers(data.cluster.failoverServers);
      }
      onNotify?.(
        data?.online
          ? `Резервный сервер онлайн (${data.latencyMs || 0} мс)`
          : `Резервный сервер недоступен: ${data?.error || 'нет ответа'}`,
        !data?.online
      );
    } catch {
      onNotify?.('Ошибка проверки резервного сервера', true);
    } finally {
      setProbingPeerId(null);
    }
  };

  const handleDeletePeer = async (peerId: string) => {
    try {
      const res = await fetch(
        buildClientServerApiUrl(`/api/server/cluster/peers/${encodeURIComponent(peerId)}`),
        {
          method: 'DELETE',
          headers: authHeaders(),
          body: JSON.stringify({ adminId, adminLogin }),
        }
      );
      const data = await res.json();
      if (data?.cluster?.failoverServers) {
        setPeers(data.cluster.failoverServers);
      }
      onNotify?.('Резервный сервер удалён из реестра');
    } catch {
      onNotify?.('Ошибка удаления резервного сервера', true);
    }
  };

  const primaryAddrForEnv =
    form.role === 'primary'
      ? form.effectivePublicUrl || (typeof window !== 'undefined' ? window.location.origin : 'http://PRIMARY_IP:3000')
      : form.primaryUrl || 'http://PRIMARY_IP:3000';

  const standbyEnvSnippet = [
    `ARMA_CLUSTER_ROLE=standby`,
    `ARMA_PRIMARY_SERVER_URL=${primaryAddrForEnv}`,
    `ARMA_PUBLIC_URL=http://BACKUP_SERVER_IP:3000`,
    `ARMA_SERVER_NAME=Reserve-Node-1`,
    `ARMA_CLUSTER_PRIORITY=1`,
  ].join('\n');

  const handleCopyEnv = () => {
    navigator.clipboard.writeText(standbyEnvSnippet);
    setCopiedEnv(true);
    setTimeout(() => setCopiedEnv(false), 2000);
  };

  return (
    <div className="bg-slate-900/80 border border-indigo-500/35 rounded-2xl overflow-hidden shadow-lg space-y-4 p-4 sm:p-5">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Globe className="w-4 h-4 text-indigo-400 shrink-0" />
            <h3 className="text-sm sm:text-base font-extrabold text-white">
              Кластер серверов Arma Commander (Основной + Резервные API)
            </h3>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border ${
                form.role === 'primary'
                  ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                  : activeStandbyPromoted
                  ? 'bg-amber-500/20 border-amber-500/40 text-amber-300'
                  : 'bg-indigo-500/15 border-indigo-500/40 text-indigo-300'
              }`}
            >
              {form.role === 'primary'
                ? 'PRIMARY (ОСНОВНОЙ)'
                : activeStandbyPromoted
                ? 'STANDBY → ПОДХВАТИЛ НАГРУЗКУ'
                : 'STANDBY (РЕЗЕРВ)'}
            </span>
            {peers.length > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 text-[10px] font-mono">
                Резервов: {peers.filter((p) => p.status === 'online').length} / {peers.length} онлайн
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-400 mt-0.5 leading-snug">
            Резервные серверы передают свои адреса Основному серверу по API каждые 10 сек. Клиенты автоматически получают список резервов и при падении Основного переключаются на живой резервный сервер.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {hasUnsavedChanges && (
            <span className="px-2 py-0.5 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-300 text-[10px] font-semibold">
              Есть несохранённые изменения
            </span>
          )}
          <button
            type="button"
            onClick={() => void loadClusterConfig(false)}
            disabled={loading}
            className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold flex items-center space-x-1.5 cursor-pointer border border-slate-700"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-indigo-400' : ''}`} />
            <span>Обновить</span>
          </button>
          <button
            type="button"
            onClick={() => setShowManualForm((v) => !v)}
            className="px-3 py-1.5 rounded-xl bg-indigo-500 hover:bg-indigo-400 text-white text-xs font-bold flex items-center space-x-1.5 cursor-pointer shadow-md shadow-indigo-500/20"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Добавить резерв вручную</span>
          </button>
        </div>
      </div>

      {/* Role & Registration Config Form */}
      <form onSubmit={handleSaveConfig} className="grid grid-cols-1 md:grid-cols-12 gap-3 bg-slate-950/60 border border-slate-800/80 rounded-xl p-3.5">
        <div className="md:col-span-3 space-y-1">
          <label className="block text-[11px] font-semibold text-slate-400">Роль этого сервера</label>
          <select
            value={form.role}
            onChange={(e) => {
              markFormDirty();
              setForm((prev) => ({
                ...prev,
                role: e.target.value === 'standby' ? 'standby' : 'primary',
              }));
            }}
            className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-semibold focus:outline-none focus:border-indigo-500"
          >
            <option value="primary">Основной (Primary Hub)</option>
            <option value="standby">Резервный (Standby Failover)</option>
          </select>
        </div>

        <div className="md:col-span-3 space-y-1">
          <label className="block text-[11px] font-semibold text-slate-400">Название узла</label>
          <input
            type="text"
            value={form.name}
            onChange={(e) => {
              markFormDirty();
              setForm((prev) => ({ ...prev, name: e.target.value }));
            }}
            placeholder="Main-Server-MSK"
            className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono focus:outline-none focus:border-indigo-500"
          />
        </div>

        <div className="md:col-span-4 space-y-1">
          <label className="block text-[11px] font-semibold text-slate-400">
            Публичный API-адрес этого сервера
          </label>
          <input
            type="text"
            value={form.publicUrl}
            onChange={(e) => {
              markFormDirty();
              setForm((prev) => ({ ...prev, publicUrl: e.target.value }));
            }}
            placeholder={form.effectivePublicUrl || 'http://203.0.113.10:3000'}
            className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono focus:outline-none focus:border-indigo-500"
          />
        </div>

        <div className="md:col-span-2 space-y-1">
          <label className="block text-[11px] font-semibold text-slate-400">Приоритет</label>
          <input
            type="number"
            min={1}
            max={99}
            value={form.priority}
            onChange={(e) => {
              markFormDirty();
              setForm((prev) => ({ ...prev, priority: Number(e.target.value) || 1 }));
            }}
            className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono focus:outline-none focus:border-indigo-500"
          />
        </div>

        {form.role === 'standby' && (
          <div className="md:col-span-6 space-y-1">
            <label className="block text-[11px] font-semibold text-amber-300">
              URL Основного сервера (опционально — автоопределение через MySQL)
            </label>
            <input
              type="text"
              value={form.primaryUrl}
              onChange={(e) => {
                markFormDirty();
                setForm((prev) => ({ ...prev, primaryUrl: e.target.value }));
              }}
              placeholder="Авто (через MySQL) или http://PRIMARY_IP:3000"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-amber-500/40 text-xs text-white font-mono focus:outline-none focus:border-amber-400"
            />
          </div>
        )}

        <div className={`${form.role === 'standby' ? 'md:col-span-4' : 'md:col-span-9'} space-y-1`}>
          <label className="block text-[11px] font-semibold text-slate-400">
            Секретный ключ кластера (опционально) {form.hasClusterSecret ? '• установлен' : ''}
          </label>
          <input
            type="password"
            value={form.clusterSecretInput}
            onChange={(e) => {
              markFormDirty();
              setForm((prev) => ({ ...prev, clusterSecretInput: e.target.value }));
            }}
            placeholder={form.hasClusterSecret ? '•••••••• (оставьте пустым чтобы не менять)' : 'Общий ключ между Primary и Standby'}
            className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono focus:outline-none focus:border-indigo-500"
          />
        </div>

        <div className={`${form.role === 'standby' ? 'md:col-span-2' : 'md:col-span-3'} flex items-end`}>
          <button
            type="submit"
            disabled={saving}
            className="w-full px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-black text-xs font-extrabold flex items-center justify-center space-x-1.5 cursor-pointer disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
            <span>Сохранить роль</span>
          </button>
        </div>

        {form.role === 'standby' && (
          <div className="md:col-span-12 text-[11px] font-mono flex flex-wrap items-center gap-2 pt-1 text-slate-300">
            <span className={primaryReachable ? 'text-emerald-400' : 'text-rose-400'}>
              {primaryReachable
                ? '● Связь с Основным сервером активна (адрес зарегистрирован)'
                : `● Основной сервер недоступен (${lastSyncError || 'нет ответа'}) — резервный сервер переведён в активный режим!`}
            </span>
          </div>
        )}
      </form>

      {/* Manual add peer form */}
      {showManualForm && (
        <form onSubmit={handleAddManualPeer} className="grid grid-cols-1 md:grid-cols-12 gap-2.5 bg-slate-950 border border-indigo-500/30 rounded-xl p-3">
          <div className="md:col-span-3">
            <input
              type="text"
              value={manualName}
              onChange={(e) => setManualName(e.target.value)}
              placeholder="Название (Reserve-2)"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
            />
          </div>
          <div className="md:col-span-5">
            <input
              type="text"
              required
              value={manualUrl}
              onChange={(e) => setManualUrl(e.target.value)}
              placeholder="http://резервный-ip:3000"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono"
            />
          </div>
          <div className="md:col-span-2">
            <input
              type="number"
              min={1}
              value={manualPriority}
              onChange={(e) => setManualPriority(Number(e.target.value) || 1)}
              className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white font-mono"
              title="Приоритет"
            />
          </div>
          <div className="md:col-span-2">
            <button
              type="submit"
              disabled={addingManual}
              className="w-full px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold cursor-pointer"
            >
              {addingManual ? '...' : 'Добавить'}
            </button>
          </div>
        </form>
      )}

      {/* Registered Standby Servers Table */}
      {peers.length === 0 ? (
        <div className="py-3 px-4 rounded-xl bg-slate-950/40 border border-dashed border-slate-800 text-xs text-slate-400 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center space-x-2">
            <Server className="w-4 h-4 text-slate-500 shrink-0" />
            <span>
              Резервные серверы ещё не подключились. Запустите второй Arma Commander Server с ролью <code className="text-indigo-300">standby</code> или добавьте URL вручную.
            </span>
          </div>
          <button
            type="button"
            onClick={handleCopyEnv}
            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-mono flex items-center space-x-1 cursor-pointer"
          >
            {copiedEnv ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
            <span>{copiedEnv ? 'ENV скопирован' : 'Копировать .env для Standby'}</span>
          </button>
        </div>
      ) : (
        <div className="overflow-x-auto border border-slate-800 rounded-xl">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-950/80 text-slate-400 uppercase tracking-wider text-[10px] font-mono border-b border-slate-800">
              <tr>
                <th className="px-3 py-2">Приор.</th>
                <th className="px-3 py-2">Сервер</th>
                <th className="px-3 py-2">API Адрес</th>
                <th className="px-3 py-2">Регистрация</th>
                <th className="px-3 py-2">Статус</th>
                <th className="px-3 py-2 text-right">Действия</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {peers.map((peer) => (
                <tr key={peer.id} className="hover:bg-slate-800/40">
                  <td className="px-3 py-2 font-mono font-bold text-indigo-300">#{peer.priority}</td>
                  <td className="px-3 py-2 font-semibold text-white">{peer.name}</td>
                  <td className="px-3 py-2 font-mono text-amber-300">{peer.url}</td>
                  <td className="px-3 py-2">
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-300 border border-slate-700">
                      {peer.source === 'manual' ? 'Вручную' : 'Авто-API'}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <span
                      className={`inline-flex items-center space-x-1 px-2 py-0.5 rounded text-[10px] font-bold ${
                        peer.status === 'online'
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                          : 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                      }`}
                    >
                      {peer.status === 'online' ? (
                        <Wifi className="w-3 h-3" />
                      ) : (
                        <WifiOff className="w-3 h-3" />
                      )}
                      <span>
                        {peer.status === 'online'
                          ? `ОНЛАЙН${peer.latencyMs ? ` (${peer.latencyMs}мс)` : ''}`
                          : 'ОФЛАЙН'}
                      </span>
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right">
                    <div className="flex items-center justify-end space-x-1.5">
                      <button
                        type="button"
                        disabled={probingPeerId === peer.id}
                        onClick={() => void handleProbePeer(peer.id)}
                        className="px-2 py-0.5 rounded bg-cyan-500/15 hover:bg-cyan-500/30 text-cyan-300 border border-cyan-500/30 text-[11px] font-semibold cursor-pointer"
                      >
                        <Activity className={`w-3 h-3 inline mr-1 ${probingPeerId === peer.id ? 'animate-spin' : ''}`} />
                        Тест
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeletePeer(peer.id)}
                        className="p-1 rounded bg-rose-500/15 hover:bg-rose-500/30 text-rose-300 border border-rose-500/30 cursor-pointer"
                        title="Удалить из кластера"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
