import React from 'react';
import { History, RefreshCw, Search } from 'lucide-react';
import { formatMoscowDateTime } from '../utils/moscowTime';
import type { AdminAuditLogItem } from '../services/armaDb';

interface AdminAuditLogPanelProps {
  auditLogs: AdminAuditLogItem[];
  auditLogsTotal: number;
  auditLogsHasMore: boolean;
  isLoadingAuditLogs: boolean;
  auditLogsError: string | null;
  auditLogsSource: string;
  auditSearchQuery: string;
  auditActionFilter: string;
  onSearchQueryChange: (val: string) => void;
  onActionFilterChange: (val: string) => void;
  onLoadAuditLogs: (opts?: { append?: boolean; search?: string; action?: string }) => void;
}

export const AdminAuditLogPanel: React.FC<AdminAuditLogPanelProps> = ({
  auditLogs,
  auditLogsTotal,
  auditLogsHasMore,
  isLoadingAuditLogs,
  auditLogsError,
  auditLogsSource,
  auditSearchQuery,
  auditActionFilter,
  onSearchQueryChange,
  onActionFilterChange,
  onLoadAuditLogs,
}) => {
  return (
    <div className="bg-slate-900/90 border border-emerald-500/30 rounded-3xl p-5 sm:p-6 space-y-4 shadow-2xl">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div className="flex items-center space-x-3">
          <div className="w-10 h-10 rounded-2xl bg-emerald-500/15 border border-emerald-500/40 flex items-center justify-center text-emerald-400 shrink-0">
            <History className="w-5 h-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-extrabold text-white">Журнал аудита действий администраторов</h3>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                {auditLogsSource === 'mariadb' ? 'MariaDB • TTL 180д' : 'RAM-буфер'}
              </span>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-300">
                Записей: {auditLogs.length} / {auditLogsTotal}
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-0.5">
              Полная хронология критических действий на сервере: входы, RCON-команды, баны, разбаны, управление серверами, задачами и учётными записями.
            </p>
          </div>
        </div>
        <button
          type="button"
          disabled={isLoadingAuditLogs}
          onClick={() => onLoadAuditLogs({ append: false })}
          className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-bold flex items-center space-x-1.5 cursor-pointer disabled:opacity-50 self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 text-emerald-400 ${isLoadingAuditLogs ? 'animate-spin' : ''}`} />
          <span>{isLoadingAuditLogs ? 'Загрузка...' : 'Обновить журнал'}</span>
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[220px]">
          <Search className="w-3.5 h-3.5 text-emerald-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={auditSearchQuery}
            onChange={e => onSearchQueryChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                onLoadAuditLogs({ append: false, search: e.currentTarget.value });
              }
            }}
            placeholder="Поиск по нику, логину, цели, деталям или IP..."
            className="w-full pl-9 pr-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500"
          />
        </div>
        <select
          value={auditActionFilter}
          onChange={e => {
            const val = e.target.value;
            onActionFilterChange(val);
            onLoadAuditLogs({ append: false, action: val });
          }}
          className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-800 text-xs text-emerald-300 font-semibold focus:outline-none focus:border-emerald-500 cursor-pointer"
        >
          <option value="">Все типы действий</option>
          <option value="auth:login">Авторизация (auth:login)</option>
          <option value="auth:login_failed">Ошибки входа (auth:login_failed)</option>
          <option value="auth:rate_limited">Блокировки перебора (auth:rate_limited)</option>
          <option value="rcon:command">RCON-команды (rcon:command)</option>
          <option value="sql:addBan">Выдача бана (sql:addBan)</option>
          <option value="sql:removeBan">Снятие бана (sql:removeBan)</option>
          <option value="sql:resetPlayerBansCount">Сброс счётчика банов</option>
          <option value="sql:saveTask">Создание/редактирование автозадач</option>
          <option value="sql:saveAutomatedTasksConfig">Переключатель авто-отправки</option>
          <option value="server:create">Добавление сервера</option>
          <option value="server:update">Изменение сервера</option>
          <option value="server:delete">Удаление сервера</option>
          <option value="server:config_update">Конфигурация Сервера</option>
          <option value="sql:saveAdmin">Изменение администратора</option>
          <option value="sql:updateAdminPermissions">Изменение прав доступа</option>
          <option value="sql:clearTable">Очистка таблицы БД</option>
        </select>
        <button
          type="button"
          disabled={isLoadingAuditLogs}
          onClick={() => onLoadAuditLogs({ append: false })}
          className="px-3.5 py-2 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40 text-xs font-bold cursor-pointer disabled:opacity-50"
        >
          Применить фильтр
        </button>
      </div>

      {auditLogsError && (
        <div className="p-3 rounded-xl bg-rose-950/40 border border-rose-500/40 text-xs text-rose-300">
          {auditLogsError}
        </div>
      )}

      <div className="overflow-x-auto max-h-[420px] overflow-y-auto rounded-2xl border border-slate-800 bg-slate-950/70">
        <table className="w-full text-left text-xs font-mono min-w-[820px]">
          <thead className="bg-slate-950 text-slate-400 uppercase text-[10px] border-b border-slate-800 sticky top-0 z-10">
            <tr>
              <th className="px-3 py-2.5">Время (МСК)</th>
              <th className="px-3 py-2.5">Администратор</th>
              <th className="px-3 py-2.5">Действие</th>
              <th className="px-3 py-2.5">Объект</th>
              <th className="px-3 py-2.5">Подробности</th>
              <th className="px-3 py-2.5">IP</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {auditLogs.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                  {isLoadingAuditLogs ? 'Загрузка записей аудита...' : 'Записи аудита по заданному фильтру отсутствуют.'}
                </td>
              </tr>
            ) : (
              auditLogs.map(log => (
                <tr key={log.id} className="hover:bg-slate-900/70 transition-colors">
                  <td className="px-3 py-2 text-slate-300 whitespace-nowrap">
                    {formatMoscowDateTime(log.timestampMs || log.createdAt, { withSeconds: true })}
                  </td>
                  <td className="px-3 py-2">
                    <div className="font-sans font-bold text-white">{log.adminNickname || log.adminLogin || 'System'}</div>
                    <div className="text-[10px] text-slate-400">
                      {log.adminLogin} {log.adminRole ? `(${log.adminRole})` : ''}
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <span className="px-2 py-0.5 rounded bg-slate-800 text-amber-300 border border-slate-700 text-[10px] font-bold">
                      {log.action}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-sans text-slate-200">
                    <div>{log.targetLabel || '—'}</div>
                    {log.targetId && <div className="text-[10px] font-mono text-slate-500">{log.targetId}</div>}
                  </td>
                  <td className="px-3 py-2 font-sans text-slate-300 max-w-[280px] break-words">
                    {log.details || '—'}
                  </td>
                  <td className="px-3 py-2 text-sky-300 whitespace-nowrap">{log.ipAddress || '—'}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {auditLogsHasMore && (
        <div className="flex justify-center pt-1">
          <button
            type="button"
            disabled={isLoadingAuditLogs}
            onClick={() => onLoadAuditLogs({ append: true })}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            {isLoadingAuditLogs ? 'Загрузка...' : '📥 Загрузить ещё (100)'}
          </button>
        </div>
      )}
    </div>
  );
};
