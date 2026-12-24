import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Pin,
  Clock,
  Award,
  Flame,
  CheckCircle2,
  Trash2,
  Plus,
  Send,
  UserCheck,
  RefreshCw,
} from 'lucide-react';
import type { ArmaServer, ServerTelemetryPoint } from '../types/arma';
import {
  fetchReportTickets,
  claimReportTicket,
  resolveReportTicket,
  deleteReportTicket,
  fetchPinboard,
  addPinboardNote,
  deletePinboardNote,
  fetchCountdownEvents,
  addCountdownEvent,
  deleteCountdownEvent,
  fetchAdminKpi,
  type PlayerReportTicket,
  type TeamPinNote,
  type CountdownEvent,
  type AdminKpiEntry,
} from '../services/teamOpsService';
import { formatMoscowDateTime } from '../utils/moscowTime';

const DAY_LABELS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

export const TeamOpsWorkspace: React.FC<{
  servers: ArmaServer[];
  telemetryHistory: ServerTelemetryPoint[];
  isMasterAdmin: boolean;
  onShowToast: (msg: string) => void;
  compact?: boolean;
}> = ({ servers, telemetryHistory, isMasterAdmin, onShowToast, compact = false }) => {
  const [section, setSection] = useState<'reports' | 'pinboard' | 'events' | 'kpi' | 'heatmap'>('reports');
  const [reports, setReports] = useState<PlayerReportTicket[]>([]);
  const [pins, setPins] = useState<TeamPinNote[]>([]);
  const [events, setEvents] = useState<CountdownEvent[]>([]);
  const [kpi, setKpi] = useState<AdminKpiEntry[]>([]);
  const [loading, setLoading] = useState(false);

  // Resolve draft per ticket
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});

  // New pinboard note
  const [pinTitle, setPinTitle] = useState('');
  const [pinContent, setPinContent] = useState('');
  const [pinPriority, setPinPriority] = useState<'normal' | 'important' | 'urgent'>('important');

  // New countdown event
  const [evTitle, setEvTitle] = useState('');
  const [evMessage, setEvMessage] = useState('');
  const [evServerId, setEvServerId] = useState('all');
  const [evMinutesFromNow, setEvMinutesFromNow] = useState('35');

  const refreshAll = async () => {
    setLoading(true);
    try {
      const [r, p, e, k] = await Promise.all([
        fetchReportTickets(),
        fetchPinboard(),
        fetchCountdownEvents(),
        isMasterAdmin ? fetchAdminKpi() : Promise.resolve([]),
      ]);
      setReports(r);
      setPins(p);
      setEvents(e);
      setKpi(k);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refreshAll();
  }, [isMasterAdmin]);

  // Live refresh when any admin updates reports/pinboard or a player sends !report
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onTeamRealtime = () => {
      void refreshAll();
    };
    window.addEventListener('arma:team_ops_realtime', onTeamRealtime);
    return () => window.removeEventListener('arma:team_ops_realtime', onTeamRealtime);
  }, [isMasterAdmin]);

  // 7x24 MSK Online Heatmap computed from telemetryHistory
  const heatmapData = useMemo(() => {
    const sums: number[][] = Array.from({ length: 7 }, () => Array(24).fill(0));
    const counts: number[][] = Array.from({ length: 7 }, () => Array(24).fill(0));
    for (const pt of telemetryHistory) {
      const ts = Number(pt.timestamp) || 0;
      if (!ts) continue;
      // Convert to MSK (UTC+3)
      const d = new Date(ts + 3 * 3600_000);
      const dayIdx = (d.getUTCDay() + 6) % 7; // Mon=0..Sun=6
      const hour = d.getUTCHours();
      sums[dayIdx][hour] += Number(pt.playersOnline) || 0;
      counts[dayIdx][hour] += 1;
    }
    let maxAvg = 1;
    const avg = sums.map((row, r) =>
      row.map((s, c) => {
        const v = counts[r][c] > 0 ? Math.round(s / counts[r][c]) : 0;
        if (v > maxAvg) maxAvg = v;
        return v;
      })
    );
    return { avg, maxAvg };
  }, [telemetryHistory]);

  const openReportsCount = reports.filter((r) => r.status !== 'resolved').length;

  return (
    <div className="space-y-3">
      {/* Section Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setSection('reports')}
            className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer ${
              section === 'reports'
                ? 'bg-rose-500/20 border-rose-400 text-rose-200'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>Жалобы ({openReportsCount})</span>
          </button>
          <button
            type="button"
            onClick={() => setSection('pinboard')}
            className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer ${
              section === 'pinboard'
                ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <Pin className="w-3.5 h-3.5" />
            <span>Смена ({pins.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSection('events')}
            className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer ${
              section === 'events'
                ? 'bg-sky-500/20 border-sky-400 text-sky-200'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Ивенты ({events.filter((e) => e.enabled).length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSection('heatmap')}
            className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer ${
              section === 'heatmap'
                ? 'bg-emerald-500/20 border-emerald-400 text-emerald-200'
                : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <Flame className="w-3.5 h-3.5" />
            <span>Тепловая карта</span>
          </button>
          {isMasterAdmin && (
            <button
              type="button"
              onClick={() => setSection('kpi')}
              className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 cursor-pointer ${
                section === 'kpi'
                  ? 'bg-purple-500/20 border-purple-400 text-purple-200'
                  : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-white'
              }`}
            >
              <Award className="w-3.5 h-3.5" />
              <span>KPI команды</span>
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => void refreshAll()}
          disabled={loading}
          className="px-2.5 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-xs text-slate-300 flex items-center gap-1 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 text-amber-400 ${loading ? 'animate-spin' : ''}`} />
          <span>Обновить</span>
        </button>
      </div>

      {/* 1. REPORT TICKETS */}
      {section === 'reports' && (
        <div className="space-y-2">
          {reports.length === 0 ? (
            <div className="p-6 rounded-2xl bg-slate-900/80 border border-slate-800 text-center text-xs text-slate-400">
              Активных жалоб от игроков (!report / !admin / !жалоба) сейчас нет.
            </div>
          ) : (
            reports.map((t) => (
              <div
                key={t.id}
                className={`p-3.5 rounded-2xl border space-y-2 ${
                  t.status === 'resolved'
                    ? 'bg-slate-900/50 border-slate-800 opacity-70'
                    : t.status === 'claimed'
                    ? 'bg-amber-950/20 border-amber-500/40'
                    : 'bg-rose-950/20 border-rose-500/45'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`px-2 py-0.5 rounded text-[10px] font-extrabold uppercase ${
                        t.status === 'resolved'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : t.status === 'claimed'
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-rose-500/25 text-rose-200 animate-pulse'
                      }`}
                    >
                      {t.status === 'resolved'
                        ? `Закрыт (${t.resolvedBy || 'админ'})`
                        : t.status === 'claimed'
                        ? `В работе: ${t.claimedBy}`
                        : 'Новая жалоба'}
                    </span>
                    <span className="font-bold text-sm text-white truncate">{t.senderName}</span>
                    <span className="text-[11px] font-mono text-slate-400 truncate">• {t.serverName}</span>
                  </div>
                  <span className="text-[10px] font-mono text-slate-400">
                    {formatMoscowDateTime(t.createdAtMs, { withMskSuffix: true })}
                  </span>
                </div>

                <div className="text-xs text-slate-200 bg-slate-950/70 rounded-xl p-2.5 break-words">
                  {t.message}
                </div>

                {t.status !== 'resolved' ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {t.status === 'open' && (
                      <button
                        type="button"
                        onClick={async () => {
                          const next = await claimReportTicket(t.id);
                          setReports(next);
                          onShowToast(`Вы взяли жалобу от ${t.senderName} в работу`);
                        }}
                        className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-extrabold flex items-center gap-1 cursor-pointer"
                      >
                        <UserCheck className="w-3.5 h-3.5" />
                        <span>Взять в работу</span>
                      </button>
                    )}
                    <input
                      type="text"
                      value={replyDrafts[t.id] || ''}
                      onChange={(e) =>
                        setReplyDrafts((prev) => ({ ...prev, [t.id]: e.target.value }))
                      }
                      placeholder="Ответ игроку в ЛС и итог разбора..."
                      className="flex-1 min-w-[180px] px-3 py-1.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        const txt = (replyDrafts[t.id] || '').trim();
                        const next = await resolveReportTicket(
                          t.id,
                          txt || 'Разобрано администратором',
                          txt
                        );
                        setReports(next);
                        onShowToast(`Жалоба от ${t.senderName} закрыта`);
                      }}
                      className="px-3 py-1.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 text-xs font-bold flex items-center gap-1 cursor-pointer"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Закрыть</span>
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between text-[11px] text-slate-400">
                    <span>Итог: {t.resolutionNote || 'Закрыто'}</span>
                    <button
                      type="button"
                      onClick={async () => setReports(await deleteReportTicket(t.id))}
                      className="text-slate-500 hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* 2. SHIFT HANDOVER PINBOARD */}
      {section === 'pinboard' && (
        <div className="space-y-3">
          <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800 grid grid-cols-1 sm:grid-cols-12 gap-2">
            <input
              type="text"
              value={pinTitle}
              onChange={(e) => setPinTitle(e.target.value)}
              placeholder="Заголовок (напр. Ивент в 20:00)"
              className="sm:col-span-3 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
            />
            <input
              type="text"
              value={pinContent}
              onChange={(e) => setPinContent(e.target.value)}
              placeholder="Вводная для следующей смены админов..."
              className="sm:col-span-5 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
            />
            <select
              value={pinPriority}
              onChange={(e) => setPinPriority(e.target.value as any)}
              className="sm:col-span-2 px-2.5 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
            >
              <option value="normal">Обычная</option>
              <option value="important">Важная</option>
              <option value="urgent">Срочно</option>
            </select>
            <button
              type="button"
              onClick={async () => {
                if (!pinTitle.trim() && !pinContent.trim()) return;
                const next = await addPinboardNote(pinTitle, pinContent, pinPriority);
                setPins(next);
                setPinTitle('');
                setPinContent('');
                onShowToast('Заметка закреплена на доске смены');
              }}
              className="sm:col-span-2 px-3 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-xs flex items-center justify-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Закрепить</span>
            </button>
          </div>

          <div className={`grid grid-cols-1 ${compact ? '' : 'md:grid-cols-2'} gap-2.5`}>
            {pins.length === 0 ? (
              <div className="p-5 rounded-2xl bg-slate-900/70 border border-slate-800 text-center text-xs text-slate-400 col-span-full">
                Закреплённых заметок передачи смены пока нет.
              </div>
            ) : (
              pins.map((n) => (
                <div
                  key={n.id}
                  className={`p-3.5 rounded-2xl border space-y-1.5 ${
                    n.priority === 'urgent'
                      ? 'bg-rose-950/25 border-rose-500/45'
                      : n.priority === 'important'
                      ? 'bg-amber-950/20 border-amber-500/40'
                      : 'bg-slate-900 border-slate-800'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm text-white truncate">📌 {n.title}</span>
                    <button
                      type="button"
                      onClick={async () => setPins(await deletePinboardNote(n.id))}
                      className="text-slate-500 hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="text-xs text-slate-200 whitespace-pre-wrap break-words">{n.content}</div>
                  <div className="text-[10px] text-slate-400 flex justify-between pt-1">
                    <span>Автор: {n.authorName}</span>
                    <span className="font-mono">{formatMoscowDateTime(n.createdAtMs, { withMskSuffix: true })}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 3. COUNTDOWN EVENT PLANNER */}
      {section === 'events' && (
        <div className="space-y-3">
          <div className="p-3 rounded-2xl bg-slate-900 border border-slate-800 space-y-2">
            <div className="text-xs font-bold text-sky-300">
              Авто-анонс ивента / техработ (сервер сам отправит в чат за 30, 15, 5, 1 и 0 мин)
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
              <input
                type="text"
                value={evTitle}
                onChange={(e) => setEvTitle(e.target.value)}
                placeholder="Название (напр. Ивент Захват базы)"
                className="sm:col-span-3 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              />
              <input
                type="text"
                value={evMessage}
                onChange={(e) => setEvMessage(e.target.value)}
                placeholder="Доп. текст объявления в игровой чат..."
                className="sm:col-span-4 px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              />
              <select
                value={evServerId}
                onChange={(e) => setEvServerId(e.target.value)}
                className="sm:col-span-2 px-2 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white"
              >
                <option value="all">Все серверы</option>
                {servers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={2}
                max={1440}
                value={evMinutesFromNow}
                onChange={(e) => setEvMinutesFromNow(e.target.value)}
                placeholder="Через мин."
                title="Через сколько минут начнётся событие"
                className="sm:col-span-1 px-2 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs font-mono text-amber-300 text-center"
              />
              <button
                type="button"
                onClick={async () => {
                  const mins = Math.max(2, Number(evMinutesFromNow) || 30);
                  if (!evTitle.trim()) return;
                  const res = await addCountdownEvent({
                    title: evTitle.trim(),
                    message: evMessage.trim(),
                    serverId: evServerId,
                    targetTimestampMs: Date.now() + mins * 60_000,
                  });
                  if (res.success) {
                    setEvents(res.items);
                    setEvTitle('');
                    setEvMessage('');
                    onShowToast(`Обратный отсчёт запланирован (через ${mins} мин.)`);
                  } else {
                    onShowToast(res.error || 'Ошибка создания ивента');
                  }
                }}
                className="sm:col-span-2 px-3 py-2 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-extrabold text-xs flex items-center justify-center gap-1 cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Запустить</span>
              </button>
            </div>
          </div>

          <div className="space-y-2">
            {events.length === 0 ? (
              <div className="p-5 rounded-2xl bg-slate-900/70 border border-slate-800 text-center text-xs text-slate-400">
                Запланированных ивентов с обратным отсчётом нет.
              </div>
            ) : (
              events.map((ev) => (
                <div
                  key={ev.id}
                  className="p-3 rounded-2xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-bold text-white truncate">
                      ⏰ {ev.title}{' '}
                      <span className={ev.enabled ? 'text-emerald-400' : 'text-slate-500'}>
                        ({ev.enabled ? 'Активен' : 'Завершён'})
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 truncate">
                      Старт: {formatMoscowDateTime(ev.targetTimestampMs, { withMskSuffix: true })} • Отправлены отметки:{' '}
                      {(ev.sentMarks || []).length > 0 ? ev.sentMarks.map((m) => `${m}м`).join(', ') : 'ожидание'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => setEvents(await deleteCountdownEvent(ev.id))}
                    className="p-1.5 text-slate-500 hover:text-rose-400 cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 4. 7x24 MSK ONLINE HEATMAP */}
      {section === 'heatmap' && (
        <div className="p-4 rounded-2xl bg-slate-900 border border-slate-800 space-y-2.5 overflow-x-auto">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-bold text-emerald-300">
              Тепловая карта среднего онлайна (День недели × Час МСК)
            </div>
            <span className="text-[10px] font-mono text-slate-400">Пик: {heatmapData.maxAvg} игр.</span>
          </div>
          <div className="min-w-[540px] space-y-1">
            <div className="grid grid-cols-[36px_repeat(24,minmax(0,1fr))] gap-1 text-[9px] font-mono text-slate-500 text-center">
              <div />
              {Array.from({ length: 24 }, (_, h) => (
                <div key={h}>{String(h).padStart(2, '0')}</div>
              ))}
            </div>
            {heatmapData.avg.map((row, dayIdx) => (
              <div key={dayIdx} className="grid grid-cols-[36px_repeat(24,minmax(0,1fr))] gap-1 items-center">
                <div className="text-[10px] font-bold text-slate-400">{DAY_LABELS[dayIdx]}</div>
                {row.map((val, h) => {
                  const ratio = heatmapData.maxAvg > 0 ? val / heatmapData.maxAvg : 0;
                  const bg =
                    val === 0
                      ? 'bg-slate-950 border-slate-800/70'
                      : ratio > 0.75
                      ? 'bg-amber-500/80 border-amber-400 text-slate-950'
                      : ratio > 0.45
                      ? 'bg-emerald-500/65 border-emerald-400/70 text-white'
                      : 'bg-emerald-500/25 border-emerald-500/35 text-emerald-200';
                  return (
                    <div
                      key={h}
                      title={`${DAY_LABELS[dayIdx]} ${String(h).padStart(2, '0')}:00 МСК — в среднем ${val} игроков`}
                      className={`h-5 rounded border text-[9px] font-mono font-bold flex items-center justify-center ${bg}`}
                    >
                      {val > 0 ? val : ''}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 5. ADMIN KPI TABLE (MASTER-ADMIN) */}
      {section === 'kpi' && isMasterAdmin && (
        <div className="p-3.5 rounded-2xl bg-slate-900 border border-slate-800 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-[10px] uppercase text-slate-400 border-b border-slate-800">
              <tr>
                <th className="py-2 pr-3">Администратор</th>
                <th className="py-2 px-2 text-center">Баны</th>
                <th className="py-2 px-2 text-center">Предупр.</th>
                <th className="py-2 px-2 text-center">Жалобы</th>
                <th className="py-2 px-2 text-center">Заметки</th>
                <th className="py-2 pl-2 text-right">Индекс KPI</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {kpi
                .slice()
                .sort((a, b) => b.totalScore - a.totalScore)
                .map((row) => (
                  <tr key={row.id} className="hover:bg-slate-950/60">
                    <td className="py-2 pr-3 font-bold text-white">
                      {row.nickname}{' '}
                      <span className="text-[10px] font-mono text-slate-500">({row.role})</span>
                    </td>
                    <td className="py-2 px-2 text-center font-mono text-rose-300">{row.bansCount}</td>
                    <td className="py-2 px-2 text-center font-mono text-amber-300">{row.warningsCount}</td>
                    <td className="py-2 px-2 text-center font-mono text-emerald-300">{row.reportsResolved}</td>
                    <td className="py-2 px-2 text-center font-mono text-sky-300">{row.commentsCount}</td>
                    <td className="py-2 pl-2 text-right font-mono font-extrabold text-purple-300">
                      {row.totalScore}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
