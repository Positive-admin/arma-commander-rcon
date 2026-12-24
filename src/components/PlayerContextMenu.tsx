import React, { useEffect } from 'react';
import {
  Info,
  Mail,
  AlertTriangle,
  UserX,
  Ban,
  Globe,
  Copy,
  FileText,
} from 'lucide-react';
import type { Player } from '../types/arma';

export interface PlayerContextMenuState {
  x: number;
  y: number;
  player: Player;
}

export const PlayerContextMenu: React.FC<{
  state: PlayerContextMenuState | null;
  onClose: () => void;
  onOpenDossier: (player: Player) => void;
  onOpenDm: (player: Player) => void;
  onIssueWarning: (player: Player) => void;
  onKick: (player: Player) => void;
  onBan: (player: Player) => void;
  onGlobalBan: (player: Player) => void;
  onCopyGuid: (player: Player) => void;
  onCopyIp: (player: Player) => void;
  onCopyCaseFile: (player: Player) => void;
}> = ({
  state,
  onClose,
  onOpenDossier,
  onOpenDm,
  onIssueWarning,
  onKick,
  onBan,
  onGlobalBan,
  onCopyGuid,
  onCopyIp,
  onCopyCaseFile,
}) => {
  useEffect(() => {
    if (!state) return;
    const close = () => onClose();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [state, onClose]);

  if (!state) return null;

  const { player } = state;
  const clampedX = Math.min(state.x, (typeof window !== 'undefined' ? window.innerWidth : 1280) - 245);
  const clampedY = Math.min(state.y, (typeof window !== 'undefined' ? window.innerHeight : 800) - 340);

  return (
    <div
      style={{ left: Math.max(8, clampedX), top: Math.max(8, clampedY) }}
      onClick={(e) => e.stopPropagation()}
      className="arma-glass-surface fixed z-[140] w-60 rounded-2xl bg-slate-900/95 border border-amber-500/45 shadow-2xl p-1.5 text-xs space-y-0.5"
    >
      <div className="px-2.5 py-1.5 border-b border-slate-800 mb-1">
        <div className="font-extrabold text-white truncate">
          #{player.slotId} {player.name}
        </div>
        <div className="text-[10px] font-mono text-slate-400 truncate">
          {player.ipAddress || '—'} • {player.guid?.slice(0, 14) || '—'}
        </div>
      </div>

      {[
        { label: 'Открыть досье / шторку', icon: Info, color: 'text-indigo-300', fn: () => onOpenDossier(player) },
        { label: 'Написать ЛС в игру', icon: Mail, color: 'text-sky-300', fn: () => onOpenDm(player) },
        { label: 'Устное предупреждение (1/3)', icon: AlertTriangle, color: 'text-amber-300', fn: () => onIssueWarning(player) },
        { label: 'Кикнуть с сервера', icon: UserX, color: 'text-orange-300', fn: () => onKick(player) },
        { label: 'Забанить игрока', icon: Ban, color: 'text-rose-300', fn: () => onBan(player) },
        { label: 'Глобальный бан (все серверы)', icon: Globe, color: 'text-red-400', fn: () => onGlobalBan(player) },
      ].map((item) => {
        const Icon = item.icon;
        return (
          <button
            key={item.label}
            type="button"
            onClick={() => {
              item.fn();
              onClose();
            }}
            className="w-full px-2.5 py-1.5 rounded-xl hover:bg-slate-800 flex items-center gap-2 text-left text-slate-200 font-semibold cursor-pointer"
          >
            <Icon className={`w-3.5 h-3.5 shrink-0 ${item.color}`} />
            <span className="truncate">{item.label}</span>
          </button>
        );
      })}

      <div className="border-t border-slate-800 my-1 pt-1 space-y-0.5">
        <button
          type="button"
          onClick={() => {
            onCopyCaseFile(player);
            onClose();
          }}
          className="w-full px-2.5 py-1.5 rounded-xl hover:bg-slate-800 flex items-center gap-2 text-left text-amber-200 font-bold cursor-pointer"
        >
          <FileText className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span>Скопировать кейс бана</span>
        </button>
        <div className="grid grid-cols-2 gap-1 pt-0.5">
          <button
            type="button"
            onClick={() => {
              onCopyGuid(player);
              onClose();
            }}
            className="px-2 py-1 rounded-lg bg-slate-950 hover:bg-slate-800 text-[10px] font-mono text-slate-300 flex items-center justify-center gap-1 cursor-pointer"
          >
            <Copy className="w-3 h-3" />
            <span>GUID</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onCopyIp(player);
              onClose();
            }}
            className="px-2 py-1 rounded-lg bg-slate-950 hover:bg-slate-800 text-[10px] font-mono text-slate-300 flex items-center justify-center gap-1 cursor-pointer"
          >
            <Copy className="w-3 h-3" />
            <span>IP</span>
          </button>
        </div>
      </div>
    </div>
  );
};
