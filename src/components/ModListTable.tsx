import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowUpCircle,
  CheckCircle2,
  DownloadCloud,
  Loader2,
  Package,
  RefreshCw,
} from 'lucide-react';
import { formatMoscowDateTime } from '../utils/moscowTime';
import { getActiveAdminAuthHeaders } from '../services/clientServerConfig';

export interface ServerModItem {
  id: string;
  name: string;
  modType?: 'workshop' | 'local' | string;
  workshopId?: string;
  lastSteamUpdate?: number;
  is_update_available?: boolean;
}

export interface ModListTableProps {
  serverId: string;
  nodeId?: string;
  installPath?: string;
  modsPath?: string;
  gameType?: string;
  apiBaseUrl?: string;
  /** Управляемый список модов из родительского React-стейта */
  mods?: ServerModItem[];
  /** Колбэк изменения списка модов в родительском стейте */
  onModsChange?: React.Dispatch<React.SetStateAction<ServerModItem[]>>;
  /** Колбэк после успешного обновления модов */
  onModsUpdated?: (updatedModIds: string[]) => void;
  /** Право администратора на запуск обновления модов через SteamCMD */
  canManageMods?: boolean;
}

function formatUnixTimestamp(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '—';
  try {
    return formatMoscowDateTime(ts * 1000, { withSeconds: false, withMskSuffix: true });
  } catch {
    return '—';
  }
}

/**
 * Таблица списка модов для Тонкого Клиента.
 * Отображает желтый бейдж "Update" с иконкой обновления при is_update_available === true
 * и обнуляет флаг в локальном стейте React после успешного нажатия "Обновить моды".
 */
