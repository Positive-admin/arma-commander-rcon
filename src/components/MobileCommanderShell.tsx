import React, { useMemo, useState } from 'react';
import {
  Server,
  Users,
  MessageSquare,
  ShieldAlert,
  Menu,
  RefreshCw,
  Send,
  Search,
  LogOut,
  Monitor,
  Copy,
  Check,
  Terminal,
  Shield,
  Clock,
  FileText,
  BarChart3,
  Crown,
  Settings,
  Ban,
  UserX,
  Mail,
  Info,
} from 'lucide-react';
import type {
  ArmaServer,
  Player,
  ChatMessage,
  BanRecord,
  PlayerDossier,
  AdminAccount,
} from '../types/arma';
import { formatMoscowChatMessageTime } from '../utils/moscowTime';

export type MobileTabId = 'servers' | 'players' | 'chat' | 'bans_dossiers' | 'more';

export interface MobileCommanderShellProps {
  currentUser: AdminAccount;
  servers: ArmaServer[];
  currentServer: ArmaServer | null;
  activePlayers: Player[];
  chatLogs: ChatMessage[];
  bans: BanRecord[];
  dossiers: PlayerDossier[];
  isRefreshing: boolean;
  isMasterAdmin: boolean;
  getServerOnlineCount: (srv: ArmaServer) => number;
  getPlayerBanCount: (player: Player) => number;
  onSelectServer: (serverId: string) => void;
  onRefreshAll: () => void;
  onOpenPlayerInfo: (player: Player) => void;
  onOpenPlayerDm: (player: Player) => void;
  onOpenPlayerKick: (player: Player) => void;
  onOpenPlayerBan: (player: Player) => void;
  onSendChatOrRcon: (server: ArmaServer, text: string, isRawCommand: boolean) => Promise<void>;
  onUnbanRecord: (ban: BanRecord) => void;
  onOpenDossierByGuid: (dossier: PlayerDossier) => void;
  onJumpToDesktopTab: (tab: string) => void;
  onSwitchToDesktopView: () => void;
  onLogout: () => void;
}

