/**
 * ADD NODE MODAL COMPONENT (Модальное окно добавления ноды с токеном)
 * 
 * Позволяет Мастер-Администратору сгенерировать токен для новой ноды через /api/nodes/create-token
 * и выводит его в формате "скопируйте сейчас — токен не будет показан снова" с кнопками копирования.
 */

import React, { useEffect, useState } from 'react';
import {
  Server,
  Key,
  Copy,
  Check,
  ShieldAlert,
  ArrowRight,
  Loader2,
  Terminal,
  FileText,
} from 'lucide-react';
import { NodeConfigGeneratorModal } from './NodeConfigGeneratorModal';
import { buildClientServerApiUrl, getActiveAdminAuthHeaders } from '../services/clientServerConfig';

interface AddNodeModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNodeCreated?: (nodeData: { nodeId: string; token: string; serverUrl: string }) => void;
  apiBaseUrl?: string;
  adminId?: string;
  adminLogin?: string;
}

export const AddNodeModal: React.FC<AddNodeModalProps> = ({
  isOpen,
  onClose,
  onNodeCreated,
  apiBaseUrl = '',
  adminId = '',
  adminLogin = '',
}) => {
  const [nodeName, setNodeName] = useState<string>('Основная Игровая Нода #1');
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [createdResult, setCreatedResult] = useState<{
    nodeId: string;
    token: string;
    serverUrl: string;
  } | null>(null);

  const [copiedToken, setCopiedToken] = useState<boolean>(false);
  const [copiedCommand, setCopiedCommand] = useState<boolean>(false);
  const [showEnvModal, setShowEnvModal] = useState<boolean>(false);

  useEffect(() => {
    if (isOpen) {
      setErrorMsg('');
      setCreatedResult(null);
      setCopiedToken(false);
      setCopiedCommand(false);
    }
  }, [isOpen]);

  if (!isOpen) return null;

  const handleGenerateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nodeName.trim()) {
      setErrorMsg('Укажите название ноды');
      return;
    }

    setIsLoading(true);
    setErrorMsg('');

    const endpointPath = '/api/nodes/create-token';
    const cleanPropBase = String(apiBaseUrl || '').trim().replace(/\/+$/, '');
    const primaryUrl = cleanPropBase
      ? `${cleanPropBase}${endpointPath}`
      : buildClientServerApiUrl(endpointPath);

    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...getActiveAdminAuthHeaders(),
    };
    if (adminId) requestHeaders['X-Arma-Admin-Id'] = adminId;
    if (adminLogin) requestHeaders['X-Admin-Login'] = adminLogin;

    const requestInit: RequestInit = {
      method: 'POST',
      headers: requestHeaders,
      body: JSON.stringify({
        name: nodeName.trim(),
        ...(adminId ? { adminId } : {}),
        ...(adminLogin ? { adminLogin } : {}),
      }),
    };

    try {
      const isWebOrigin =
        typeof window !== 'undefined' &&
        (window.location.protocol === 'http:' || window.location.protocol === 'https:');
      const canFallbackSameOrigin = isWebOrigin && primaryUrl !== endpointPath;

      let res: Response;
      try {
        res = await fetch(primaryUrl, requestInit);
        if (res.status === 404 && canFallbackSameOrigin) {
          res = await fetch(endpointPath, requestInit);
        }
      } catch (networkErr: any) {
        // Если внешний/сохранённый apiBaseUrl недоступен (Failed to fetch / mixed content), пробуем same-origin путь
        if (canFallbackSameOrigin) {
          res = await fetch(endpointPath, requestInit);
        } else {
          throw networkErr;
        }
      }

      const rawText = await res.text();
      let data: any = {};
      try {
        data = rawText ? JSON.parse(rawText) : {};
      } catch {
        throw new Error(
          `Сервер вернул некорректный ответ (HTTP ${res.status}): ${rawText.slice(0, 120)}`
        );
      }

      if (!res.ok || !data.success) {
        if (res.status === 404) {
          throw new Error(
            `Сервер (${primaryUrl}) вернул 404 (Endpoint not found). Обновите и перезапустите Управляющий Сервер до актуальной версии.`
          );
        }
        throw new Error(data.message || data.error || `Не удалось сгенерировать токен ноды (HTTP ${res.status})`);
      }

      const result = {
        nodeId: data.nodeId,
        token: data.token,
        serverUrl: data.serverUrl,
      };
      setCreatedResult(result);
      onNodeCreated?.(result);
    } catch (err: any) {
      const rawMsg = String(err?.message || '');
      if (rawMsg === 'Failed to fetch' || err?.name === 'TypeError') {
        setErrorMsg(
          `Нет соединения с управляющим сервером (${primaryUrl}). Проверьте, что сервер запущен и доступен.`
        );
      } else {
        setErrorMsg(rawMsg || 'Ошибка генерации токена');
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleCopy = (text: string, type: 'token' | 'command') => {
    navigator.clipboard.writeText(text);
    if (type === 'token') {
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2500);
    } else {
      setCopiedCommand(true);
      setTimeout(() => setCopiedCommand(false), 2500);
    }
  };

  const launchCommand = createdResult
    ? `arma-commander-node.exe --url=${createdResult.serverUrl} --node-id=${createdResult.nodeId} --token=${createdResult.token}`
    : '';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in">
      <div className="w-full max-w-lg bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl overflow-hidden p-6 space-y-5">
        <div className="flex items-center justify-between pb-3 border-b border-slate-800">
          <div className="flex items-center space-x-2.5">
            <div className="w-10 h-10 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <Server className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">Добавление новой ноды</h3>
              <p className="text-xs text-slate-400">Генерация защищенного токена регистрации</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center text-sm transition-colors cursor-pointer"
          >
            ✕
          </button>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs font-mono">
            {errorMsg}
          </div>
        )}

        {!createdResult ? (
          <form onSubmit={handleGenerateToken} className="space-y-4">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300">Название или расположение ноды</label>
              <input
                type="text"
                value={nodeName}
                onChange={(e) => setNodeName(e.target.value)}
                required
                className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono focus:outline-none focus:border-amber-500"
                placeholder="Например: Node-MSK-01"
              />
            </div>

            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs space-y-1">
              <div className="font-bold flex items-center space-x-1.5">
                <ShieldAlert className="w-4 h-4 shrink-0 text-amber-400" />
                <span>Безопасность подключения:</span>
              </div>
              <p className="text-[11px] text-amber-200/90 pl-5">
                Нода подключается к Управляющему Серверу через WebSocket по секретному токену. Токен генерируется один раз и хранится в виде SHA-256 хэша.
              </p>
            </div>

            <div className="flex items-center justify-end space-x-3 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition-colors cursor-pointer"
              >
                Отмена
              </button>
              <button
                type="submit"
                disabled={isLoading}
                className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-extrabold transition-all flex items-center space-x-2 cursor-pointer shadow-lg shadow-amber-500/20 disabled:opacity-50"
              >
                {isLoading && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Сгенерировать токен</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            <div className="p-4 rounded-2xl bg-rose-500/15 border border-rose-500/40 text-rose-200 text-xs space-y-2">
              <div className="font-extrabold text-rose-300 flex items-center space-x-2">
                <ShieldAlert className="w-4.5 h-4.5 shrink-0 text-rose-400" />
                <span>Скопируйте токен сейчас — он больше не будет показан снова!</span>
              </div>
              <p className="text-[11px] text-slate-300">
                Этот секретный токен необходим для авторизации удаленной ноды в вашей сети.
              </p>
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] font-mono text-slate-400">ID Ноды (Node ID)</label>
              <div className="flex items-center space-x-2">
                <input
                  type="text"
                  readOnly
                  value={createdResult.nodeId}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-amber-300 select-all"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] font-mono text-slate-400">Секретный токен регистрации (Secret Token)</label>
              <div className="flex items-center space-x-2">
                <input
                  type="text"
                  readOnly
                  value={createdResult.token}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-emerald-300 select-all"
                />
                <button
                  type="button"
                  onClick={() => handleCopy(createdResult.token, 'token')}
                  className="px-3.5 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold transition-all flex items-center space-x-1 shrink-0 cursor-pointer"
                >
                  {copiedToken ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedToken ? 'Скопировано' : 'Копировать'}</span>
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-[11px] font-mono text-slate-400">Команда запуска агента ноды</label>
              <div className="flex items-center space-x-2">
                <input
                  type="text"
                  readOnly
                  value={launchCommand}
                  className="w-full px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-slate-300 select-all"
                />
                <button
                  type="button"
                  onClick={() => handleCopy(launchCommand, 'command')}
                  className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition-all flex items-center space-x-1 shrink-0 cursor-pointer"
                >
                  {copiedCommand ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedCommand ? 'Скопировано' : 'Копировать'}</span>
                </button>
              </div>
            </div>

            <div className="pt-3 flex items-center justify-between">
              <button
                type="button"
                onClick={() => setShowEnvModal(true)}
                className="px-4 py-2.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40 text-xs font-bold transition-all flex items-center space-x-1.5 cursor-pointer"
              >
                <FileText className="w-4 h-4 text-emerald-400" />
                <span>Сгенерировать .env файл</span>
              </button>

              <button
                type="button"
                onClick={onClose}
                className="px-6 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-extrabold transition-all cursor-pointer shadow-lg shadow-amber-500/20"
              >
                Готово
              </button>
            </div>
          </div>
        )}

        <NodeConfigGeneratorModal
          isOpen={showEnvModal}
          onClose={() => setShowEnvModal(false)}
          defaultNodeId={createdResult?.nodeId}
          defaultToken={createdResult?.token}
          defaultServerUrl={createdResult?.serverUrl}
        />
      </div>
    </div>
  );
};
