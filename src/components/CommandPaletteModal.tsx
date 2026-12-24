import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  Server,
  Users,
  Database,
  Terminal,
  Compass,
  X,
  Ban,
  UserX,
  Info,
  Mail,
  Send,
  Sparkles,
} from 'lucide-react';
import type { ArmaServer, Player, PlayerDossier } from '../types/arma';
import type { TeamQuickTemplates } from '../services/teamTemplatesService';
import { searchPlayerDossiersInMySQL } from '../services/armaDb';

export interface CommandPaletteModalProps {
  open: boolean;
  onClose: () => void;
  servers: ArmaServer[];
  currentServer: ArmaServer | null;
  activePlayers: Player[];
  quickTemplates: TeamQuickTemplates;
  onSelectServer: (serverId: string) => void;
  onNavigateTab: (tabId: string) => void;
  onOpenPlayerInfo: (player: Player) => void;
  onOpenPlayerDm: (player: Player) => void;
  onOpenPlayerKick: (player: Player) => void;
  onOpenPlayerBan: (player: Player) => void;
  onOpenDossier: (dossier: PlayerDossier) => void;
  onSendQuickChat: (text: string) => void;
  onExecuteRcon: (cmd: string) => void;
}

const NAV_ITEMS = [
  { id: 'chat', label: 'Игроки и Чат', keywords: 'игроки чат онлайн dashboard' },
  { id: 'stats', label: 'Статистика серверов', keywords: 'статистика графики онлайн fps' },
  { id: 'admin_chat', label: 'Чат админов и Смена', keywords: 'чат админы команда жалобы смена' },
  { id: 'dossiers', label: 'База и Досье игроков', keywords: 'база досье guid ip поиск' },
  { id: 'schedule', label: 'Автосообщения и Планировщик', keywords: 'автосообщения расписание задачи' },
  { id: 'comments', label: 'Заметки по игрокам', keywords: 'заметки комментарии' },
  { id: 'bans', label: 'Реестр банов', keywords: 'баны разбан наказания' },
  { id: 'forbidden_nicks', label: 'BattlEye модерация', keywords: 'модерация правила антимат антифлуд vip' },
  { id: 'master', label: 'Мастер-Админ и Вебхуки', keywords: 'мастер админ вебхуки discord telegram вк vk обновления' },
];

