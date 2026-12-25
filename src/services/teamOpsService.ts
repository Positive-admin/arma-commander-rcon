import {
  buildClientServerApiUrl,
  getActiveAdminAuthHeaders,
} from './clientServerConfig';
import type { BanRecord, ChatMessage, Player, PlayerComment, PlayerDossier } from '../types/arma';
import { formatMoscowDateTime } from '../utils/moscowTime';

export interface PlayerReportTicket {
  id: string;
  serverId: string;
  serverName: string;
  senderName: string;
  senderGuid: string;
  senderSlot: number;
  message: string;
  createdAtMs: number;
  status: 'open' | 'claimed' | 'resolved';
  claimedBy?: string | null;
  resolvedBy?: string | null;
  resolutionNote?: string | null;
  resolvedAtMs?: number | null;
}

export interface TeamPinNote {
  id: string;
  title: string;
  content: string;
  priority: 'normal' | 'important' | 'urgent';
  authorName: string;
  createdAtMs: number;
}

export interface AdminPresenceEntry {
  adminId: string;
  adminNickname: string;
  targetGuid: string;
  targetName: string;
  action: string;
  updatedAtMs: number;
}

export interface PlayerWarningRecord {
  id: string;
  playerGuid: string;
  playerName: string;
  serverId: string;
  serverName: string;
  reason: string;
  issuedBy: string;
  createdAtMs: number;
}

export interface CountdownEvent {
  id: string;
  title: string;
  message: string;
  serverId: string;
  targetTimestampMs: number;
  sentMarks: number[];
  enabled: boolean;
  createdBy: string;
  createdAtMs: number;
}

export interface AdminKpiEntry {
  id: string;
  nickname: string;
  role: string;
  lastActiveAt: string;
  bansCount: number;
  commentsCount: number;
  warningsCount: number;
  reportsResolved: number;
  totalScore: number;
}

async function apiJson<T = any>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const resp = await fetch(buildClientServerApiUrl(path), {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...getActiveAdminAuthHeaders(),
        ...(init?.headers || {}),
      },
    });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  }
}

export async function fetchReportTickets(): Promise<PlayerReportTicket[]> {
  const res = await apiJson<{ items?: PlayerReportTicket[] }>('/api/team/reports');
  return Array.isArray(res?.items) ? res.items : [];
}

