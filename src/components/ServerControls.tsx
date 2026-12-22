import React, { useState } from 'react';
import {
  Play,
  Square,
  RotateCw,
  DownloadCloud,
  Loader2,
  Server,
} from 'lucide-react';
import { getActiveAdminAuthHeaders } from '../services/clientServerConfig';

export type ServerControlActionType = 'start' | 'stop' | 'restart' | 'update_mods';

export interface ServerControlsProps {
  serverId: string;
  serverName?: string;
  nodeId?: string;
  installPath?: string;
  modsPath?: string;
  gameType?: string;
  mods?: string[];
  apiBaseUrl?: string;
  isMasterAdmin?: boolean;
  onModsUpdated?: (resultData?: any) => void;
  onActionComplete?: (
    action: ServerControlActionType,
    result: { success: boolean; message: string; data?: any }
  ) => void;
}

/**
 * Панель управления процессом игрового сервера для Тонкого Клиента.
 * Содержит кнопки "Старт", "Стоп" (только Главный админ), "Рестарт", "Обновить моды" с индикацией загрузки (Spinner).
 */
export const ServerControls: React.FC<ServerControlsProps> = ({
  serverId,
  serverName,
  nodeId,
  installPath,
  modsPath,
  gameType,
  mods = [],
  apiBaseUrl = '',
  isMasterAdmin = false,
  onModsUpdated,
  onActionComplete,
}) => {
  const [activeAction, setActiveAction] = useState<ServerControlActionType | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    success: boolean;
    message: string;
  } | null>(null);

  const executeControlRequest = async (
    action: ServerControlActionType,
    endpointPath: string
  ) => {
    const cleanServerId = serverId.trim();
    if (!cleanServerId) {
      setStatusBanner({
        success: false,
        message: 'Не выбран сервер (serverId пуст).',
      });
      return;
    }

    setActiveAction(action);
    setStatusBanner(null);

    try {
      const response = await fetch(`${apiBaseUrl}${endpointPath}`, {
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
          mods,
        }),
      });

      const result = await response.json();
      const isOk = Boolean(response.ok && result?.success);
      const message =
        result?.message ||
        (isOk ? 'Команда успешно выполнена узлом.' : 'Ошибка выполнения команды на узле.');

      setStatusBanner({
        success: isOk,
        message,
      });

      if (isOk && action === 'update_mods') {
        onModsUpdated?.(result?.data);
      }

      onActionComplete?.(action, {
        success: isOk,
        message,
        data: result?.data,
      });
    } catch (err: any) {
      const errorMsg =
        err instanceof Error ? err.message : 'Ошибка сетевого запроса к Управляющему Серверу.';
      setStatusBanner({
        success: false,
        message: errorMsg,
      });
      onActionComplete?.(action, {
        success: false,
        message: errorMsg,
      });
    } finally {
      setActiveAction(null);
    }
  };

  const encodedId = encodeURIComponent(serverId.trim());
  const isBusy = activeAction !== null;

  return (
    <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-4 text-slate-100 shadow-lg space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
        <div className="flex items-center space-x-2">
          <Server className="w-4 h-4 text-emerald-400 shrink-0" />
          <h3 className="text-sm font-bold tracking-wide text-white">
            Управление сервером{' '}
            {serverName ? (
              <span className="text-amber-300 font-mono">({serverName})</span>
            ) : null}
          </h3>
        </div>

        {nodeId && (
          <span className="px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700 text-[11px] font-mono text-slate-300">
            Node: {nodeId}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        {/* 1. Старт */}
        <button
          type="button"
          disabled={isBusy}
          onClick={() =>
            executeControlRequest('start', `/api/servers/${encodedId}/start`)
          }
          className="inline-flex items-center space-x-2 px-3.5 py-2 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 disabled:opacity-50 border border-emerald-500/40 text-emerald-200 text-xs font-semibold transition-colors cursor-pointer"
        >
          {activeAction === 'start' ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-300 shrink-0" />
          ) : (
            <Play className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          )}
          <span>Старт</span>
        </button>

        {/* 2. Стоп (только для Главного администратора) */}
        {isMasterAdmin && (
          <button
            type="button"
            disabled={isBusy}
            onClick={() =>
              executeControlRequest('stop', `/api/servers/${encodedId}/stop`)
            }
            className="inline-flex items-center space-x-2 px-3.5 py-2 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 disabled:opacity-50 border border-rose-500/40 text-rose-200 text-xs font-semibold transition-colors cursor-pointer"
          >
            {activeAction === 'stop' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-300 shrink-0" />
            ) : (
              <Square className="w-3.5 h-3.5 text-rose-400 shrink-0" />
            )}
            <span>Стоп</span>
          </button>
        )}

        {/* 3. Рестарт */}
        <button
          type="button"
          disabled={isBusy}
          onClick={() =>
            executeControlRequest('restart', `/api/servers/${encodedId}/restart`)
          }
          className="inline-flex items-center space-x-2 px-3.5 py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 disabled:opacity-50 border border-amber-500/40 text-amber-200 text-xs font-semibold transition-colors cursor-pointer"
        >
          {activeAction === 'restart' ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300 shrink-0" />
          ) : (
            <RotateCw className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          )}
          <span>Рестарт</span>
        </button>

        {/* 4. Обновить моды */}
        <button
          type="button"
          disabled={isBusy}
          onClick={() =>
            executeControlRequest('update_mods', `/api/servers/${encodedId}/mods/update`)
          }
          className="inline-flex items-center space-x-2 px-3.5 py-2 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 disabled:opacity-50 border border-cyan-500/40 text-cyan-200 text-xs font-semibold transition-colors cursor-pointer"
        >
          {activeAction === 'update_mods' ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-300 shrink-0" />
          ) : (
            <DownloadCloud className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
          )}
          <span>Обновить моды</span>
        </button>
      </div>

      {statusBanner && (
        <div
          className={`px-3 py-2 rounded-lg text-xs border ${
            statusBanner.success
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
          }`}
        >
          {statusBanner.message}
        </div>
      )}
    </div>
  );
};

export default ServerControls;