const QUICK_RCON_CMDS = [
  { cmd: 'players', label: 'RCON: players (список игроков)' },
  { cmd: 'bans', label: 'RCON: bans (список банов)' },
  { cmd: '#missions', label: 'RCON: #missions (смена миссии)' },
  { cmd: '#restart', label: 'RCON: #restart (перезапуск миссии)' },
  { cmd: '#lock', label: 'RCON: #lock (закрыть сервер)' },
  { cmd: '#unlock', label: 'RCON: #unlock (открыть сервер)' },
];

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  open,
  onClose,
  servers,
  currentServer,
  activePlayers,
  quickTemplates,
  onSelectServer,
  onNavigateTab,
  onOpenPlayerInfo,
  onOpenPlayerDm,
  onOpenPlayerKick,
  onOpenPlayerBan,
  onOpenDossier,
  onSendQuickChat,
  onExecuteRcon,
}) => {
  const [query, setQuery] = useState('');
  const [dbDossiers, setDbDossiers] = useState<PlayerDossier[]>([]);
  const [dbLoading, setDbLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setDbDossiers([]);
      setTimeout(() => inputRef.current?.focus(), 40);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (q.length < 2) {
      setDbDossiers([]);
      return;
    }
    const timer = setTimeout(async () => {
      setDbLoading(true);
      try {
        const res = await searchPlayerDossiersInMySQL({
          query: q,
          timeRange: 'all',
          sortBy: 'lastSeen',
          limit: 8,
          offset: 0,
        });
        setDbDossiers(Array.isArray(res?.dossiers) ? res.dossiers : []);
      } catch {
        setDbDossiers([]);
      } finally {
        setDbLoading(false);
      }
    }, 220);
    return () => clearTimeout(timer);
  }, [open, query]);

  const q = query.trim().toLowerCase();

  const matchedServers = useMemo(() => {
    if (!q) return servers.slice(0, 6);
    return servers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        String(s.currentMap || '').toLowerCase().includes(q) ||
        String(s.ip || '').includes(q)
    );
  }, [servers, q]);

  const matchedPlayers = useMemo(() => {
    if (!q) return activePlayers.slice(0, 5);
    return activePlayers
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          String(p.guid || '').toLowerCase().includes(q) ||
          String(p.ipAddress || '').includes(q) ||
          String(p.slotId) === q
      )
      .slice(0, 8);
  }, [activePlayers, q]);

  const matchedNav = useMemo(() => {
    if (!q) return NAV_ITEMS.slice(0, 5);
    return NAV_ITEMS.filter(
      (n) => n.label.toLowerCase().includes(q) || n.keywords.includes(q)
    );
  }, [q]);

  const matchedReplies = useMemo(() => {
    const all = quickTemplates?.chatReplies || [];
    if (!q) return all.slice(0, 4);
    return all.filter(
      (r) => r.label.toLowerCase().includes(q) || r.text.toLowerCase().includes(q)
    );
  }, [quickTemplates, q]);

  const matchedRcon = useMemo(() => {
    if (!q) return QUICK_RCON_CMDS.slice(0, 4);
    return QUICK_RCON_CMDS.filter(
      (r) => r.cmd.toLowerCase().includes(q) || r.label.toLowerCase().includes(q)
    );
  }, [q]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[120] bg-black/75 backdrop-blur-sm flex items-start justify-center p-3 sm:pt-16"
      onClick={onClose}
    >
      <div
        className="arma-glass-surface arma-tab-stage w-full max-w-2xl rounded-2xl bg-slate-900/95 border border-amber-500/40 shadow-2xl overflow-hidden flex flex-col max-h-[82vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Search Input */}
        <div className="flex items-center gap-2.5 px-4 py-3 border-b border-slate-800 bg-slate-950/70">
          <Search className="w-4 h-4 text-amber-400 shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Быстрый поиск: игрок, GUID, IP, сервер, раздел, RCON-команда или шаблон..."
            className="flex-1 bg-transparent text-sm text-white placeholder-slate-500 focus:outline-none"
          />
          <span className="hidden sm:inline px-2 py-0.5 rounded bg-slate-800 border border-slate-700 text-[10px] font-mono text-slate-400">
            ESC
          </span>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Results */}
        <div className="overflow-y-auto p-3 space-y-4 text-xs">
          {/* Online Players */}
          {matchedPlayers.length > 0 && (
            <div className="space-y-1.5">
              <div className="px-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-emerald-400" />
                <span>Игроки онлайн ({currentServer?.name || 'сервер'})</span>
              </div>
              {matchedPlayers.map((p) => (
                <div
                  key={`${p.slotId}-${p.guid || p.name}`}
                  className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-950/80 border border-slate-800 hover:border-amber-500/40"
                >
                  <div className="min-w-0">
                    <div className="font-bold text-white truncate">
                      <span className="text-amber-400 font-mono mr-1.5">#{p.slotId}</span>
                      {p.name}
                    </div>
                    <div className="text-[10px] font-mono text-slate-400 truncate">
                      {p.ipAddress} • {p.guid?.slice(0, 16) || '—'}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        onOpenPlayerInfo(p);
                        onClose();
                      }}
                      className="px-2 py-1 rounded-lg bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 font-bold hover:bg-indigo-500/30 cursor-pointer flex items-center gap-1"
                    >
                      <Info className="w-3 h-3" />
                      <span>Инфо</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onOpenPlayerDm(p);
                        onClose();
                      }}
                      className="p-1.5 rounded-lg bg-sky-500/20 text-sky-300 border border-sky-500/30 hover:bg-sky-500/30 cursor-pointer"
                      title="ЛС"
                    >
                      <Mail className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onOpenPlayerKick(p);
                        onClose();
                      }}
                      className="p-1.5 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/30 hover:bg-amber-500/30 cursor-pointer"
                      title="Кик"
                    >
                      <UserX className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onOpenPlayerBan(p);
                        onClose();
                      }}
                      className="p-1.5 rounded-lg bg-rose-500/20 text-rose-300 border border-rose-500/30 hover:bg-rose-500/30 cursor-pointer"
                      title="Бан"
                    >
                      <Ban className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Live DB Dossier Search */}
          {q.length >= 2 && (
            <div className="space-y-1.5">
              <div className="px-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-amber-400" />
                <span>База Досье (MariaDB){dbLoading ? ' • поиск...' : ''}</span>
              </div>
              {dbDossiers.length === 0 && !dbLoading ? (
                <div className="px-3 py-2 rounded-xl bg-slate-950/60 border border-slate-800/80 text-slate-500">
                  В базе досье совпадений по «{query.trim()}» не найдено.
                </div>
              ) : (
                dbDossiers.map((d) => (
                  <button
                    key={d.playerGuid || d.id}
                    type="button"
                    onClick={() => {
                      onOpenDossier(d);
                      onClose();
                    }}
                    className="w-full text-left flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-slate-950/80 border border-slate-800 hover:border-amber-500/50 cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-white truncate">{d.currentNickname}</div>
                      <div className="text-[10px] font-mono text-slate-400 truncate">
                        {d.playerGuid} • {d.lastIp || '—'}
                      </div>
                    </div>
                    <span className="px-2 py-0.5 rounded bg-slate-800 text-amber-300 font-mono text-[10px] shrink-0">
                      Банов: {d.totalBans || 0}
                    </span>
                  </button>
                ))
              )}
            </div>
          )}

          {/* Servers */}
          {matchedServers.length > 0 && (
            <div className="space-y-1.5">
              <div className="px-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <Server className="w-3.5 h-3.5 text-sky-400" />
                <span>Переключить сервер</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {matchedServers.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      onSelectServer(s.id);
                      onClose();
                    }}
                    className={`flex items-center justify-between gap-2 px-3 py-2 rounded-xl border text-left cursor-pointer ${
                      currentServer?.id === s.id
                        ? 'bg-amber-500/15 border-amber-500/50 text-amber-200'
                        : 'bg-slate-950/80 border-slate-800 text-slate-200 hover:border-slate-700'
                    }`}
                  >
                    <span className="font-bold truncate">{s.name}</span>
                    <span className="font-mono text-[10px] text-slate-400 shrink-0">
                      {s.playersOnline || 0}/{s.maxPlayers || 64}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Quick Chat Replies & RCON */}
          {(matchedReplies.length > 0 || matchedRcon.length > 0) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {matchedReplies.length > 0 && (
                <div className="space-y-1.5">
                  <div className="px-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                    <span>Быстрые ответы в чат</span>
                  </div>
                  {matchedReplies.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      onClick={() => {
                        onSendQuickChat(r.text);
                        onClose();
                      }}
                      className="w-full text-left px-3 py-1.5 rounded-xl bg-slate-950/80 border border-slate-800 hover:border-amber-500/40 flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span className="text-slate-200 font-semibold truncate">{r.label}</span>
                      <Send className="w-3 h-3 text-amber-400 shrink-0" />
                    </button>
                  ))}
                </div>
              )}

              {matchedRcon.length > 0 && (
                <div className="space-y-1.5">
                  <div className="px-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                    <Terminal className="w-3.5 h-3.5 text-indigo-400" />
                    <span>RCON-команды</span>
                  </div>
                  {matchedRcon.map((r) => (
                    <button
                      key={r.cmd}
                      type="button"
                      onClick={() => {
                        onExecuteRcon(r.cmd);
                        onClose();
                      }}
                      className="w-full text-left px-3 py-1.5 rounded-xl bg-slate-950/80 border border-slate-800 hover:border-indigo-500/40 font-mono text-[11px] text-indigo-300 cursor-pointer truncate"
                    >
                      {r.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Navigation */}
          {matchedNav.length > 0 && (
            <div className="space-y-1.5">
              <div className="px-1 text-[10px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <Compass className="w-3.5 h-3.5 text-purple-400" />
                <span>Переход в раздел</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {matchedNav.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => {
                      onNavigateTab(n.id);
                      onClose();
                    }}
                    className="px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 hover:border-purple-500/50 text-slate-200 font-bold cursor-pointer"
                  >
                    {n.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
