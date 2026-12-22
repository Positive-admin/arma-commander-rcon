import React, { useState } from 'react';
import {
  EyeOff,
  Lock,
  Plus,
  RefreshCw,
  Shield,
  ToggleLeft,
  ToggleRight,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ChatVisibilityFilterConfig,
  ChatVisibilityFilterMatchType,
  ChatVisibilityFilterRule,
} from '../types/arma';
import { formatMoscowDateTime } from '../utils/moscowTime';

interface ChatVisibilityFilterModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: ChatVisibilityFilterConfig;
  currentAdminLabel: string;
  onSaveConfig: (
    next: ChatVisibilityFilterConfig
  ) => Promise<{ success: boolean; config?: ChatVisibilityFilterConfig; error?: string }>;
}

const MATCH_TYPE_LABELS: Record<ChatVisibilityFilterMatchType, string> = {
  contains: 'Содержит',
  exact: 'Точно',
  regex: 'Regex',
};

export const ChatVisibilityFilterModal: React.FC<ChatVisibilityFilterModalProps> = ({
  isOpen,
  onClose,
  config,
  currentAdminLabel,
  onSaveConfig,
}) => {
  const [newPattern, setNewPattern] = useState('');
  const [newMatchType, setNewMatchType] = useState<ChatVisibilityFilterMatchType>('contains');
  const [newNote, setNewNote] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  if (!isOpen) return null;

  const activeCount = config.rules.filter(r => r.enabled !== false).length;

  const persistUpdate = async (
    next: ChatVisibilityFilterConfig,
    successNotice: string
  ): Promise<boolean> => {
    setErrorText(null);
    setStatusMessage(null);
    setIsSaving(true);
    try {
      const res = await onSaveConfig({
        ...next,
        updatedAt: new Date().toISOString(),
        updatedBy: currentAdminLabel,
      });
      if (!res.success) {
        setErrorText(res.error || 'Не удалось сохранить изменения фильтра');
        return false;
      }
      setStatusMessage(successNotice);
      return true;
    } catch (err: any) {
      setErrorText(err?.message || 'Ошибка при сохранении фильтра');
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  const handleToggleGlobal = async () => {
    await persistUpdate(
      {
        ...config,
        enabled: !config.enabled,
      },
      !config.enabled
        ? 'Фильтр видимости включён и мгновенно применён ко всем клиентам (MySQL)'
        : 'Фильтр видимости временно отключён (синхронизировано через MySQL)'
    );
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newPattern.trim();
    if (!trimmed) {
      setErrorText('Введите текст или шаблон для скрытия сообщений');
      return;
    }
    if (newMatchType === 'regex') {
      try {
        new RegExp(trimmed, 'i');
      } catch (regexErr: any) {
        setErrorText(`Некорректное регулярное выражение: ${regexErr?.message || 'синтаксическая ошибка'}`);
        return;
      }
    }
    const dup = config.rules.some(
      r =>
        r.matchType === newMatchType &&
        r.pattern.trim().toLowerCase() === trimmed.toLowerCase()
    );
    if (dup) {
      setErrorText('Такое правило уже существует в списке');
      return;
    }

    const created: ChatVisibilityFilterRule = {
      id: `cvf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      pattern: trimmed,
      matchType: newMatchType,
      enabled: true,
      note: newNote.trim(),
      addedBy: currentAdminLabel,
      createdAt: new Date().toISOString(),
    };

    const ok = await persistUpdate(
      {
        ...config,
        rules: [created, ...config.rules],
      },
      `Правило «${trimmed}» добавлено и применено ко всем клиентам`
    );
    if (ok) {
      setNewPattern('');
      setNewNote('');
    }
  };

  const handleToggleRule = async (ruleId: string) => {
    const nextRules = config.rules.map(r =>
      r.id === ruleId ? { ...r, enabled: r.enabled === false } : r
    );
    await persistUpdate(
      { ...config, rules: nextRules },
      'Состояние правила обновлено и синхронизировано'
    );
  };

  const handleDeleteRule = async (rule: ChatVisibilityFilterRule) => {
    const nextRules = config.rules.filter(r => r.id !== rule.id);
    await persistUpdate(
      { ...config, rules: nextRules },
      `Правило «${rule.pattern}» удалено и синхронизировано`
    );
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-slate-900 border border-amber-500/40 rounded-3xl max-w-2xl w-full max-h-[88vh] flex flex-col shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-800 flex items-start justify-between gap-4 bg-slate-950/70">
          <div className="flex items-start space-x-3">
            <div className="p-2 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-400 shrink-0 mt-0.5">
              <EyeOff className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h3 className="text-base font-bold text-white">
                  Фильтр видимости сообщений чата
                </h3>
                <span className="px-2 py-0.5 rounded bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[10px] font-bold uppercase tracking-wide">
                  Только Мастер
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
                Совпадающие серверные/RCON-сообщения скрываются от всех остальных администраторов и остаются видимыми только Главному администратору. Правила хранятся в MySQL и мгновенно применяются ко всем подключённым клиентам.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer shrink-0"
            title="Закрыть"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-4 overflow-y-auto flex-1 text-xs">
          {/* Master Toggle Banner */}
          <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-2xl bg-slate-950 border border-slate-800">
            <div className="flex items-center space-x-3">
              <Shield className={`w-5 h-5 ${config.enabled ? 'text-emerald-400' : 'text-slate-500'}`} />
              <div>
                <div className="font-bold text-white">
                  Скрытие служебных сообщений от администраторов:{' '}
                  <span className={config.enabled ? 'text-emerald-400' : 'text-slate-400'}>
                    {config.enabled ? 'АКТИВНО' : 'ОТКЛЮЧЕНО'}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400">
                  Активных правил: <strong className="text-amber-300">{activeCount}</strong> из {config.rules.length}
                  {config.updatedAt
                    ? ` • Обновлено: ${formatMoscowDateTime(config.updatedAt, { withMskSuffix: true })}`
                    : ''}
                </div>
              </div>
            </div>
            <button
              type="button"
              disabled={isSaving}
              onClick={handleToggleGlobal}
              className={`px-3 py-1.5 rounded-xl border font-bold text-xs flex items-center space-x-1.5 cursor-pointer transition-colors disabled:opacity-50 ${
                config.enabled
                  ? 'bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-500/40 text-emerald-300'
                  : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-300'
              }`}
            >
              {config.enabled ? (
                <ToggleRight className="w-4 h-4 text-emerald-400" />
              ) : (
                <ToggleLeft className="w-4 h-4 text-slate-400" />
              )}
              <span>{config.enabled ? 'Включено' : 'Выключено'}</span>
            </button>
          </div>

          {/* Feedback banners */}
          {errorText && (
            <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/40 text-rose-300 text-xs">
              {errorText}
            </div>
          )}
          {statusMessage && (
            <div className="p-3 rounded-xl bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs">
              {statusMessage}
            </div>
          )}

          {/* Add new rule form */}
          <form
            onSubmit={handleAddRule}
            className="p-4 rounded-2xl bg-slate-950/90 border border-slate-800 space-y-3"
          >
            <div className="font-bold text-slate-200 flex items-center space-x-2">
              <Plus className="w-3.5 h-3.5 text-amber-400" />
              <span>Добавить новую запись в фильтр</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
              <div className="sm:col-span-8">
                <input
                  type="text"
                  value={newPattern}
                  onChange={e => setNewPattern(e.target.value)}
                  placeholder="Текст/шаблон, напр.: Config entry: RConPassword"
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3 py-2 text-white font-mono text-xs focus:outline-none focus:border-amber-500"
                />
              </div>
              <div className="sm:col-span-4">
                <select
                  value={newMatchType}
                  onChange={e => setNewMatchType(e.target.value as ChatVisibilityFilterMatchType)}
                  className="w-full bg-slate-900 border border-slate-700 rounded-xl px-2.5 py-2 text-slate-200 text-xs focus:outline-none focus:border-amber-500 cursor-pointer"
                >
                  <option value="contains">Содержит подстроку</option>
                  <option value="exact">Точное совпадение</option>
                  <option value="regex">Регулярное выражение</option>
                </select>
              </div>
            </div>
            <div className="flex flex-col sm:flex-row gap-2.5">
              <input
                type="text"
                value={newNote}
                onChange={e => setNewNote(e.target.value)}
                placeholder="Примечание (необязательно)"
                className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3 py-1.5 text-slate-200 text-xs focus:outline-none focus:border-amber-500"
              />
              <button
                type="submit"
                disabled={isSaving || !newPattern.trim()}
                className="px-4 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black font-bold text-xs flex items-center justify-center space-x-1.5 cursor-pointer disabled:opacity-50 shrink-0"
              >
                {isSaving ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Plus className="w-3.5 h-3.5" />
                )}
                <span>Добавить и применить</span>
              </button>
            </div>
          </form>

          {/* Rules List */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-[11px] font-bold text-slate-400 uppercase tracking-wider px-1">
              <span>Фильтруемые записи ({config.rules.length})</span>
              <span className="flex items-center space-x-1 text-emerald-400 normal-case font-medium">
                <Lock className="w-3 h-3" />
                <span>Фильтрация выполняется на сервере и в MySQL</span>
              </span>
            </div>

            {config.rules.length === 0 ? (
              <div className="p-6 text-center rounded-2xl bg-slate-950/60 border border-slate-800 text-slate-500">
                Список правил пуст. Добавьте шаблон выше, чтобы скрыть технические сообщения сервера от других администраторов.
              </div>
            ) : (
              <div className="space-y-1.5">
                {config.rules.map(rule => {
                  const isRuleOn = rule.enabled !== false;
                  return (
                    <div
                      key={rule.id}
                      className={`p-3 rounded-xl border flex items-center justify-between gap-3 transition-colors ${
                        isRuleOn
                          ? 'bg-slate-950/90 border-slate-800'
                          : 'bg-slate-950/40 border-slate-800/50 opacity-65'
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center flex-wrap gap-2">
                          <span className="px-1.5 py-0.5 rounded bg-slate-800 border border-slate-700 text-amber-300 text-[10px] font-mono uppercase">
                            {MATCH_TYPE_LABELS[rule.matchType] || 'Содержит'}
                          </span>
                          <span className="font-mono font-bold text-white break-all">
                            {rule.pattern}
                          </span>
                        </div>
                        {rule.note && (
                          <div className="text-[11px] text-slate-400 truncate">
                            {rule.note}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center space-x-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={isSaving}
                          onClick={() => handleToggleRule(rule.id)}
                          className={`px-2 py-1 rounded-lg border text-[10px] font-bold cursor-pointer disabled:opacity-50 ${
                            isRuleOn
                              ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300 hover:bg-emerald-500/25'
                              : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-white'
                          }`}
                          title={isRuleOn ? 'Временно отключить правило' : 'Включить правило'}
                        >
                          {isRuleOn ? 'ВКЛ' : 'ВЫКЛ'}
                        </button>
                        <button
                          type="button"
                          disabled={isSaving}
                          onClick={() => handleDeleteRule(rule)}
                          className="p-1.5 rounded-lg bg-slate-900 hover:bg-rose-950/70 text-slate-400 hover:text-rose-400 border border-slate-800 cursor-pointer disabled:opacity-50"
                          title="Удалить правило"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 border-t border-slate-800 bg-slate-950/70 flex items-center justify-between">
          <span className="text-[11px] text-slate-400">
            Все изменения сразу применяются ко всем подключённым администраторам.
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-semibold text-xs cursor-pointer"
          >
            Готово
          </button>
        </div>
      </div>
    </div>
  );
};
