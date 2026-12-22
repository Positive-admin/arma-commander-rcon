import React, { useEffect, useRef, useState } from 'react';
import { FolderCheck, Loader2 } from 'lucide-react';
import type { GameProfileKey } from '../types/node-protocol';
import { getActiveAdminAuthHeaders } from '../services/clientServerConfig';

export interface ServerPathValidationDetails {
  installExists?: boolean;
  serverExeExists?: boolean;
  modsExists?: boolean;
  expectedExe?: string;
}

export interface ServerPathSettingsProps {
  serverId: string;
  nodeId?: string;
  gameType?: GameProfileKey;
  initialInstallPath?: string;
  initialModsPath?: string;
  apiBaseUrl?: string;
  onPathsChange?: (paths: { installPath: string; modsPath: string }) => void;
  onValidated?: (result: {
    valid: boolean;
    installPath: string;
    modsPath: string;
    details?: ServerPathValidationDetails;
  }) => void;
}

/**
 * Компонент настройки и проверки локальных путей сервера (installPath и modsPath) на Удаленном Агенте.
 * Отправляет POST /api/servers/:id/validate-paths и отображает результат (✅ или ❌).
 */
export const ServerPathSettings: React.FC<ServerPathSettingsProps> = ({
  serverId,
  nodeId,
  gameType = 'arma3',
  initialInstallPath = '',
  initialModsPath = '',
  apiBaseUrl = '',
  onPathsChange,
  onValidated,
}) => {
  const [installPath, setInstallPath] = useState(initialInstallPath);
  const [modsPath, setModsPath] = useState(initialModsPath);
  const [isChecking, setIsChecking] = useState(false);
  const prevServerIdRef = useRef(serverId);

  const [validationResult, setValidationResult] = useState<{
    valid: boolean;
    message: string;
    details?: ServerPathValidationDetails;
  } | null>(null);

  useEffect(() => {
    if (prevServerIdRef.current !== serverId) {
      prevServerIdRef.current = serverId;
      setValidationResult(null);
    }
    setInstallPath(initialInstallPath);
    setModsPath(initialModsPath);
  }, [serverId, initialInstallPath, initialModsPath]);

  const handleValidatePaths = async () => {
    const cleanServerId = serverId.trim();
    if (!cleanServerId) {
      setValidationResult({
        valid: false,
        message: 'Не указан ID сервера для проверки путей.',
      });
      return;
    }

    if (!installPath.trim()) {
      setValidationResult({
        valid: false,
        message: 'Введите путь к директории установки сервера (installPath).',
      });
      return;
    }

    setIsChecking(true);
    setValidationResult(null);

    try {
      const endpoint = `${apiBaseUrl}/api/servers/${encodeURIComponent(cleanServerId)}/validate-paths`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getActiveAdminAuthHeaders(),
        },
        body: JSON.stringify({
          installPath: installPath.trim(),
          modsPath: modsPath.trim(),
          nodeId,
          gameType,
        }),
      });

      const result = await response.json();
      const isValid = Boolean(response.ok && result?.success);
      const details = (result?.data ?? undefined) as ServerPathValidationDetails | undefined;

      setValidationResult({
        valid: isValid,
        message:
          result?.message ||
          (isValid
            ? 'Пути сервера успешно подтверждены агентом.'
            : 'Указанные пути не найдены на удаленном узле.'),
        details,
      });

      onValidated?.({
        valid: isValid,
        installPath: installPath.trim(),
        modsPath: modsPath.trim(),
        details,
      });
    } catch (err: any) {
      setValidationResult({
        valid: false,
        message:
          err instanceof Error
            ? err.message
            : 'Ошибка обращения к API при проверке путей.',
      });
    } finally {
      setIsChecking(false);
    }
  };

  return (
    <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-4 text-slate-100 shadow-lg space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
        <div className="flex items-center space-x-2">
          <FolderCheck className="w-4 h-4 text-cyan-400 shrink-0" />
          <h3 className="text-sm font-bold tracking-wide text-white">
            Локальные пути сервера на узле
          </h3>
        </div>

        {validationResult !== null && (
          <span
            className={`inline-flex items-center space-x-1.5 px-2.5 py-0.5 rounded-lg text-xs font-semibold border ${
              validationResult.valid
                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
            }`}
          >
            <span>{validationResult.valid ? '✅ Пути проверены' : '❌ Ошибка путей'}</span>
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div>
          <label className="block text-[11px] font-medium text-slate-400 mb-1">
            Путь установки сервера (installPath)
          </label>
          <input
            type="text"
            value={installPath}
            onChange={(e) => {
              const nextInstall = e.target.value;
              setInstallPath(nextInstall);
              setValidationResult(null);
              onPathsChange?.({ installPath: nextInstall, modsPath });
            }}
            placeholder="C:\Servers\Arma3Server"
            className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-cyan-500/60 font-mono"
          />
        </div>

        <div>
          <label className="block text-[11px] font-medium text-slate-400 mb-1">
            Директория модов (modsPath)
          </label>
          <input
            type="text"
            value={modsPath}
            onChange={(e) => {
              const nextMods = e.target.value;
              setModsPath(nextMods);
              setValidationResult(null);
              onPathsChange?.({ installPath, modsPath: nextMods });
            }}
            placeholder="C:\Servers\Arma3Server\Mods"
            className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-cyan-500/60 font-mono"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="text-xs">
          {validationResult && (
            <div
              className={`flex flex-wrap items-center gap-2 ${
                validationResult.valid ? 'text-emerald-300' : 'text-rose-300'
              }`}
            >
              <span className="font-semibold">
                {validationResult.valid ? '✅' : '❌'} {validationResult.message}
              </span>
              {validationResult.details && (
                <span className="text-[11px] text-slate-400 font-mono">
                  [Папка: {validationResult.details.installExists ? '✅' : '❌'} | EXE (
                  {validationResult.details.expectedExe || 'server.exe'}):{' '}
                  {validationResult.details.serverExeExists ? '✅' : '❌'} | Моды:{' '}
                  {validationResult.details.modsExists ? '✅' : '❌'}]
                </span>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={handleValidatePaths}
          disabled={isChecking}
          className="inline-flex items-center space-x-2 px-4 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 disabled:opacity-50 border border-cyan-500/40 text-cyan-200 text-xs font-semibold transition-colors cursor-pointer"
        >
          {isChecking && <Loader2 className="w-3.5 h-3.5 animate-spin text-cyan-300" />}
          <span>{isChecking ? 'Проверка...' : 'Проверить пути'}</span>
        </button>
      </div>
    </div>
  );
};

export default ServerPathSettings;
