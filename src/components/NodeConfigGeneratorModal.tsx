/**
 * NODE CONFIG GENERATOR MODAL COMPONENT (Модальное окно генерации .env конфигурации ноды)
 * 
 * Позволяет администратору прямо из графического интерфейса настроить параметры ноды
 * (Hub URL, Node ID, Secret Token, порт агента) и в 1 клик сгенерировать готовый файл .env
 * или скопировать его содержимое.
 */

import React, { useEffect, useState } from 'react';
import {
  FileText,
  Copy,
  Check,
  Download,
  Server,
  ShieldCheck,
  ArrowRight,
  Loader2,
} from 'lucide-react';

interface NodeConfigGeneratorModalProps {
  isOpen: boolean;
  onClose: () => void;
  defaultNodeId?: string;
  defaultToken?: string;
  defaultServerUrl?: string;
}

export const NodeConfigGeneratorModal: React.FC<NodeConfigGeneratorModalProps> = ({
  isOpen,
  onClose,
  defaultNodeId = '',
  defaultToken = '',
  defaultServerUrl = '',
}) => {
  const [nodeId, setNodeId] = useState<string>(defaultNodeId || 'node-01');
  const [token, setToken] = useState<string>(defaultToken || '');
  const [hubUrl, setHubUrl] = useState<string>(
    defaultServerUrl || (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:3000')
  );
  const [nodePort, setNodePort] = useState<string>('19845');
  const [copied, setCopied] = useState<boolean>(false);

  useEffect(() => {
    if (isOpen) {
      if (defaultNodeId) setNodeId(defaultNodeId);
      if (defaultToken) setToken(defaultToken);
      if (defaultServerUrl) {
        setHubUrl(defaultServerUrl);
      } else if (typeof window !== 'undefined') {
        setHubUrl(window.location.origin);
      }
      setCopied(false);
    }
  }, [isOpen, defaultNodeId, defaultToken, defaultServerUrl]);

  if (!isOpen) return null;

  const envContent = [
    `# Arma Commander Node Configuration (.env)`,
    `# Generated automatically by Arma Commander Admin Panel`,
    ``,
    `ARMA_APP_ROLE=node`,
    `ARMA_HUB_URL=${hubUrl.trim()}`,
    `ARMA_NODE_ID=${nodeId.trim()}`,
    `ARMA_NODE_TOKEN=${token.trim()}`,
    `PORT=${nodePort.trim()}`,
    ``,
  ].join('\n');

  const handleCopy = () => {
    navigator.clipboard.writeText(envContent);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const handleDownload = () => {
    const blob = new Blob([envContent], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '.env';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-fade-in">
      <div className="w-full max-w-lg bg-slate-900 border border-slate-800 rounded-3xl shadow-2xl overflow-hidden p-6 space-y-5">
        <div className="flex items-center justify-between pb-3 border-b border-slate-800">
          <div className="flex items-center space-x-2.5">
            <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-center text-emerald-400">
              <FileText className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">Генератор конфигурации .env для Ноды</h3>
              <p className="text-xs text-slate-400">Создание файла окружения удаленного агента</p>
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

        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-300">URL Управляющего Сервера (Hub URL)</label>
            <input
              type="text"
              value={hubUrl}
              onChange={(e) => setHubUrl(e.target.value)}
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono focus:outline-none focus:border-amber-500"
              placeholder="http://203.0.113.10:3000"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300">Идентификатор Ноды (Node ID)</label>
              <input
                type="text"
                value={nodeId}
                onChange={(e) => setNodeId(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono focus:outline-none focus:border-amber-500"
                placeholder="node-01"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-semibold text-slate-300">Порт агента ноды</label>
              <input
                type="text"
                value={nodePort}
                onChange={(e) => setNodePort(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white font-mono focus:outline-none focus:border-amber-500"
                placeholder="19845"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-slate-300">Секретный токен регистрации (Token)</label>
            <input
              type="text"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-emerald-300 font-mono focus:outline-none focus:border-amber-500"
              placeholder="Вставьте сгенерированный токен ноды"
            />
          </div>

          <div className="space-y-1.5 pt-1">
            <label className="text-xs font-semibold text-slate-400">Предпросмотр файла .env:</label>
            <pre className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-[11px] font-mono text-amber-300 overflow-x-auto select-all max-h-36">
              {envContent}
            </pre>
          </div>
        </div>

        <div className="flex items-center justify-between pt-2">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition-colors cursor-pointer"
          >
            Закрыть
          </button>

          <div className="flex items-center space-x-2.5">
            <button
              type="button"
              onClick={handleCopy}
              className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold transition-all flex items-center space-x-1.5 cursor-pointer border border-slate-700"
            >
              {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4 text-slate-400" />}
              <span>{copied ? 'Скопировано' : 'Копировать .env'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-xs font-extrabold transition-all flex items-center space-x-1.5 cursor-pointer shadow-lg shadow-amber-500/20"
            >
              <Download className="w-4 h-4" />
              <span>Скачать .env файл</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
