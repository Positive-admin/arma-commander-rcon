import React, { useState, useRef, useEffect } from 'react';
import {
  Wand2,
  Smile,
  Copy,
  Check,
  RotateCcw,
  Sparkles,
  Info,
  ChevronDown,
  Layers,
  X,
  FileCode2,
} from 'lucide-react';
import { getLatestProjectChangelog } from '../data/projectChangelog';

interface VersionChangelogEditorProps {
  version: string;
  changelog: string;
  onChange: (newChangelog: string) => void;
  onAnnounceVersion?: (ver: string) => void;
  className?: string;
  compact?: boolean;
}

export const EMOJI_CATEGORIES = [
  {
    name: 'Популярные и маркеры',
    items: ['📌', '📍', '🚩', '🏷️', '🎯', '⭐', '💡', '📢', '✅', '❗'],
  },
  {
    name: 'Релизы и скорость',
    items: ['🚀', '⚡', '🔥', '✨', '💥', '🎉', '📦', '💎', '📈', '🏆'],
  },
  {
    name: 'Сеть, P2P и Безопасность',
    items: ['🌐', '🛡️', '🔒', '🔑', '📡', '💻', '🖥️', '🔄', '🔌', '🛰️'],
  },
  {
    name: 'ИИ, Чат и Сообщения',
    items: ['🤖', '💬', '🔔', '✉️', '📝', '🧠', '🗣️', '👥', '📬', '🎧'],
  },
  {
    name: 'Исправления и Инструменты',
    items: ['🛠️', '🐛', '🔧', '⚙️', '📊', '💾', '⏱️', '🧹', '🎨', '🔍'],
  },
];

export const QUICK_EMOJIS = ['📌', '🚀', '⚡', '🛠️', '✨', '🐛', '🛡️', '📦', '🌐', '🔔', '🎨', '🤖', '💬', '🔑', '⚙️'];

/**
 * Generates structured global changes summary for the app.
 * Reads directly from the dedicated project file: src/data/projectChangelog.ts
 */
export function generateGlobalSystemChangelog(version: string = '0.4.5'): string {
  return getLatestProjectChangelog(version);
}