export const MobileCommanderShell: React.FC<MobileCommanderShellProps> = ({
  currentUser,
  servers,
  currentServer,
  activePlayers,
  chatLogs,
  bans,
  dossiers,
  isRefreshing,
  isMasterAdmin,
  getServerOnlineCount,
  getPlayerBanCount,
  onSelectServer,
  onRefreshAll,
  onOpenPlayerInfo,
  onOpenPlayerDm,
  onOpenPlayerKick,
  onOpenPlayerBan,
  onSendChatOrRcon,
  onUnbanRecord,
  onOpenDossierByGuid,
  onJumpToDesktopTab,
  onSwitchToDesktopView,
  onLogout,
}) => {
  const [tab, setTab] = useState<MobileTabId>('servers');
  const [playerQuery, setPlayerQuery] = useState('');
  const [chatServerFilter, setChatServerFilter] = useState<string>('active');
  const [chatInput, setChatInput] = useState('');
  const [chatMode, setChatMode] = useState<'say' | 'rcon'>('say');
  const [isSendingChat, setIsSendingChat] = useState(false);
  const [banSubTab, setBanSubTab] = useState<'bans' | 'dossiers'>('bans');
  const [banSearch, setBanSearch] = useState('');
  const [copiedKey, setCopiedKey] = useState<string>('');

  const totalOnline = useMemo(
    () => servers.reduce((acc, s) => acc + (s.enabled === false ? 0 : getServerOnlineCount(s)), 0),
    [servers, getServerOnlineCount]
  );

  const filteredPlayers = useMemo(() => {
    const q = playerQuery.trim().toLowerCase();
    if (!q) return activePlayers;
    return activePlayers.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.guid || '').toLowerCase().includes(q) ||
        (p.ipAddress || '').toLowerCase().includes(q)
    );
  }, [activePlayers, playerQuery]);

  const filteredChats = useMemo(() => {
    const targetId = chatServerFilter === 'active' ? currentServer?.id : chatServerFilter;
    const list =
      targetId && targetId !== 'all'
        ? chatLogs.filter((c) => c.serverId === targetId)
        : chatLogs;
    return list.slice(0, 120);
  }, [chatLogs, chatServerFilter, currentServer?.id]);

  const filteredBans = useMemo(() => {
    const q = banSearch.trim().toLowerCase();
    const activeOnly = bans.filter((b) => b.active !== false);
    if (!q) return activeOnly.slice(0, 80);
    return activeOnly
      .filter(
        (b) =>
          (b.playerName || '').toLowerCase().includes(q) ||
          (b.targetGuid || '').toLowerCase().includes(q) ||
          (b.targetIp || '').toLowerCase().includes(q) ||
          (b.reason || '').toLowerCase().includes(q)
      )
      .slice(0, 80);
  }, [bans, banSearch]);

  const filteredDossiers = useMemo(() => {
    const q = banSearch.trim().toLowerCase();
    if (!q) return dossiers.slice(0, 80);
    return dossiers
      .filter(
        (d) =>
          (d.currentNickname || '').toLowerCase().includes(q) ||
          (d.playerGuid || '').toLowerCase().includes(q) ||
          (d.lastIp || '').toLowerCase().includes(q) ||
          (d.allNicknames || []).some((n) => String(n).toLowerCase().includes(q))
      )
      .slice(0, 80);
  }, [dossiers, banSearch]);

  const copyText = (key: string, val: string) => {
    try {
      navigator.clipboard?.writeText(val);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1400);
    } catch {
      // ignore
    }
  };

  const handleChatSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentServer || !chatInput.trim() || isSendingChat) return;
    setIsSendingChat(true);
    try {
      await onSendChatOrRcon(currentServer, chatInput.trim(), chatMode === 'rcon');
      setChatInput('');
    } finally {
      setIsSendingChat(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[45] flex flex-col bg-[#020617] text-slate-100 select-none overflow-hidden">
      {/* Sticky Top Header (Safe-Area Aware) */}
      <header className="pt-safe shrink-0 bg-slate-900/95 border-b border-slate-800 px-3 py-2.5 flex items-center justify-between gap-2 backdrop-blur-md">
        <div className="min-w-0 flex items-center gap-2">
          <div className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
          <div className="min-w-0">
            <div className="text-xs font-extrabold tracking-wide uppercase text-white truncate">
              ARMA <span className="text-amber-400">COMMANDER</span>
            </div>
            <div className="text-[11px] text-slate-400 truncate">
              {currentServer
                ? `${currentServer.name} (${getServerOnlineCount(currentServer)}/${currentServer.maxPlayers})`
                : `Онлайн всего: ${totalOnline}`}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onRefreshAll}
            disabled={isRefreshing}
            className="p-2 rounded-xl bg-slate-800 active:bg-slate-700 border border-slate-700 text-amber-400"
            title="Обновить"
          >
            <RefreshCw className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={onSwitchToDesktopView}
            className="px-2.5 py-2 rounded-xl bg-slate-800 active:bg-slate-700 border border-slate-700 text-[11px] font-semibold text-slate-200 flex items-center gap-1"
            title="Открыть полную версию интерфейса"
          >
            <Monitor className="w-3.5 h-3.5 text-sky-400" />
            <span>ПК</span>
          </button>
        </div>
      </header>

      {/* Scrollable Main Mobile Viewport */}
      <main className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-3 space-y-3">
        {/* TAB 1: SERVERS */}
        {tab === 'servers' && (
          <div className="space-y-2.5 pb-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-white">
                Игровые серверы ({servers.length})
              </h2>
              <span className="text-xs font-mono text-emerald-400">
                Всего онлайн: {totalOnline}
              </span>
            </div>

            {servers.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                Нет подключённых серверов. Добавьте сервер в полной версии панели.
              </div>
            ) : (
              servers.map((srv) => {
                const onlineCnt = srv.enabled === false ? 0 : getServerOnlineCount(srv);
                const maxP = Math.max(1, Number(srv.maxPlayers) || 64);
                const pct = Math.min(100, Math.round((onlineCnt / maxP) * 100));
                const isSelected = currentServer?.id === srv.id;
                const isOnline = srv.enabled !== false && srv.status === 'online';
                return (
                  <button
                    key={srv.id}
                    type="button"
                    onClick={() => {
                      onSelectServer(srv.id);
                      setTab('players');
                    }}
                    className={`w-full text-left rounded-2xl p-3.5 border transition-all active:scale-[0.99] ${
                      isSelected
                        ? 'bg-slate-900 border-amber-500/70 shadow-lg shadow-amber-500/10'
                        : 'bg-slate-900/80 border-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="font-bold text-sm text-white truncate">{srv.name}</span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase shrink-0 ${
                          srv.enabled === false
                            ? 'bg-slate-800 text-slate-400'
                            : isOnline
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                            : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                        }`}
                      >
                        {srv.enabled === false ? 'Выкл' : isOnline ? 'Онлайн' : 'Оффлайн'}
                      </span>
                    </div>

                    <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
                      <span className="truncate">
                        {srv.currentMap || 'Карта не задана'}
                        {srv.mission ? ` • ${srv.mission}` : ''}
                      </span>
                      <span className="font-mono text-amber-300 shrink-0 ml-2">
                        {onlineCnt}/{maxP}
                      </span>
                    </div>

                    <div className="h-2 w-full rounded-full bg-slate-950 overflow-hidden border border-slate-800">
                      <div
                        className="h-full bg-gradient-to-r from-emerald-500 to-amber-400 transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </button>
                );
              })
            )}
          </div>
        )}

        {/* TAB 2: PLAYERS */}
        {tab === 'players' && (
          <div className="space-y-2.5 pb-4">
            {/* Quick Server Switcher Chips */}
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {servers.map((srv) => {
                const active = currentServer?.id === srv.id;
                return (
                  <button
                    key={srv.id}
                    type="button"
                    onClick={() => onSelectServer(srv.id)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 ${
                      active
                        ? 'bg-amber-500 text-slate-950 border-amber-400'
                        : 'bg-slate-900 text-slate-300 border-slate-800'
                    }`}
                  >
                    {srv.name} ({srv.enabled === false ? 0 : getServerOnlineCount(srv)})
                  </button>
                );
              })}
            </div>

            {/* Search Input */}
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={playerQuery}
                onChange={(e) => setPlayerQuery(e.target.value)}
                placeholder="Поиск игрока по нику, GUID или IP..."
                className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500"
              />
            </div>

            {filteredPlayers.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                {activePlayers.length === 0
                  ? 'На выбранном сервере сейчас нет игроков онлайн.'
                  : 'Игроки по запросу не найдены.'}
              </div>
            ) : (
              filteredPlayers.map((player) => {
                const banCnt = getPlayerBanCount(player);
                const copyId = `guid-${player.slotId}-${player.guid}`;
                return (
                  <div
                    key={`${player.slotId}-${player.guid || player.name}`}
                    className="rounded-2xl bg-slate-900 border border-slate-800 p-3 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[11px] font-mono text-amber-400 font-bold">
                            #{player.slotId}
                          </span>
                          <span className="font-bold text-sm text-white truncate">
                            {player.name}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 mt-1 text-[11px] font-mono text-slate-400">
                          <span>{player.ipAddress || '—'}</span>
                          <span>•</span>
                          <span className="text-emerald-400">{player.ping || 0} мс</span>
                          {banCnt > 0 && (
                            <span className="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold">
                              Банов: {banCnt}
                            </span>
                          )}
                        </div>
                      </div>
                      {player.guid && (
                        <button
                          type="button"
                          onClick={() => copyText(copyId, player.guid)}
                          className="p-2 rounded-lg bg-slate-950 border border-slate-800 text-slate-400 active:text-amber-400 shrink-0"
                          title="Скопировать GUID"
                        >
                          {copiedKey === copyId ? (
                            <Check className="w-3.5 h-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      )}
                    </div>

                    {/* Big Thumb-Friendly Action Row */}
                    <div className="grid grid-cols-4 gap-1.5">
                      <button
                        type="button"
                        onClick={() => onOpenPlayerInfo(player)}
                        className="py-2 rounded-xl bg-indigo-500/15 active:bg-indigo-500/30 border border-indigo-500/30 text-indigo-300 text-xs font-bold flex items-center justify-center gap-1"
                      >
                        <Info className="w-3.5 h-3.5" />
                        <span>Инфо</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenPlayerDm(player)}
                        className="py-2 rounded-xl bg-sky-500/15 active:bg-sky-500/30 border border-sky-500/30 text-sky-300 text-xs font-bold flex items-center justify-center gap-1"
                      >
                        <Mail className="w-3.5 h-3.5" />
                        <span>ЛС</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenPlayerKick(player)}
                        className="py-2 rounded-xl bg-amber-500/15 active:bg-amber-500/30 border border-amber-500/30 text-amber-300 text-xs font-bold flex items-center justify-center gap-1"
                      >
                        <UserX className="w-3.5 h-3.5" />
                        <span>Кик</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenPlayerBan(player)}
                        className="py-2 rounded-xl bg-rose-500/15 active:bg-rose-500/30 border border-rose-500/30 text-rose-300 text-xs font-bold flex items-center justify-center gap-1"
                      >
                        <Ban className="w-3.5 h-3.5" />
                        <span>Бан</span>
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* TAB 3: CHAT */}
        {tab === 'chat' && (
          <div className="flex flex-col h-full space-y-2.5">
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1 shrink-0">
              <button
                type="button"
                onClick={() => setChatServerFilter('active')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 ${
                  chatServerFilter === 'active'
                    ? 'bg-amber-500 text-slate-950 border-amber-400'
                    : 'bg-slate-900 text-slate-300 border-slate-800'
                }`}
              >
                Активный
              </button>
              <button
                type="button"
                onClick={() => setChatServerFilter('all')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 ${
                  chatServerFilter === 'all'
                    ? 'bg-amber-500 text-slate-950 border-amber-400'
                    : 'bg-slate-900 text-slate-300 border-slate-800'
                }`}
              >
                Все ({chatLogs.length})
              </button>
              {servers.map((srv) => (
                <button
                  key={srv.id}
                  type="button"
                  onClick={() => setChatServerFilter(srv.id)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap border shrink-0 ${
                    chatServerFilter === srv.id
                      ? 'bg-amber-500 text-slate-950 border-amber-400'
                      : 'bg-slate-900 text-slate-300 border-slate-800'
                  }`}
                >
                  {srv.name}
                </button>
              ))}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto space-y-2 pb-2">
              {filteredChats.length === 0 ? (
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                  Сообщений чата пока нет.
                </div>
              ) : (
                filteredChats.map((msg) => (
                  <div
                    key={msg.id}
                    className="rounded-xl bg-slate-900/90 border border-slate-800/90 px-3 py-2 text-xs space-y-0.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                      <span className="font-bold text-sky-300 truncate">{msg.senderName}</span>
                      <span className="font-mono shrink-0">
                        {formatMoscowChatMessageTime(msg.timestamp)}
                      </span>
                    </div>
                    <div className="text-slate-100 break-words whitespace-pre-wrap leading-snug">
                      {msg.message}
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Sticky Chat / RCON Composer */}
            <form
              onSubmit={handleChatSubmit}
              className="shrink-0 bg-slate-900 border border-slate-800 rounded-2xl p-2 space-y-2"
            >
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setChatMode('say')}
                  className={`flex-1 py-1 rounded-lg text-[11px] font-bold ${
                    chatMode === 'say'
                      ? 'bg-amber-500 text-slate-950'
                      : 'bg-slate-950 text-slate-400'
                  }`}
                >
                  Сообщение в чат
                </button>
                <button
                  type="button"
                  onClick={() => setChatMode('rcon')}
                  className={`flex-1 py-1 rounded-lg text-[11px] font-bold flex items-center justify-center gap-1 ${
                    chatMode === 'rcon'
                      ? 'bg-indigo-500 text-white'
                      : 'bg-slate-950 text-slate-400'
                  }`}
                >
                  <Terminal className="w-3 h-3" />
                  <span>RCON команда</span>
                </button>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder={
                    chatMode === 'say'
                      ? `Написать на ${currentServer?.name || 'сервер'}...`
                      : 'Например: #missions или players'
                  }
                  className="flex-1 px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500"
                />
                <button
                  type="submit"
                  disabled={!chatInput.trim() || !currentServer || isSendingChat}
                  className="p-2.5 rounded-xl bg-amber-500 active:bg-amber-400 disabled:opacity-40 text-slate-950 font-bold shrink-0"
                >
                  <Send className="w-4 h-4" />
                </button>
              </div>
            </form>
          </div>
        )}

        {/* TAB 4: BANS & DOSSIERS */}
        {tab === 'bans_dossiers' && (
          <div className="space-y-2.5 pb-4">
            <div className="grid grid-cols-2 gap-1.5 bg-slate-900 p-1 rounded-xl border border-slate-800">
              <button
                type="button"
                onClick={() => setBanSubTab('bans')}
                className={`py-2 rounded-lg text-xs font-bold ${
                  banSubTab === 'bans'
                    ? 'bg-rose-500 text-white'
                    : 'text-slate-400'
                }`}
              >
                Баны ({bans.filter((b) => b.active !== false).length})
              </button>
              <button
                type="button"
                onClick={() => setBanSubTab('dossiers')}
                className={`py-2 rounded-lg text-xs font-bold ${
                  banSubTab === 'dossiers'
                    ? 'bg-amber-500 text-slate-950'
                    : 'text-slate-400'
                }`}
              >
                Досье ({dossiers.length})
              </button>
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={banSearch}
                onChange={(e) => setBanSearch(e.target.value)}
                placeholder="Поиск по нику, GUID, IP или причине..."
                className="w-full pl-9 pr-3 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-amber-500"
              />
            </div>

            {banSubTab === 'bans' ? (
              filteredBans.length === 0 ? (
                <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                  Активных банов не найдено.
                </div>
              ) : (
                filteredBans.map((b) => (
                  <div
                    key={b.id}
                    className="rounded-2xl bg-slate-900 border border-slate-800 p-3 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-sm text-white truncate">{b.playerName}</span>
                      <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 shrink-0">
                        {b.duration}
                      </span>
                    </div>
                    <div className="text-xs text-slate-300">{b.reason}</div>
                    <div className="flex items-center justify-between text-[11px] text-slate-400 pt-1">
                      <span className="truncate">Выдал: {b.bannedBy}</span>
                      <button
                        type="button"
                        onClick={() => onUnbanRecord(b)}
                        className="px-3 py-1 rounded-lg bg-emerald-500/20 active:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 font-bold shrink-0"
                      >
                        Разбанить
                      </button>
                    </div>
                  </div>
                ))
              )
            ) : filteredDossiers.length === 0 ? (
              <div className="rounded-2xl bg-slate-900 border border-slate-800 p-6 text-center text-xs text-slate-400">
                Игроки в базе досье не найдены.
              </div>
            ) : (
              filteredDossiers.map((d) => (
                <button
                  key={d.playerGuid || d.id}
                  type="button"
                  onClick={() => onOpenDossierByGuid(d)}
                  className="w-full text-left rounded-2xl bg-slate-900 border border-slate-800 active:border-amber-500/60 p-3 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm text-white truncate">
                      {d.currentNickname}
                    </span>
                    {Number(d.totalBans || 0) > 0 && (
                      <span className="px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-bold">
                        Банов: {d.totalBans}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-slate-400 truncate">
                    GUID: {d.playerGuid}
                  </div>
                  {Array.isArray(d.allNicknames) && d.allNicknames.length > 1 && (
                    <div className="text-[11px] text-slate-400 truncate">
                      Ники: {d.allNicknames.slice(0, 4).join(', ')}
                    </div>
                  )}
                </button>
              ))
            )}
          </div>
        )}

        {/* TAB 5: MORE */}
        {tab === 'more' && (
          <div className="space-y-3 pb-4">
            <div className="rounded-2xl bg-slate-900 border border-slate-800 p-3.5 flex items-center justify-between">
              <div>
                <div className="font-bold text-sm text-white">{currentUser.nickname}</div>
                <div className="text-xs text-amber-400 uppercase font-mono">
                  {currentUser.role} • {currentUser.login}
                </div>
              </div>
              <button
                type="button"
                onClick={onLogout}
                className="px-3 py-2 rounded-xl bg-rose-500/20 border border-rose-500/40 text-rose-300 text-xs font-bold flex items-center gap-1.5"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Выход</span>
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2">
              {[
                { id: 'forbidden_nicks', label: 'BattlEye модерация', icon: Shield, color: 'text-amber-400' },
                { id: 'schedule', label: 'Автосообщения', icon: Clock, color: 'text-sky-400' },
                { id: 'comments', label: 'Заметки', icon: FileText, color: 'text-emerald-400' },
                { id: 'stats', label: 'Статистика', icon: BarChart3, color: 'text-indigo-400' },
                { id: 'admin_chat', label: 'Чат админов', icon: MessageSquare, color: 'text-purple-400' },
                ...(isMasterAdmin
                  ? [{ id: 'master', label: 'Мастер-Админ', icon: Crown, color: 'text-amber-300' }]
                  : []),
                { id: 'mysql', label: 'Настройки / БД', icon: Settings, color: 'text-slate-300' },
              ].map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onJumpToDesktopTab(item.id)}
                    className="rounded-2xl bg-slate-900 active:bg-slate-800 border border-slate-800 p-4 flex flex-col items-start gap-2 text-left"
                  >
                    <Icon className={`w-5 h-5 ${item.color}`} />
                    <span className="text-xs font-bold text-white">{item.label}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={onSwitchToDesktopView}
              className="w-full py-3 rounded-2xl bg-slate-900 border border-slate-700 text-xs font-bold text-slate-200 flex items-center justify-center gap-2"
            >
              <Monitor className="w-4 h-4 text-sky-400" />
              <span>Переключиться в полный ПК-интерфейс</span>
            </button>
          </div>
        )}
      </main>

      {/* Fixed Thumb-Friendly Bottom Tab Bar (Safe-Area Aware) */}
      <nav className="pb-safe shrink-0 bg-slate-900/95 border-t border-slate-800 grid grid-cols-5 backdrop-blur-md">
        {(
          [
            { id: 'servers', label: 'Серверы', icon: Server },
            { id: 'players', label: 'Игроки', icon: Users },
            { id: 'chat', label: 'Чат', icon: MessageSquare },
            { id: 'bans_dossiers', label: 'Баны', icon: ShieldAlert },
            { id: 'more', label: 'Ещё', icon: Menu },
          ] as const
        ).map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`py-2.5 flex flex-col items-center justify-center gap-1 transition-colors ${
                active ? 'text-amber-400' : 'text-slate-400'
              }`}
            >
              <Icon className="w-5 h-5" />
              <span className="text-[10px] font-bold leading-none">{item.label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
};
