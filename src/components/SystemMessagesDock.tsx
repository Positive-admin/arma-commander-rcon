import React, { useEffect, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  Bell,
  Copy,
  RefreshCw,
  X,
} from 'lucide-react';
import { SystemMessage } from '../types/arma.ts';
import {
  dismissSystemMessage,
  pauseSystemMessageAutoHide,
  resumeSystemMessageAutoHide,
  subscribeToSystemMessages,
} from '../services/systemMessages.ts';
import { formatMoscowDateTime, formatMoscowTime } from '../utils/moscowTime.ts';

interface SystemMessagesDockProps {
  onRestartApp?: () => void;
}

export const SystemMessagesDock: React.FC<SystemMessagesDockProps> = ({
  onRestartApp,
}) => {
  const [messages, setMessages] = useState<SystemMessage[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    return subscribeToSystemMessages(setMessages);
  }, []);

  const blockingError = messages.find(m => m.severity === 'error') || null;
  const dockMessages = messages.filter(m => m.severity !== 'error');

  const handleRestart = async () => {
    if (onRestartApp) {
      onRestartApp();
      return;
    }
    try {
      const electronApi = (window as any)?.electronAPI;
      if (electronApi && typeof electronApi.restartApp === 'function') {
        await electronApi.restartApp();
        return;
      }
    } catch {
      // ignore
    }
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  const handleCopyError = (msg: SystemMessage) => {
    const fullText = [
      `[${msg.title}]`,
      `Время: ${formatMoscowDateTime(msg.timestamp, { withMskSuffix: true })}`,
      msg.source ? `Источник: ${msg.source}` : '',
      `Описание: ${msg.description}`,
      msg.details ? `Полное описание ошибки:\n${msg.details}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      navigator.clipboard?.writeText(fullText);
      setCopiedId(msg.id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch {
      // ignore clipboard error
    }
  };

  return (
    <>
      {/* BLOCKING CRITICAL ERROR MODAL (Requires Restart + Mandatory Full Error Description) */}
      {blockingError && (
        <div
          role="alertdialog"
          aria-modal="true"
          className="fixed inset-0 z-[120] bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-4"
        >
          <div className="max-w-2xl w-full bg-slate-900 border-2 border-rose-500 rounded-2xl shadow-2xl shadow-rose-950/80 overflow-hidden flex flex-col max-h-[85vh]">
            <div className="bg-rose-950/70 border-b border-rose-500/40 px-5 py-3.5 flex items-center justify-between gap-3">
              <div className="flex items-center space-x-2.5 min-w-0">
                <AlertOctagon className="w-6 h-6 text-rose-400 shrink-0" />
                <div className="min-w-0">
                  <div className="text-sm font-extrabold text-rose-100 uppercase tracking-wide truncate">
                    Ошибка — требуется перезапуск
                  </div>
                  <div className="text-xs text-rose-300 truncate">{blockingError.title}</div>
                </div>
              </div>
              <span className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-400/40 text-[10px] font-mono font-bold text-rose-200 shrink-0">
                БЛОКИРУЮЩАЯ ОШИБКА
              </span>
            </div>

            <div className="p-5 space-y-3 overflow-y-auto text-xs">
              <div className="text-slate-100 font-semibold leading-relaxed">
                {blockingError.description}
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] font-mono text-slate-400">
                  <span>Полное описание ошибки:</span>
                  <span>{formatMoscowDateTime(blockingError.timestamp, { withMskSuffix: true })}</span>
                </div>
                <pre className="w-full max-h-60 overflow-auto bg-slate-950 border border-rose-500/30 rounded-xl p-3 text-[11px] font-mono text-rose-200 whitespace-pre-wrap break-words select-text">
                  {blockingError.details || blockingError.description}
                </pre>
              </div>
            </div>

            <div className="bg-slate-950/80 border-t border-slate-800 px-5 py-3 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => handleCopyError(blockingError)}
                className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-semibold flex items-center space-x-1.5 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
                <span>{copiedId === blockingError.id ? 'Скопировано' : 'Копировать описание'}</span>
              </button>

              <button
                type="button"
                onClick={handleRestart}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-extrabold text-xs uppercase tracking-wider flex items-center space-x-2 shadow-lg shadow-rose-600/30 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Перезапустить программу</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* BOTTOM SYSTEM MESSAGES DOCK: Strictly <= 10% of fullscreen height, max 3 visible messages with scroll, dismiss ONLY on X */}
      {dockMessages.length > 0 && (
        <div
          aria-live="polite"
          style={{ maxHeight: '10vh' }}
          className="fixed bottom-0 left-0 right-0 z-50 bg-slate-950/95 backdrop-blur-md border-t border-slate-800 shadow-[0_-8px_24px_rgba(0,0,0,0.6)] flex flex-col"
        >
          <div className="overflow-y-auto px-3 py-1 space-y-1 max-h-[10vh]">
            {dockMessages.map(msg => {
              const isWarning = msg.severity === 'warning';
              return (
                <div
                  key={msg.id}
                  onMouseEnter={() => pauseSystemMessageAutoHide(msg.id)}
                  onMouseLeave={() => resumeSystemMessageAutoHide(msg.id)}
                  className={`min-h-[26px] px-2.5 py-1 rounded-lg border flex items-center justify-between gap-2 text-[11px] ${
                    isWarning
                      ? 'bg-amber-950/50 border-amber-500/50 text-amber-100'
                      : 'bg-slate-900/95 border-slate-700/80 text-slate-100'
                  }`}
                >
                  <div className="flex items-center space-x-2 min-w-0 flex-1">
                    {isWarning ? (
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    ) : (
                      <Bell className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                    )}
                    <span
                      className={`px-1.5 py-0.2 rounded text-[9px] font-mono font-bold uppercase shrink-0 ${
                        isWarning
                          ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                          : 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                      }`}
                    >
                      {isWarning ? 'Предупреждение' : 'Уведомление'}
                    </span>
                    <span className="font-bold truncate shrink-0 max-w-[200px]" title={msg.title}>
                      {msg.title}:
                    </span>
                    <span className="truncate text-slate-200 flex-1" title={msg.description}>
                      {msg.description}
                    </span>
                    {msg.occurrences > 1 && (
                      <span className="px-1 py-0.2 rounded bg-slate-800 text-[9px] font-mono text-slate-300 shrink-0">
                        ×{msg.occurrences}
                      </span>
                    )}
                    {msg.autoHideMs && (
                      <span
                        className="text-[9px] font-mono text-sky-400/80 shrink-0 hidden md:inline"
                        title={`Уведомление скроется автоматически через ${Math.round(msg.autoHideMs / 1000)} сек.`}
                      >
                        авто {Math.round(msg.autoHideMs / 1000)}с
                      </span>
                    )}
                    <span className="text-[9px] font-mono text-slate-500 shrink-0 hidden sm:inline">
                      {formatMoscowTime(msg.timestamp, { withMskSuffix: true })}
                    </span>
                  </div>

                  <div className="flex items-center space-x-1.5 shrink-0">
                    {msg.onAction && (
                      <button
                        type="button"
                        onClick={() => {
                          try {
                            msg.onAction?.();
                            if (!isWarning) {
                              dismissSystemMessage(msg.id);
                            }
                          } catch {
                            // ignore action error
                          }
                        }}
                        className={`px-2 py-0.5 rounded font-bold text-[10px] cursor-pointer transition-colors ${
                          isWarning
                            ? 'bg-amber-500 hover:bg-amber-400 text-black'
                            : 'bg-sky-500/20 hover:bg-sky-500/35 text-sky-200 border border-sky-500/40'
                        }`}
                      >
                        {msg.actionLabel || 'Выполнить действие'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => dismissSystemMessage(msg.id)}
                      aria-label="Закрыть сообщение"
                      title="Закрыть сообщение"
                      className="p-0.5 rounded hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer transition-colors"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
};
