import React, { useEffect, useState } from 'react';
import { Power, Minimize2 } from 'lucide-react';
import type { LaunchSettings } from '../types/arma';

interface LaunchSettingsFormProps {
  onSettingsChanged?: (settings: LaunchSettings) => void;
}

export const LaunchSettingsForm: React.FC<LaunchSettingsFormProps> = ({
  onSettingsChanged,
}) => {
  const [settings, setSettings] = useState<LaunchSettings>({
    openAtLogin: false,
    startMinimized: false,
  });
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  const electronApi =
    typeof window !== 'undefined' ? (window as any)?.electronAPI : undefined;
  const hasLaunchSettingsIpc = Boolean(
    electronApi?.getLaunchSettings && electronApi?.setLaunchSettings
  );
  const hasLegacyAutoStartIpc = Boolean(
    electronApi?.getAutoStart && electronApi?.setAutoStart
  );
  const hasDesktopIpc = hasLaunchSettingsIpc || hasLegacyAutoStartIpc;

  useEffect(() => {
    let isMounted = true;
    const loadSettings = async () => {
      if (!hasDesktopIpc) {
        if (isMounted) setIsLoading(false);
        return;
      }
      try {
        if (hasLaunchSettingsIpc) {
          const res = await electronApi.getLaunchSettings();
          if (isMounted && res && typeof res === 'object') {
            const openAtLogin = Boolean(res.openAtLogin);
            const startMinimized = openAtLogin ? Boolean(res.startMinimized) : false;
            setSettings({ openAtLogin, startMinimized });
          }
        } else if (hasLegacyAutoStartIpc) {
          const res = await electronApi.getAutoStart();
          if (isMounted && res && typeof res === 'object') {
            setSettings({
              openAtLogin: Boolean(res.autoStart ?? res.openAtLogin),
              startMinimized: false,
            });
          }
        }
      } catch (err: any) {
        if (isMounted) {
          setErrorMsg(
            err?.message || 'Не удалось загрузить параметры автозапуска'
          );
        }
      } finally {
        if (isMounted) setIsLoading(false);
      }
    };
    loadSettings();
    return () => {
      isMounted = false;
    };
  }, []);

  const applySettings = async (next: LaunchSettings) => {
    const prevSettings = settings;
    const normalized: LaunchSettings = {
      openAtLogin: Boolean(next.openAtLogin),
      startMinimized: next.openAtLogin ? Boolean(next.startMinimized) : false,
    };
    setSettings(normalized);
    setErrorMsg('');

    if (!hasDesktopIpc) {
      setSettings(prevSettings);
      setErrorMsg('Доступно только в настольном приложении Windows (.exe)');
      return;
    }

    setIsSaving(true);
    try {
      const res = hasLaunchSettingsIpc
        ? await electronApi.setLaunchSettings(normalized)
        : await electronApi.setAutoStart(normalized.openAtLogin);

      if (res && res.success === false) {
        const reverted: LaunchSettings = {
          openAtLogin:
            typeof res.openAtLogin === 'boolean'
              ? Boolean(res.openAtLogin)
              : prevSettings.openAtLogin,
          startMinimized:
            typeof res.startMinimized === 'boolean'
              ? Boolean(res.startMinimized)
              : prevSettings.startMinimized,
        };
        setSettings(reverted);
        setErrorMsg(String(res.error || 'Не удалось сохранить автозапуск в Windows'));
      } else if (res && (typeof res.openAtLogin === 'boolean' || typeof res.autoStart === 'boolean')) {
        const openAtLogin = Boolean(res.openAtLogin ?? res.autoStart);
        const synced: LaunchSettings = {
          openAtLogin,
          startMinimized: openAtLogin ? Boolean(res.startMinimized ?? normalized.startMinimized) : false,
        };
        setSettings(synced);
        onSettingsChanged?.(synced);
      } else {
        onSettingsChanged?.(normalized);
      }
    } catch (err: any) {
      setSettings(prevSettings);
      setErrorMsg(
        err?.message || 'Ошибка сохранения параметров автозапуска в системе'
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleOpenAtLoginChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const checked = e.target.checked;
    void applySettings({
      openAtLogin: checked,
      startMinimized: checked ? settings.startMinimized : false,
    });
  };

  const handleStartMinimizedChange = (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    if (!settings.openAtLogin) return;
    void applySettings({
      openAtLogin: settings.openAtLogin,
      startMinimized: e.target.checked,
    });
  };

  return (
    <div className="bg-slate-800 rounded border border-slate-700 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center space-x-2 text-xs font-bold text-white">
          <Power className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>Параметры автозапуска Windows</span>
        </div>
        {!hasDesktopIpc && !isLoading && (
          <span className="text-[10px] font-mono text-amber-300">
            Только в Desktop (.exe)
          </span>
        )}
      </div>

      <div className="space-y-2.5">
        <label className="flex items-start space-x-3 p-2.5 rounded bg-slate-900/70 border border-slate-700/70 hover:border-slate-600 transition-colors cursor-pointer select-none">
          <input
            type="checkbox"
            checked={settings.openAtLogin}
            onChange={handleOpenAtLoginChange}
            disabled={isLoading || isSaving}
            className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-emerald-500 focus:ring-emerald-500 focus:ring-offset-0 cursor-pointer disabled:opacity-50"
          />
          <div className="flex-1 min-w-0">
            <div className="text-xs font-semibold text-slate-100">
              Запускать при старте Windows
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              Автоматически запускает Arma Commander после входа пользователя в систему.
            </div>
          </div>
        </label>

        <label
          className={`flex items-start space-x-3 p-2.5 rounded border transition-colors select-none ${
            settings.openAtLogin
              ? 'bg-slate-900/70 border-slate-700/70 hover:border-slate-600 cursor-pointer'
              : 'bg-slate-900/35 border-slate-800 opacity-55 cursor-not-allowed'
          }`}
        >
          <input
            type="checkbox"
            checked={settings.startMinimized}
            onChange={handleStartMinimizedChange}
            disabled={!settings.openAtLogin || isLoading || isSaving}
            className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500 focus:ring-offset-0 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
          />
          <div className="flex-1 min-w-0">
            <div className="text-xs font-semibold text-slate-100 flex items-center space-x-1.5">
              <Minimize2 className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span>Запускать свернутым в трей</span>
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              Передает параметр <code className="text-amber-300">--hidden</code> при автозапуске, чтобы окно сразу скрывалось в системный трей.
            </div>
          </div>
        </label>
      </div>

      {errorMsg && (
        <div className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded px-2.5 py-1.5">
          {errorMsg}
        </div>
      )}
    </div>
  );
};
