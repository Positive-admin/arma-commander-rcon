import React from 'react';
import {
  X,
  RefreshCw,
  FileText,
  CheckCircle2,
  DownloadCloud,
  AlertTriangle,
  ExternalLink,
  ArrowRight,
  Github,
  RotateCcw,
  Loader2,
  Sparkles,
  Server,
} from 'lucide-react';

export interface UpdateProgressInfo {
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
}

function formatBytes(bytes?: number): string {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return '0 Б';
  if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} МБ`;
  if (num >= 1024) return `${(num / 1024).toFixed(0)} КБ`;
  return `${Math.round(num)} Б`;
}

export const UpdateModal = ({
  updateInfo,
  currentVersion = '1.0.0',
  onClose,
  onDownload,
  onInstall,
  onOpenExternal,
  onRecheckFtp,
  isCheckingFtp = false,
  isDownloading = false,
  isDownloaded = false,
  downloadProgress = null,
  updateError = null,
  canAutoUpdate = false,
  autoUpdateUnavailableReason = '',
}: {
  updateInfo: any;
  currentVersion?: string;
  onClose: () => void;
  onDownload: () => void;
  onInstall?: () => void;
  onOpenExternal?: () => void;
  onRecheckFtp?: () => void;
  isCheckingFtp?: boolean;
  isDownloading?: boolean;
  isDownloaded?: boolean;
  downloadProgress?: UpdateProgressInfo | null;
  updateError?: string | null;
  canAutoUpdate?: boolean;
  autoUpdateUnavailableReason?: string;
}) => {
  if (!updateInfo) return null;

  const cleanCurrentVer = String(currentVersion || '1.0.0').replace(/^v/i, '');
  const cleanNewVer = String(updateInfo.version || cleanCurrentVer).replace(/^v/i, '');
  const isSelfHostedServer =
    updateInfo.updateSourceType === 'server' ||
    String(updateInfo.url || '').includes('/api/updates');
  const isGithub =
    !isSelfHostedServer &&
    (updateInfo.updateSourceType === 'github' ||
      Boolean(updateInfo.githubReleaseUrl) ||
      String(updateInfo.url || '').toLowerCase().includes('github.com'));

  const updateUrl = isSelfHostedServer
    ? String(updateInfo.url || '')
    : isGithub
      ? String(updateInfo.githubReleaseUrl || updateInfo.url || 'https://github.com/')
      : updateInfo.url && !String(updateInfo.url).startsWith('ftp://')
        ? String(updateInfo.url)
        : 'https://github.com/';

  const isUpToDate = Boolean(updateInfo.isLatest || cleanCurrentVer === cleanNewVer);
  const progressPct = Math.min(100, Math.max(0, Number(downloadProgress?.percent || 0)));
  const isConnResetErr = /ERR_CONNECTION_RESET|ECONNRESET|ETIMEDOUT|ERR_TIMED_OUT/i.test(String(updateError || ''));

  return (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-sm flex items-center justify-center z-50 p-4 animate-in fade-in duration-200">
      <div className="bg-slate-900 border border-amber-500/40 rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden flex flex-col max-h-[90vh]">
        <div className="bg-slate-800/80 p-4 border-b border-slate-700/80 flex justify-between items-center">
          <h2 className="text-base font-bold text-white flex items-center gap-2 font-mono">
            <RefreshCw className={`w-5 h-5 text-amber-400 ${isDownloading || isCheckingFtp ? 'animate-spin' : ''}`} />
            <span>Центр обновления приложения</span>
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-700/60 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-4 overflow-y-auto flex-1">
          {!isUpToDate && !isDownloaded && (
            <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-200 text-xs flex items-start gap-2.5 shadow-inner">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5 animate-bounce" />
              <div className="space-y-0.5">
                <div className="font-bold text-rose-300 uppercase tracking-wide text-[11px]">
                  Доступна новая версия — рекомендуется обновиться
                </div>
                <div className="text-[11px] text-slate-300">
                  {updateInfo.announcedBy
                    ? `Главный администратор (${updateInfo.announcedBy}) анонсировал версию v${cleanNewVer}.`
                    : `Опубликована новая версия v${cleanNewVer} (у вас установлена v${cleanCurrentVer}).`}
                </div>
                {canAutoUpdate && (
                  <div className="text-[11px] text-emerald-300/90 flex items-center gap-1 pt-0.5">
                    <Sparkles className="w-3.5 h-3.5 shrink-0" />
                    <span>Классическое дифференциальное обновление (.blockmap): скачаются только изменённые файлы без переустановки.</span>
                  </div>
                )}
              </div>
            </div>
          )}

          {isDownloaded && (
            <div className="p-3.5 rounded-xl bg-emerald-500/15 border border-emerald-500/50 text-emerald-200 text-xs flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <div className="font-bold text-emerald-300 uppercase tracking-wide text-[11px]">
                  Обновление v{cleanNewVer} загружено и проверено (SHA-512)
                </div>
                <div className="text-[11px] text-slate-300">
                  Нажмите «Установить и перезапустить» — приложение тихо обновит файлы на месте и откроется снова.
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-xl bg-slate-950 border border-slate-800">
            <div className="flex items-center gap-3">
              <div>
                <span className="text-[10px] text-slate-400 uppercase font-mono block">Текущая версия:</span>
                <span className={`text-sm font-bold font-mono ${isUpToDate ? 'text-emerald-400' : 'text-slate-300'}`}>
                  v{cleanCurrentVer}
                </span>
              </div>
              <ArrowRight className="w-4 h-4 text-amber-400 shrink-0" />
              <div>
                <span className="text-[10px] text-amber-300 uppercase font-mono block">Актуальная версия:</span>
                <span className="text-lg font-black text-amber-400 font-mono">v{cleanNewVer}</span>
              </div>
            </div>
            {isUpToDate ? (
              <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 flex items-center gap-1.5 font-mono">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                <span>Версия v{cleanCurrentVer} актуальна</span>
              </span>
            ) : isDownloaded ? (
              <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono">
                Готово к установке
              </span>
            ) : (
              <span className="px-2.5 py-1 rounded-full text-xs font-bold bg-rose-500/20 text-rose-300 border border-rose-500/40 font-mono animate-pulse">
                Доступна v{cleanNewVer}
              </span>
            )}
          </div>

          {isDownloading && (
            <div className="p-3.5 rounded-xl bg-slate-950 border border-amber-500/40 space-y-2">
              <div className="flex items-center justify-between text-xs font-mono">
                <span className="text-amber-300 font-bold flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Загрузка обновления...
                </span>
                <span className="text-white font-bold">{progressPct.toFixed(1)}%</span>
              </div>
              <div className="w-full h-2.5 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-amber-500 to-emerald-400 transition-all duration-200"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono">
                <span>
                  {downloadProgress?.total
                    ? `${formatBytes(downloadProgress.transferred)} / ${formatBytes(downloadProgress.total)}`
                    : 'Сверка дельта-блоков (.blockmap)...'}
                </span>
                {downloadProgress?.bytesPerSecond ? (
                  <span>{formatBytes(downloadProgress.bytesPerSecond)}/с</span>
                ) : null}
              </div>
            </div>
          )}

          {updateError && !isUpToDate && (
            <div className="p-3 rounded-xl bg-rose-950/60 border border-rose-500/50 text-rose-200 text-xs space-y-1">
              <div className="font-bold text-rose-300">Не удалось выполнить автоматическую загрузку:</div>
              <div className="font-mono text-[11px] break-words text-rose-200/90">{updateError}</div>
              <div className="text-[11px] text-slate-300 pt-0.5">
                {isConnResetErr
                  ? 'Провайдер сбрасывает соединение к CDN GitHub (release-assets.githubusercontent.com). Рекомендуется загрузить файлы релиза в папку updates/ вашего Управляющего Сервера и выбрать источник «Свой сервер (без VPN)».'
                  : 'Проверьте наличие файлов релиза (.exe, .blockmap, latest.yml) или откройте страницу релиза вручную.'}
              </div>
            </div>
          )}

          {!canAutoUpdate && autoUpdateUnavailableReason && !isUpToDate && (
            <div className="p-2.5 rounded-xl bg-slate-950 border border-slate-800 text-[11px] text-slate-400">
              ℹ️ {autoUpdateUnavailableReason}
            </div>
          )}

          <div className="space-y-1.5">
            <h3 className="text-xs font-bold text-amber-400 uppercase tracking-wider font-mono flex items-center gap-1.5">
              <FileText className="w-4 h-4" />
              <span>Список изменений (Release Notes):</span>
            </h3>
            <div className="bg-slate-950 p-3.5 rounded-xl border border-slate-800 text-slate-300 text-xs max-h-48 overflow-y-auto font-sans leading-relaxed">
              <pre className="whitespace-pre-wrap font-sans text-xs">
                {updateInfo.releaseNotes ||
                  updateInfo.changelog ||
                  '• Оптимизация сетевого взаимодействия RCON\n• Обновление реестра банов и модерации'}
              </pre>
            </div>
          </div>

          <div className="p-3 rounded-xl bg-slate-950 border border-slate-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] font-mono">
            <div className="text-slate-400 truncate flex items-center gap-1.5">
              {isSelfHostedServer ? (
                <Server className="w-4 h-4 text-emerald-400 shrink-0" />
              ) : isGithub ? (
                <Github className="w-4 h-4 text-amber-400 shrink-0" />
              ) : null}
              <span className="text-amber-400 font-bold block sm:inline mr-1.5">
                {isSelfHostedServer ? 'Свой сервер (без VPN):' : isGithub ? 'GitHub Releases:' : 'Источник:'}
              </span>
              <span className="text-slate-300 truncate">{updateUrl || 'Управляющий сервер (/api/updates)'}</span>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              {onOpenExternal && !isSelfHostedServer && (
                <button
                  type="button"
                  onClick={onOpenExternal}
                  className="text-slate-300 hover:text-white text-[10px] font-bold flex items-center gap-1 underline cursor-pointer"
                >
                  <span>Открыть релиз</span>
                  <ExternalLink className="w-3 h-3" />
                </button>
              )}
              {updateUrl && (
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== 'undefined' && navigator.clipboard) {
                      navigator.clipboard.writeText(updateUrl);
                    }
                  }}
                  className="text-indigo-400 hover:text-indigo-300 text-[10px] font-bold underline cursor-pointer"
                  title="Скопировать ссылку"
                >
                  Копировать
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="p-4 bg-slate-950/80 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-slate-800 text-slate-300 text-xs font-bold hover:bg-slate-700 transition-colors cursor-pointer"
            >
              Закрыть
            </button>
            {onRecheckFtp && !isDownloading && (
              <button
                type="button"
                onClick={onRecheckFtp}
                disabled={isCheckingFtp}
                className="px-3 py-2 rounded-xl bg-slate-800/80 text-slate-300 text-xs font-semibold hover:bg-slate-700 transition-colors cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isCheckingFtp ? 'animate-spin' : ''}`} />
                <span>Проверить</span>
              </button>
            )}
          </div>

          {isUpToDate ? (
            <span className="px-4 py-2 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-bold text-xs flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              <span>Установлена последняя версия</span>
            </span>
          ) : isDownloaded && onInstall ? (
            <button
              type="button"
              onClick={onInstall}
              className="px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-xs uppercase tracking-wider flex items-center gap-2 shadow-lg shadow-emerald-500/20 transition-all cursor-pointer"
            >
              <RotateCcw className="w-4 h-4" />
              <span>Установить и перезапустить (v{cleanNewVer})</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onDownload}
              disabled={isDownloading}
              className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-extrabold text-xs uppercase tracking-wider flex items-center gap-2 shadow-lg shadow-amber-500/20 transition-all cursor-pointer disabled:opacity-60"
            >
              {isDownloading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Загрузка {progressPct.toFixed(0)}%...</span>
                </>
              ) : canAutoUpdate ? (
                <>
                  <DownloadCloud className="w-4 h-4" />
                  <span>Обновить сейчас (v{cleanNewVer})</span>
                </>
              ) : (
                <>
                  <DownloadCloud className="w-4 h-4" />
                  <span>{isGithub ? `Открыть GitHub (v${cleanNewVer})` : `Скачать v${cleanNewVer}`}</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