export const VersionChangelogEditor: React.FC<VersionChangelogEditorProps> = ({
  version,
  changelog,
  onChange,
  onAnnounceVersion,
  className = '',
  compact = false,
}) => {
  const [showCatalog, setShowCatalog] = useState(false);
  const [customSymbolInput, setCustomSymbolInput] = useState('');
  const [copied, setCopied] = useState(false);
  const [autoBuildSuccess, setAutoBuildSuccess] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Synchronize changelog header when the version prop updates
  useEffect(() => {
    const cleanVer = (version || '').trim().replace(/^v/i, '');
    if (!cleanVer) return;

    if (!changelog || !changelog.trim()) {
      const generated = getLatestProjectChangelog(cleanVer);
      onChange(generated);
      return;
    }

    // If changelog contains header like "ВЕРСИЯ vX.X.X", keep it synchronized with the version input field!
    const headerRegex = /(📌\s*ОФИЦИАЛЬНЫЙ СПИСОК ИЗМЕНЕНИЙ\s*—\s*ВЕРСИЯ\s*v)[^\n\r]+/i;
    if (headerRegex.test(changelog)) {
      const targetHeader = `📌 ОФИЦИАЛЬНЫЙ СПИСОК ИЗМЕНЕНИЙ — ВЕРСИЯ v${cleanVer}`;
      const currentMatch = changelog.match(headerRegex);
      if (currentMatch && currentMatch[0] !== targetHeader) {
        const updated = changelog.replace(headerRegex, targetHeader);
        onChange(updated);
      }
    }
  }, [version]);

  /**
   * Inserts an emoji/symbol at the current cursor position in the textarea.
   */
  const insertSymbolAtCursor = (symbol: string) => {
    if (!symbol) return;
    const el = textareaRef.current;
    if (!el) {
      onChange((changelog || '') + symbol);
      return;
    }

    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const textBefore = el.value.substring(0, start);
    const textAfter = el.value.substring(end);

    const updated = textBefore + symbol + textAfter;
    onChange(updated);

    setTimeout(() => {
      el.focus();
      const nextPos = start + symbol.length;
      el.setSelectionRange(nextPos, nextPos);
    }, 10);
  };

  /**
   * Auto-generates global change summary from project file and sets it in changelog textarea.
   */
  const handleAutoGenerateChangelog = () => {
    const cleanVer = (version || '').trim().replace(/^v/i, '');
    const generated = getLatestProjectChangelog(cleanVer);
    onChange(generated);
    setAutoBuildSuccess(true);
    setTimeout(() => setAutoBuildSuccess(false), 3500);
  };

  const handleCopyChangelog = () => {
    if (!changelog) return;
    navigator.clipboard.writeText(changelog);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className={`space-y-3 ${className}`}>
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-[11px] font-bold text-slate-300 uppercase tracking-wider flex items-center space-x-1.5">
          <Sparkles className="w-3.5 h-3.5 text-amber-400" />
          <span>Инструмент написания версий & Значки</span>
        </label>

        <div className="flex items-center space-x-2">
          <button
            type="button"
            onClick={handleAutoGenerateChangelog}
            className="px-3 py-1.5 bg-gradient-to-r from-amber-500/20 to-indigo-500/20 hover:from-amber-500/30 hover:to-indigo-500/30 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-bold transition-all flex items-center space-x-1.5 cursor-pointer shadow-sm hover:scale-[1.02] active:scale-[0.98]"
            title="Автоматически загрузить краткий список изменений из файла проекта src/data/projectChangelog.ts"
          >
            <Wand2 className="w-3.5 h-3.5 text-amber-400 animate-pulse" />
            <span>✨ Авто-сборка изменений</span>
          </button>

          <button
            type="button"
            onClick={handleCopyChangelog}
            disabled={!changelog}
            className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 rounded-xl text-xs font-semibold transition-all flex items-center space-x-1 cursor-pointer disabled:opacity-40"
            title="Скопировать список изменений в буфер"
          >
            {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Скопировано' : 'Копия'}</span>
          </button>
        </div>
      </div>

      {/* Auto-build success feedback badge */}
      {autoBuildSuccess && (
        <div className="px-3 py-1.5 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-xs flex items-center space-x-2 animate-fadeIn">
          <Check className="w-4 h-4 text-emerald-400 shrink-0" />
          <span className="font-semibold">
            Список изменений успешно загружен из файла проекта: <code className="text-amber-300 bg-black/40 px-1 py-0.5 rounded text-[11px]">src/data/projectChangelog.ts</code>
          </span>
        </div>
      )}

      {/* Emoji Bar */}
      <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-2.5 space-y-2">
        <div className="flex items-center justify-between text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
          <span className="flex items-center space-x-1">
            <span>Быстрые значки (нажмите для вставки 📌):</span>
          </span>
          <button
            type="button"
            onClick={() => setShowCatalog(!showCatalog)}
            className="text-indigo-400 hover:text-indigo-300 transition-colors flex items-center space-x-1 cursor-pointer normal-case"
          >
            <Smile className="w-3.5 h-3.5" />
            <span>{showCatalog ? 'Скрыть каталог' : 'Все значки…'}</span>
            <ChevronDown className={`w-3 h-3 transition-transform ${showCatalog ? 'rotate-180' : ''}`} />
          </button>
        </div>

        {/* Quick Emoji Pills */}
        <div className="flex flex-wrap items-center gap-1.5">
          {QUICK_EMOJIS.map((emoji, idx) => (
            <button
              key={idx}
              type="button"
              onClick={() => insertSymbolAtCursor(emoji)}
              className="w-8 h-8 rounded-xl bg-slate-900 hover:bg-indigo-600/30 border border-slate-800 hover:border-indigo-500/50 text-base flex items-center justify-center transition-all cursor-pointer hover:scale-110 active:scale-95 shadow-sm"
              title={`Вставить значок ${emoji}`}
            >
              {emoji}
            </button>
          ))}
        </div>

        {/* Custom Input & Expanded Catalog Modal */}
        {showCatalog && (
          <div className="pt-2 border-t border-slate-800/80 space-y-3 animate-fadeIn">
            {/* Custom Emoji / Symbol text input */}
            <div className="flex items-center space-x-2">
              <input
                type="text"
                value={customSymbolInput}
                onChange={(e) => setCustomSymbolInput(e.target.value)}
                placeholder="Вставить свой значок (например: 📌, 🏆, 🎖️)..."
                className="flex-1 bg-slate-900 border border-slate-800 rounded-xl px-3 py-1.5 text-xs text-white placeholder-slate-500 outline-none focus:border-indigo-500 transition-all font-mono"
              />
              <button
                type="button"
                onClick={() => {
                  if (customSymbolInput.trim()) {
                    insertSymbolAtCursor(customSymbolInput.trim());
                    setCustomSymbolInput('');
                  }
                }}
                className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white font-bold rounded-xl text-xs transition-all cursor-pointer shadow"
              >
                Вставить
              </button>
            </div>

            {/* Categorized Emojis Grid */}
            <div className="space-y-2.5 max-h-48 overflow-y-auto custom-scrollbar pr-1">
              {EMOJI_CATEGORIES.map((cat, cIdx) => (
                <div key={cIdx} className="space-y-1">
                  <div className="text-[10px] font-bold text-slate-500 uppercase">{cat.name}</div>
                  <div className="flex flex-wrap gap-1">
                    {cat.items.map((item, iIdx) => (
                      <button
                        key={iIdx}
                        type="button"
                        onClick={() => insertSymbolAtCursor(item)}
                        className="w-7 h-7 rounded-lg bg-slate-900 hover:bg-indigo-600/40 border border-slate-800 hover:border-indigo-500 text-sm flex items-center justify-center transition-all cursor-pointer hover:scale-105"
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Main Textarea for Release Notes */}
      <div className="relative">
        <textarea
          ref={textareaRef}
          value={changelog || ''}
          onChange={(e) => onChange(e.target.value)}
          placeholder={`Опишите, что нового в этой версии...
📌 Например:
• 📌 Внедрена P2P Mesh сеть
• 🚀 Оптимизирована производительность
• 🐛 Исправлены баги`}
          className={`w-full ${
            compact ? 'h-36 text-xs' : 'h-52 text-sm'
          } bg-slate-950 border border-slate-800 rounded-2xl px-4 py-3 text-slate-200 focus:border-indigo-500 outline-none transition-all resize-none font-sans leading-relaxed custom-scrollbar`}
        />

        <div className="absolute bottom-2.5 right-3 text-[10px] text-slate-500 font-mono pointer-events-none">
          Символов: {(changelog || '').length}
        </div>
      </div>
    </div>
  );
};
