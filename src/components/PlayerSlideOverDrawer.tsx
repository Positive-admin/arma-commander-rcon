import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  Eye,
  AlertTriangle,
  FileText,
  Mail,
  UserX,
  Ban,
  Globe,
  Maximize2,
  Copy,
  Shield,
  Send,
} from 'lucide-react';
import type {
  BanRecord,
  ChatMessage,
  Player,
  PlayerComment,
  PlayerDossier,
} from '../types/arma';
import {
  updateAdminPresence,
  computePlayerReputation,
  buildBanCaseFileText,
  issuePlayerWarning,
  type AdminPresenceEntry,
  type PlayerWarningRecord,
} from '../services/teamOpsService';
import { formatMoscowDateTime } from '../utils/moscowTime';

export const PlayerSlideOverDrawer: React.FC<{
  player: Player | null;
  currentAdminId: string;
  serverId?: string;
  serverName?: string;
  bans: BanRecord[];
  dossiers: PlayerDossier[];
  comments: PlayerComment[];
  warnings: PlayerWarningRecord[];
  chatLogs: ChatMessage[];
  onClose: () => void;
  onOpenFullModal: (player: Player) => void;
  onOpenDm: (player: Player) => void;
  onKick: (player: Player) => void;
  onBan: (player: Player) => void;
  onGlobalBan: (player: Player) => void;
  onWarningsUpdated: (next: PlayerWarningRecord[]) => void;
  onShowToast: (msg: string) => void;
}> = ({
  player,
  currentAdminId,
  serverId,
  serverName,
  bans,
  dossiers,
  comments,
  warnings,
  chatLogs,
  onClose,
  onOpenFullModal,
  onOpenDm,
  onKick,
  onBan,
  onGlobalBan,
  onWarningsUpdated,
  onShowToast,
}) => {
  const [otherViewers, setOtherViewers] = useState<AdminPresenceEntry[]>([]);
  const [warnReason, setWarnReason] = useState('');
  const [sendingWarn, setSendingWarn] = useState(false);

  // Report presence for Anti-Collision while this player drawer is open
  useEffect(() => {
    if (!player) return;
    let alive = true;
    const ping = async () => {
      const list = await updateAdminPresence(player.guid || '', player.name, 'viewing');
      if (!alive) return;
      const others = list.filter(
        (p) =>
          p.adminId !== currentAdminId &&
          ((player.guid && p.targetGuid.toLowerCase() === player.guid.toLowerCase()) ||
            p.targetName.toLowerCase() === player.name.toLowerCase())
      );
      setOtherViewers(others);
    };
    void ping();
    const timer = setInterval(() => void ping(), 15_000);
    return () => {
      alive = false;
      clearInterval(timer);
      void updateAdminPresence('', '', 'idle');
    };
  }, [player?.guid, player?.name, currentAdminId]);

  const dossier = useMemo(() => {
    if (!player) return null;
    const g = String(player.guid || '').toLowerCase();
    return dossiers.find((d) => g && String(d.playerGuid || '').toLowerCase() === g) || null;
  }, [player, dossiers]);

  const reputation = useMemo(() => {
    if (!player) return null;
    return computePlayerReputation(player, bans, warnings, comments, dossier);
  }, [player, bans, warnings, comments, dossier]);

  const recentChats = useMemo(() => {
    if (!player) return [];
    const g = String(player.guid || '').toLowerCase();
    const n = player.name.toLowerCase();
    return chatLogs
      .filter(
        (m) =>
          (g && String(m.senderGuid || '').toLowerCase() === g) ||
          String(m.senderName || '').toLowerCase() === n
      )
      .slice(0, 8);
  }, [player, chatLogs]);

  const playerWarnings = useMemo(() => {
    if (!player) return [];
    const g = String(player.guid || '').toLowerCase();
    const n = player.name.toLowerCase();
    return warnings.filter(
      (w) =>
        (g && w.playerGuid.toLowerCase() === g) ||
        w.playerName.toLowerCase() === n
    );
  }, [player, warnings]);

  if (!player) return null;

  const handleCopyCase = () => {
    const txt = buildBanCaseFileText({
      player,
      serverName,
      bans,
      warnings,
      comments,
      chatLogs,
    });
    navigator.clipboard?.writeText(txt);
    onShowToast(`Кейс игрока «${player.name}» скопирован в буфер обмена`);
  };

  const handleIssueWarn = async () => {
    const r = warnReason.trim() || 'Устное предупреждение от администратора: соблюдайте правила!';
    setSendingWarn(true);
    try {
      const res = await issuePlayerWarning({
        playerGuid: player.guid || '',
        playerName: player.name,
        serverId,
        serverName,
        slotId: player.slotId,
        reason: r,
      });
      if (res.success) {
        onWarningsUpdated(res.items);
        setWarnReason('');
        onShowToast(
          `Предупреждение (${res.playerWarningCount}/3) отправлено игроку ${player.name}`
        );
      } else {
        onShowToast('Не удалось выдать предупреждение');
      }
    } finally {
      setSendingWarn(false);
    }
  };

  return (
    <div className="fixed inset-y-0 right-0 z-[95] w-full max-w-[430px] pointer-events-auto flex flex-col arma-glass-surface bg-slate-900/95 border-l border-amber-500/40 shadow-2xl animate-in slide-in-from-right duration-200">
      {/* Header */}
      <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between gap-2 bg-slate-950/75">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-mono font-extrabold text-amber-400">#{player.slotId}</span>
            <h3 className="text-sm font-extrabold text-white truncate">{player.name}</h3>
          </div>
          <div className="text-[10px] font-mono text-slate-400 truncate mt-0.5">
            {player.ipAddress || '—'} • {player.guid || 'GUID не указан'}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => onOpenFullModal(player)}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-amber-300 cursor-pointer"
            title="Открыть полное окно досье"
          >
            <Maximize2 className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Anti-Collision Banner */}
      {otherViewers.length > 0 && (
        <div className="px-4 py-2 bg-amber-500/20 border-b border-amber-500/40 text-amber-200 text-xs font-bold flex items-center gap-2 animate-pulse">
          <Eye className="w-4 h-4 text-amber-300 shrink-0" />
          <span>
            Сейчас также просматривает:{' '}
            {otherViewers.map((v) => v.adminNickname).join(', ')}
          </span>
        </div>
      )}

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-3.5 text-xs">
        {/* Reputation / Karma Card */}
        {reputation && (
          <div className="p-3 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-bold text-white flex items-center gap-1.5">
                <Shield className="w-3.5 h-3.5 text-amber-400" />
                <span>Репутация игрока</span>
              </span>
              <span className={`px-2 py-0.5 rounded-lg border text-[10px] font-extrabold ${reputation.colorClass}`}>
                {reputation.score}/100 • {reputation.label}
              </span>
            </div>
            <div className="h-2 rounded-full bg-slate-900 overflow-hidden">
              <div
                className={`h-full rounded-full ${
                  reputation.score >= 80
                    ? 'bg-emerald-500'
                    : reputation.score >= 50
                    ? 'bg-amber-500'
                    : 'bg-rose-500'
                }`}
                style={{ width: `${reputation.score}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono">
              <span>Банов: <strong className="text-rose-300">{reputation.banCount}</strong></span>
              <span>Предупр.: <strong className="text-amber-300">{reputation.warningCount}/3</strong></span>
              <span>Пинг: <strong className="text-emerald-300">{player.ping || 0} мс</strong></span>
            </div>
          </div>
        )}

        {/* Quick Actions Grid */}
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => onOpenDm(player)}
            className="py-2 px-3 rounded-xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/35 text-sky-300 font-bold flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Mail className="w-3.5 h-3.5" />
            <span>ЛС игроку</span>
          </button>
          <button
            type="button"
            onClick={handleCopyCase}
            className="py-2 px-3 rounded-xl bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/35 text-indigo-300 font-bold flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Скопировать кейс</span>
          </button>
          <button
            type="button"
            onClick={() => onKick(player)}
            className="py-2 px-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-amber-300 font-bold flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <UserX className="w-3.5 h-3.5" />
            <span>Кикнуть</span>
          </button>
          <button
            type="button"
            onClick={() => onBan(player)}
            className="py-2 px-3 rounded-xl bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/45 text-rose-200 font-bold flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Ban className="w-3.5 h-3.5" />
            <span>Забанить</span>
          </button>
          <button
            type="button"
            onClick={() => onGlobalBan(player)}
            className="col-span-2 py-2 px-3 rounded-xl bg-red-600/25 hover:bg-red-600/35 border border-red-500/50 text-red-200 font-extrabold flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Globe className="w-3.5 h-3.5" />
            <span>Глобальный бан на все активные серверы</span>
          </button>
        </div>

        {/* Issue Verbal Warning (1/3) */}
        <div className="p-3 rounded-2xl bg-slate-950/80 border border-amber-500/30 space-y-2">
          <div className="font-bold text-amber-300 flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>Устное предупреждение в игру ({playerWarnings.length}/3)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={warnReason}
              onChange={(e) => setWarnReason(e.target.value)}
              placeholder="Причина предупреждения (отправится в ЛС)..."
              className="flex-1 px-2.5 py-1.5 rounded-xl bg-slate-900 border border-slate-800 text-xs text-white"
            />
            <button
              type="button"
              disabled={sendingWarn}
              onClick={() => void handleIssueWarn()}
              className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <Send className="w-3 h-3" />
              <span>Выдать</span>
            </button>
          </div>
          {playerWarnings.length > 0 && (
            <div className="space-y-1 max-h-24 overflow-y-auto pt-1">
              {playerWarnings.slice(0, 4).map((w) => (
                <div key={w.id} className="text-[11px] text-slate-300 bg-slate-900/80 rounded-lg px-2 py-1">
                  <span className="text-amber-300 font-bold">{w.issuedBy}:</span> {w.reason}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Copy GUID / IP */}
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => {
              navigator.clipboard?.writeText(player.guid || '');
              onShowToast('GUID скопирован');
            }}
            className="py-1.5 px-2.5 rounded-xl bg-slate-950 border border-slate-800 hover:border-slate-700 text-slate-300 font-mono text-[10px] flex items-center justify-center gap-1 cursor-pointer"
          >
            <Copy className="w-3 h-3" />
            <span>Копировать GUID</span>
          </button>
          <button
            type="button"
            onClick={() => {
              navigator.clipboard?.writeText(player.ipAddress || '');
              onShowToast('IP скопирован');
            }}
            className="py-1.5 px-2.5 rounded-xl bg-slate-950 border border-slate-800 hover:border-slate-700 text-slate-300 font-mono text-[10px] flex items-center justify-center gap-1 cursor-pointer"
          >
            <Copy className="w-3 h-3" />
            <span>Копировать IP</span>
          </button>
        </div>

        {/* Recent Chat Messages of this Player */}
        <div className="p-3 rounded-2xl bg-slate-950/80 border border-slate-800 space-y-2">
          <div className="font-bold text-slate-200">Последние сообщения игрока ({recentChats.length})</div>
          {recentChats.length === 0 ? (
            <div className="text-[11px] text-slate-500">В текущей ленте сообщений игрока нет.</div>
          ) : (
            <div className="space-y-1.5 max-h-48 overflow-y-auto">
              {recentChats.map((m) => (
                <div key={m.id} className="p-2 rounded-xl bg-slate-900 border border-slate-800 text-[11px]">
                  <div className="flex justify-between text-[9px] text-slate-500 font-mono mb-0.5">
                    <span className="uppercase text-sky-400">{m.channel}</span>
                    <span>{formatMoscowDateTime(Number(m.timestamp) || Date.now())}</span>
                  </div>
                  <div className="text-slate-200 break-words">{m.message}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