export const ModListTable: React.FC<ModListTableProps> = ({
  serverId,
  nodeId,
  installPath,
  modsPath,
  gameType,
  apiBaseUrl = '',
  mods: controlledMods,
  onModsChange,
  onModsUpdated,
  canManageMods = true,
}) => {
  const [internalMods, setInternalMods] = useState<ServerModItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isUpdatingMods, setIsUpdatingMods] = useState(false);
  const [feedback, setFeedback] = useState<{
    success: boolean;
    message: string;
  } | null>(null);

  const isControlled = Array.isArray(controlledMods) && typeof onModsChange === 'function';
  const modsList = isControlled ? controlledMods : internalMods;

  const updateModsState = useCallback(
    (updater: React.SetStateAction<ServerModItem[]>) => {
      if (isControlled && onModsChange) {
        onModsChange(updater);
      } else {
        setInternalMods(updater);
      }
    },
    [isControlled, onModsChange]
  );

  const fetchMods = useCallback(async () => {
    setIsLoading(true);
    try {
      const response = await fetch(`${apiBaseUrl}/api/mods`, {
        headers: getActiveAdminAuthHeaders(),
      });
      if (!response.ok) return;
      const result = await response.json();
      if (result?.success && Array.isArray(result.data)) {
        updateModsState(result.data as ServerModItem[]);
      }
    } catch {
      // Игнорируем временные сетевые ошибки при загрузке списка
    } finally {
      setIsLoading(false);
    }
  }, [apiBaseUrl, updateModsState]);

  useEffect(() => {
    if (!isControlled || controlledMods.length === 0) {
      void fetchMods();
    }
  }, [fetchMods, isControlled, controlledMods?.length]);

  const handleUpdateAllMods = async () => {
    const cleanServerId = serverId.trim();
    if (!cleanServerId) {
      setFeedback({
        success: false,
        message: 'Не выбран сервер (serverId пуст).',
      });
      return;
    }

    setIsUpdatingMods(true);
    setFeedback(null);

    const modIds = modsList.map((m) => m.id);
    const modFolderNames = modsList.map((m) =>
      m.name.startsWith('@') ? m.name : `@${m.name}`
    );
    const workshopIds = modsList
      .map((m) => m.workshopId)
      .filter((id): id is string => Boolean(id && id.trim()));

    try {
      const endpoint = `${apiBaseUrl}/api/servers/${encodeURIComponent(
        cleanServerId
      )}/mods/update`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getActiveAdminAuthHeaders(),
        },
        body: JSON.stringify({
          nodeId,
          installPath,
          modsPath,
          gameType,
          modIds,
          mods: modFolderNames,
          workshopIds,
        }),
      });

      const result = await response.json();
      const isOk = Boolean(response.ok && result?.success);

      if (!isOk) {
        setFeedback({
          success: false,
          message: result?.message || 'Не удалось выполнить обновление модов.',
        });
        return;
      }

      // Обнуляем флаги is_update_available в локальном стейте React
      updateModsState((prev) =>
        prev.map((mod) => ({
          ...mod,
          is_update_available: false,
        }))
      );

      onModsUpdated?.(modIds);

      setFeedback({
        success: true,
        message:
          result?.message ||
          'Моды успешно обновлены, статусы обновлений сброшены.',
      });
    } catch (err: any) {
      setFeedback({
        success: false,
        message:
          err instanceof Error
            ? err.message
            : 'Ошибка сетевого запроса при обновлении модов.',
      });
    } finally {
      setIsUpdatingMods(false);
    }
  };

  const pendingUpdatesCount = modsList.filter(
    (m) => m.is_update_available === true
  ).length;

  return (
    <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-4 text-slate-100 shadow-lg space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
        <div className="flex items-center space-x-2">
          <Package className="w-4 h-4 text-amber-400 shrink-0" />
          <h3 className="text-sm font-bold tracking-wide text-white">
            Список модов сервера
          </h3>
          {pendingUpdatesCount > 0 && (
            <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-md bg-amber-500/20 border border-amber-500/50 text-amber-300 text-[11px] font-bold">
              <ArrowUpCircle className="w-3.5 h-3.5 text-amber-400" />
              <span>Доступно обновлений: {pendingUpdatesCount}</span>
            </span>
          )}
        </div>

        <div className="flex items-center space-x-2">
          <button
            type="button"
            onClick={() => void fetchMods()}
            disabled={isLoading || isUpdatingMods}
            className="inline-flex items-center space-x-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 border border-slate-700 text-slate-300 text-xs font-medium transition-colors cursor-pointer"
            title="Обновить список модов из БД"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin text-amber-400' : ''}`}
            />
            <span>Обновить список</span>
          </button>

          {canManageMods && (
            <button
              type="button"
              onClick={() => void handleUpdateAllMods()}
              disabled={isUpdatingMods || !serverId.trim()}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 disabled:opacity-50 border border-cyan-500/40 text-cyan-200 text-xs font-semibold transition-colors cursor-pointer"
            >
              {isUpdatingMods ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-300 shrink-0" />
              ) : (
                <DownloadCloud className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              )}
              <span>Обновить моды</span>
            </button>
          )}
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950/70">
        <table className="w-full text-left text-xs border-collapse">
          <thead className="bg-slate-950 text-slate-400 uppercase tracking-wider text-[10px] border-b border-slate-800">
            <tr>
              <th className="px-3 py-2 font-semibold">Мод</th>
              <th className="px-3 py-2 font-semibold">Тип</th>
              <th className="px-3 py-2 font-semibold">Workshop ID</th>
              <th className="px-3 py-2 font-semibold">Обновление Steam</th>
              <th className="px-3 py-2 font-semibold text-right">Статус</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {modsList.length === 0 ? (
              <tr>
                <td
                  colSpan={5}
                  className="px-3 py-5 text-center text-slate-500 text-xs"
                >
                  {isLoading
                    ? 'Загрузка списка модов...'
                    : 'Моды в таблице пока отсутствуют.'}
                </td>
              </tr>
            ) : (
              modsList.map((mod) => {
                const needsUpdate = mod.is_update_available === true;
                return (
                  <tr
                    key={mod.id}
                    className={`transition-colors ${
                      needsUpdate
                        ? 'bg-amber-500/5 hover:bg-amber-500/10'
                        : 'hover:bg-slate-900/60'
                    }`}
                  >
                    <td className="px-3 py-2 font-medium text-white">
                      <div className="flex items-center space-x-2">
                        <span>{mod.name}</span>
                        {needsUpdate && (
                          <span
                            className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-md bg-amber-500/20 border border-amber-500/50 text-amber-300 text-[10px] font-bold"
                            title="Доступно обновление в Steam Workshop"
                          >
                            <ArrowUpCircle className="w-3 h-3 text-amber-400 shrink-0" />
                            <span>Update</span>
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2 text-slate-300 font-mono text-[11px]">
                      {mod.modType || 'workshop'}
                    </td>
                    <td className="px-3 py-2 text-slate-400 font-mono text-[11px]">
                      {mod.workshopId || '—'}
                    </td>
                    <td className="px-3 py-2 text-slate-400 font-mono text-[11px]">
                      {formatUnixTimestamp(mod.lastSteamUpdate)}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {needsUpdate ? (
                        <span className="inline-flex items-center space-x-1 px-2 py-0.5 rounded-md bg-amber-500/20 border border-amber-500/50 text-amber-300 text-[11px] font-bold">
                          <RefreshCw className="w-3 h-3 text-amber-400" />
                          <span>Update</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center space-x-1 text-emerald-400 text-[11px]">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Актуален</span>
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {feedback && (
        <div
          className={`px-3 py-2 rounded-lg text-xs border ${
            feedback.success
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
          }`}
        >
          {feedback.message}
        </div>
      )}
    </div>
  );
};

export default ModListTable;