export async function claimReportTicket(id: string): Promise<PlayerReportTicket[]> {
  const res = await apiJson<{ items?: PlayerReportTicket[] }>(`/api/team/reports/${encodeURIComponent(id)}/claim`, {
    method: 'POST',
    body: '{}',
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export async function resolveReportTicket(
  id: string,
  note: string,
  replyMessage?: string
): Promise<PlayerReportTicket[]> {
  const res = await apiJson<{ items?: PlayerReportTicket[] }>(`/api/team/reports/${encodeURIComponent(id)}/resolve`, {
    method: 'POST',
    body: JSON.stringify({ note, replyMessage: replyMessage || '' }),
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export async function deleteReportTicket(id: string): Promise<PlayerReportTicket[]> {
  const res = await apiJson<{ items?: PlayerReportTicket[] }>(`/api/team/reports/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export async function fetchPinboard(): Promise<TeamPinNote[]> {
  const res = await apiJson<{ items?: TeamPinNote[] }>('/api/team/pinboard');
  return Array.isArray(res?.items) ? res.items : [];
}

export async function addPinboardNote(
  title: string,
  content: string,
  priority: 'normal' | 'important' | 'urgent'
): Promise<TeamPinNote[]> {
  const res = await apiJson<{ items?: TeamPinNote[] }>('/api/team/pinboard', {
    method: 'POST',
    body: JSON.stringify({ title, content, priority }),
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export async function deletePinboardNote(id: string): Promise<TeamPinNote[]> {
  const res = await apiJson<{ items?: TeamPinNote[] }>(`/api/team/pinboard/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export async function updateAdminPresence(
  targetGuid: string,
  targetName: string,
  action: string = 'viewing'
): Promise<AdminPresenceEntry[]> {
  const res = await apiJson<{ items?: AdminPresenceEntry[] }>('/api/team/presence', {
    method: 'POST',
    body: JSON.stringify({ targetGuid, targetName, action }),
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export async function fetchAdminPresence(): Promise<AdminPresenceEntry[]> {
  const res = await apiJson<{ items?: AdminPresenceEntry[] }>('/api/team/presence');
  return Array.isArray(res?.items) ? res.items : [];
}

export async function fetchPlayerWarnings(): Promise<PlayerWarningRecord[]> {
  const res = await apiJson<{ items?: PlayerWarningRecord[] }>('/api/team/warnings');
  return Array.isArray(res?.items) ? res.items : [];
}

export async function issuePlayerWarning(payload: {
  playerGuid: string;
  playerName: string;
  serverId?: string;
  serverName?: string;
  slotId?: number;
  reason: string;
}): Promise<{ success: boolean; playerWarningCount: number; items: PlayerWarningRecord[] }> {
  const res = await apiJson<{
    success?: boolean;
    playerWarningCount?: number;
    items?: PlayerWarningRecord[];
  }>('/api/team/warnings', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return {
    success: Boolean(res?.success),
    playerWarningCount: Number(res?.playerWarningCount || 0),
    items: Array.isArray(res?.items) ? res.items : [],
  };
}

export async function fetchCountdownEvents(): Promise<CountdownEvent[]> {
  const res = await apiJson<{ items?: CountdownEvent[] }>('/api/team/events');
  return Array.isArray(res?.items) ? res.items : [];
}

export async function addCountdownEvent(payload: {
  title: string;
  message: string;
  serverId: string;
  targetTimestampMs: number;
}): Promise<{ success: boolean; items: CountdownEvent[]; error?: string }> {
  const res = await apiJson<{ success?: boolean; items?: CountdownEvent[]; error?: string }>(
    '/api/team/events',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  return {
    success: Boolean(res?.success),
    items: Array.isArray(res?.items) ? res.items : [],
    error: res?.error,
  };
}

export async function deleteCountdownEvent(id: string): Promise<CountdownEvent[]> {
  const res = await apiJson<{ items?: CountdownEvent[] }>(`/api/team/events/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return Array.isArray(res?.items) ? res.items : [];
}

export async function fetchAdminKpi(): Promise<AdminKpiEntry[]> {
  const res = await apiJson<{ items?: AdminKpiEntry[] }>('/api/team/admin-kpi');
  return Array.isArray(res?.items) ? res.items : [];
}

export async function executeGlobalBanAcrossServers(payload: {
  guid: string;
  minutes: number;
  reason: string;
}): Promise<{ success: boolean; syncedCount: number; error?: string }> {
  const res = await apiJson<{ success?: boolean; syncedCount?: number; error?: string }>(
    '/api/rcon/global-ban',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
  return {
    success: Boolean(res?.success),
    syncedCount: Number(res?.syncedCount || 0),
    error: res?.error,
  };
}

export interface PlayerReputationSummary {
  score: number; // 0..100
  label: string;
  colorClass: string;
  warningCount: number;
  banCount: number;
}

export function computePlayerReputation(
  player: { guid?: string; name?: string; totalPlayMinutes?: number },
  bans: BanRecord[],
  warnings: PlayerWarningRecord[],
  comments: PlayerComment[],
  dossier?: PlayerDossier | null
): PlayerReputationSummary {
  const guid = String(player.guid || '').trim().toLowerCase();
  const name = String(player.name || '').trim().toLowerCase();
  const warningCount = warnings.filter(
    (w) =>
      (guid && String(w?.playerGuid || '').toLowerCase() === guid) ||
      (!guid && name && String(w?.playerName || '').toLowerCase() === name)
  ).length;
  const banCount = Math.max(
    Number(dossier?.totalBans || 0),
    bans.filter(
      (b) =>
        (guid && String(b?.targetGuid || '').toLowerCase() === guid) ||
        (!guid && name && String(b?.playerName || '').toLowerCase() === name)
    ).length
  );
  const playerComments = comments.filter(
    (c) =>
      (guid && String(c?.playerGuid || '').toLowerCase() === guid) ||
      (name && String(c?.playerName || '').toLowerCase() === name)
  );
  const hasVip = playerComments.some((c) => c.category === 'vip');
  const suspectCount = playerComments.filter((c) => c.category === 'suspect' || c.category === 'warning').length;
  const hours = Math.floor(Number(dossier?.totalPlayMinutes || player.totalPlayMinutes || 0) / 60);

  let score = 75 + Math.min(20, Math.floor(hours / 5)) + (hasVip ? 15 : 0);
  score -= banCount * 22 + warningCount * 10 + suspectCount * 8;
  score = Math.max(0, Math.min(100, score));

  if (score >= 80) {
    return {
      score,
      label: hasVip ? 'Надёжный / VIP' : 'Высокая репутация',
      colorClass: 'text-emerald-300 bg-emerald-500/15 border-emerald-500/40',
      warningCount,
      banCount,
    };
  }
  if (score >= 50) {
    return {
      score,
      label: 'Нейтральная',
      colorClass: 'text-amber-300 bg-amber-500/15 border-amber-500/40',
      warningCount,
      banCount,
    };
  }
  return {
    score,
    label: 'Проблемный игрок',
    colorClass: 'text-rose-300 bg-rose-500/15 border-rose-500/40',
    warningCount,
    banCount,
  };
}

/**
 * Builds a ready-to-paste Evidence Case File for Discord / Telegram / VK ban appeals.
 */
export function buildBanCaseFileText(params: {
  player: Player;
  serverName?: string;
  bans: BanRecord[];
  warnings: PlayerWarningRecord[];
  comments: PlayerComment[];
  chatLogs: ChatMessage[];
}): string {
  const { player, serverName, bans, warnings, comments, chatLogs } = params;
  const guid = String(player.guid || '').trim().toLowerCase();
  const nick = String(player.name || '').trim();

  const pBans = bans.filter(
    (b) =>
      (guid && String(b?.targetGuid || '').toLowerCase() === guid) ||
      String(b?.playerName || '').toLowerCase() === nick.toLowerCase()
  );
  const pWarns = warnings.filter(
    (w) =>
      (guid && String(w?.playerGuid || '').toLowerCase() === guid) ||
      String(w?.playerName || '').toLowerCase() === nick.toLowerCase()
  );
  const pComments = comments.filter(
    (c) =>
      (guid && String(c?.playerGuid || '').toLowerCase() === guid) ||
      String(c?.playerName || '').toLowerCase() === nick.toLowerCase()
  );
  const pChats = chatLogs
    .filter(
      (m) =>
        (guid && String(m.senderGuid || '').toLowerCase() === guid) ||
        String(m.senderName || '').toLowerCase() === nick.toLowerCase()
    )
    .slice(0, 15);

  const lines: string[] = [
    `=== КЕЙС ИГРОКА (ARMA COMMANDER) ===`,
    `Ник: ${nick}`,
    `GUID: ${player.guid || '—'}`,
    `IP: ${player.ipAddress || '—'}`,
    `Сервер: ${serverName || '—'}`,
    `Дата выгрузки (МСК): ${formatMoscowDateTime(Date.now(), { withMskSuffix: true })}`,
    ``,
    `--- История банов (${pBans.length}) ---`,
    ...(pBans.length === 0
      ? ['Нет банов']
      : pBans.slice(0, 8).map((b) => `• [${b.active !== false ? 'АКТИВЕН' : 'СНЯТ'}] ${b.duration} | ${b.reason} (Выдал: ${b.bannedBy})`)),
    ``,
    `--- Предупреждения (${pWarns.length}) ---`,
    ...(pWarns.length === 0
      ? ['Нет предупреждений']
      : pWarns.slice(0, 8).map((w) => `• ${w.reason} (Выдал: ${w.issuedBy})`)),
    ``,
    `--- Заметки админов (${pComments.length}) ---`,
    ...(pComments.length === 0
      ? ['Нет заметок']
      : pComments.slice(0, 6).map((c) => `• [${c.category}] ${c.comment} (${c.adminName})`)),
    ``,
    `--- Последние сообщения в чате (${pChats.length}) ---`,
    ...(pChats.length === 0
      ? ['Сообщений в текущей ленте не найдено']
      : pChats.map(
          (m) =>
            `• [${formatMoscowDateTime(Number(m.timestamp) || Date.now())}] (${m.channel}) ${m.senderName}: ${m.message}`
        )),
  ];

  return lines.join('\n');
}
