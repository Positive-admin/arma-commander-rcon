import React, { useState } from 'react';
import { KeyRound, Loader2, ShieldCheck, Lock, Eye, EyeOff } from 'lucide-react';
import { getActiveAdminAuthHeaders } from '../services/clientServerConfig';

export interface SteamCredentialsFormProps {
  nodeId: string;
  initialLinkedLogin?: string;
  apiBaseUrl?: string;
  onSaved?: (data: { nodeId: string; maskedLogin: string }) => void;
}

/**
 * Маскирует логин Steam для безопасного отображения в интерфейсе (например, "pos***eam").
 */
export function maskSteamLogin(login: string): string {
  const clean = login.trim();
  if (!clean) return '';
  if (clean.length <= 2) {
    return `${clean[0]}***`;
  }
  if (clean.length <= 5) {
    return `${clean.slice(0, 2)}***${clean.slice(-1)}`;
  }
  return `${clean.slice(0, 3)}***${clean.slice(-2)}`;
}

/**
 * Форма привязки учетных данных SteamCMD и Web API Key для выбранного узла (Node).
 * Отправляет POST /api/nodes/:nodeId/steam-credentials и отображает статус "Привязано" с маскированным логином.
 */
export const SteamCredentialsForm: React.FC<SteamCredentialsFormProps> = ({
  nodeId,
  initialLinkedLogin = '',
  apiBaseUrl = '',
  onSaved,
}) => {
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const [linkedLogin, setLinkedLogin] = useState<string>(initialLinkedLogin);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  const isLinked = Boolean(linkedLogin.trim());
  const maskedLogin = isLinked ? maskSteamLogin(linkedLogin) : '';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedNodeId = nodeId.trim();

    if (!trimmedNodeId) {
      setFeedback({
        type: 'error',
        text: 'Не выбран идентификатор узла (nodeId).',
      });
      return;
    }

    if (!login.trim()) {
      setFeedback({
        type: 'error',
        text: 'Укажите логин аккаунта Steam.',
      });
      return;
    }

    setIsSaving(true);
    setFeedback(null);

    try {
      const endpoint = `${apiBaseUrl}/api/nodes/${encodeURIComponent(trimmedNodeId)}/steam-credentials`;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getActiveAdminAuthHeaders(),
        },
        body: JSON.stringify({
          login: login.trim(),
          password,
          apiKey: apiKey.trim(),
        }),
      });

      const result = await response.json();

      if (!response.ok || !result?.success) {
        throw new Error(
          result?.message || 'Не удалось сохранить учетные данные SteamCMD.'
        );
      }

      const savedLogin = String(result?.data?.login || login.trim());
      setLinkedLogin(savedLogin);
      setPassword('');
      setFeedback({
        type: 'success',
        text: result.message || 'Учетные данные SteamCMD успешно сохранены.',
      });

      onSaved?.({
        nodeId: trimmedNodeId,
        maskedLogin: maskSteamLogin(savedLogin),
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : 'Ошибка соединения с сервером.',
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-4 text-slate-100 shadow-lg">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-800">
        <div className="flex items-center space-x-2">
          <KeyRound className="w-4 h-4 text-amber-400 shrink-0" />
          <h3 className="text-sm font-bold tracking-wide text-white">
            Учетные данные SteamCMD (Узел: <span className="font-mono text-amber-300">{nodeId || '—'}</span>)
          </h3>
        </div>

        {isLinked ? (
          <div className="inline-flex items-center space-x-2 px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-xs">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span className="font-semibold text-emerald-300">Привязано</span>
            <span className="text-slate-400">•</span>
            <span className="font-mono text-white" title="Маскированный логин Steam">
              {maskedLogin}
            </span>
          </div>
        ) : (
          <div className="inline-flex items-center space-x-1.5 px-2.5 py-1 rounded-lg bg-slate-800 border border-slate-700 text-xs text-slate-400">
            <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            <span>Не привязано</span>
          </div>
        )}
      </div>

      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label className="block text-[11px] font-medium text-slate-400 mb-1">
              Логин Steam
            </label>
            <input
              type="text"
              value={login}
              onChange={(e) => setLogin(e.target.value)}
              placeholder="steam_login"
              autoComplete="off"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-amber-500/60 font-mono"
            />
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-400 mb-1">
              Пароль Steam
            </label>
            <div className="relative">
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                autoComplete="new-password"
                className="w-full pl-3 pr-8 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-amber-500/60 font-mono"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                className="absolute inset-y-0 right-2 flex items-center text-slate-500 hover:text-slate-300"
                title={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
              >
                {showPassword ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-slate-400 mb-1">
              Steam Web API Key
            </label>
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="32-символьный ключ Steam Web API"
              autoComplete="off"
              className="w-full px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-amber-500/60 font-mono"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="text-[11px] text-slate-500">
            Данные шифруются алгоритмом AES-256-GCM перед записью в MySQL.
          </span>

          <button
            type="submit"
            disabled={isSaving}
            className="inline-flex items-center space-x-2 px-4 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 disabled:opacity-50 border border-amber-500/40 text-amber-200 text-xs font-semibold transition-colors cursor-pointer"
          >
            {isSaving && <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300" />}
            <span>{isSaving ? 'Сохранение...' : 'Сохранить ключи Steam'}</span>
          </button>
        </div>

        {feedback && (
          <div
            className={`px-3 py-2 rounded-lg text-xs border ${
              feedback.type === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
            }`}
          >
            {feedback.text}
          </div>
        )}
      </form>
    </div>
  );
};

export default SteamCredentialsForm;
