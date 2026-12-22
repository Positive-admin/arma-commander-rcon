import React, { useState, useRef, useMemo, useEffect } from 'react';
import {
  Database,
  Upload,
  FileText,
  CheckCircle2,
  AlertTriangle,
  X,
  Server,
  Users,
  Search,
  RefreshCw,
  MessageSquare,
  Globe,
  ShieldCheck,
} from 'lucide-react';
import { ArmaServer, PlayerDossier } from '../types/arma';
import {
  parsePlayerDatabaseFile,
  mergePlayerDossierRecords,
  PlayerDbImportParseResult,
  ParsedDbComment,
} from '../services/playerDbImporter';
import { PlayerCountryFlag } from './CountryFlag';
import { formatMoscowDateTime } from '../utils/moscowTime';

interface PlayerDbImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  servers: ArmaServer[];
  existingDossiers: PlayerDossier[];
  initialServerId?: string;
  adminName: string;
  adminEmail?: string;
  adminId?: string;
  onConfirmImport: (
    dossiers: PlayerDossier[],
    options: {
      comments: ParsedDbComment[];
      serverId: string;
      serverName: string;
      overwriteNicknames: boolean;
      adminName: string;
      adminEmail?: string;
      adminId?: string;
      onProgress?: (progress: {
        uploaded: number;
        total: number;
        percent: number;
        phase: string;
      }) => void;
    }
  ) => Promise<{
    addedCount: number;
    updatedCount: number;
    commentsAdded: number;
    totalInStore: number;
  }>;
}

export const PlayerDbImportModal: React.FC<PlayerDbImportModalProps> = ({
  isOpen,
  onClose,
  servers,
  existingDossiers,
  initialServerId = 'all',
  adminName,
  adminEmail,
  adminId,
  onConfirmImport,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [targetServerId, setTargetServerId] = useState<string>(
    initialServerId && initialServerId !== 'all' ? initialServerId : 'all'
  );
  const [importComments, setImportComments] = useState<boolean>(true);
  const [overwriteNicknames, setOverwriteNicknames] = useState<boolean>(false);
  const [isParsing, setIsParsing] = useState<boolean>(false);
  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [parseResults, setParseResults] = useState<PlayerDbImportParseResult[]>([]);
  const [previewSearch, setPreviewSearch] = useState<string>('');
  const [debouncedPreviewSearch, setDebouncedPreviewSearch] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [parseProgress, setParseProgress] = useState<{
    rowsParsed: number;
    playersFound: number;
    phase: string;
  } | null>(null);
  const [importProgress, setImportProgress] = useState<{
    uploaded: number;
    total: number;
    percent: number;
    phase: string;
    startedAt: number;
  } | null>(null);
  const [importSuccessSummary, setImportSuccessSummary] = useState<{
    addedCount: number;
    updatedCount: number;
    commentsAdded: number;
    totalInStore: number;
  } | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedPreviewSearch(previewSearch);
    }, 180);
    return () => clearTimeout(timer);
  }, [previewSearch]);

  const existingGuidSet = useMemo(() => {
    const s = new Set<string>();
    existingDossiers.forEach(d => {
      if (d.playerGuid) s.add(d.playerGuid.toLowerCase());
    });
    return s;
  }, [existingDossiers]);

  const combinedData = useMemo(() => {
    const dossiersMap = new Map<string, PlayerDossier>();
    const comments: ParsedDbComment[] = [];
    const tables: string[] = [];
    const warnings: string[] = [];
    let totalRowsParsed = 0;

    for (const res of parseResults) {
      totalRowsParsed += res.stats.totalRowsParsed;
      res.detectedTables.forEach(t => {
        if (!tables.includes(t)) tables.push(t);
      });
      res.warnings.forEach(w => {
        if (!warnings.includes(w)) warnings.push(w);
      });
      for (const d of res.dossiers) {
        const key = d.playerGuid.toLowerCase();
        const prev = dossiersMap.get(key);
        dossiersMap.set(key, prev ? mergePlayerDossierRecords(prev, d) : d);
      }
      comments.push(...res.comments);
    }

    const dossiers = Array.from(dossiersMap.values());
    let newCount = 0;
    let updateCount = 0;
    let withIpCount = 0;
    let withGuidCount = 0;
    for (const d of dossiers) {
      if (existingGuidSet.has(d.playerGuid.toLowerCase())) {
        updateCount++;
      } else {
        newCount++;
      }
      if (d.lastIp && d.lastIp !== '0.0.0.0') {
        withIpCount++;
      }
      if (d.playerGuid && d.playerGuid.length === 32) {
        withGuidCount++;
      }
    }

    return {
      dossiers,
      comments,
      tables,
      warnings,
      totalRowsParsed,
      newCount,
      updateCount,
      withIpCount,
      withGuidCount,
    };
  }, [parseResults, existingGuidSet]);

  const filteredPreviewDossiers = useMemo(() => {
    const q = debouncedPreviewSearch.trim().toLowerCase();
    if (!q) return combinedData.dossiers.slice(0, 150);
    const out: PlayerDossier[] = [];
    for (const d of combinedData.dossiers) {
      if (
        d.currentNickname.toLowerCase().includes(q) ||
        d.playerGuid.toLowerCase().includes(q) ||
        (d.lastIp && d.lastIp.toLowerCase().includes(q)) ||
        (d.steamId && d.steamId.toLowerCase().includes(q))
      ) {
        out.push(d);
        if (out.length >= 150) break;
      }
    }
    return out;
  }, [combinedData.dossiers, debouncedPreviewSearch]);

  const commentByGuid = useMemo(() => {
    const map = new Map<string, string>();
    combinedData.comments.forEach(c => {
      if (c.playerGuid && c.comment) {
        map.set(c.playerGuid.toLowerCase(), c.comment);
      }
    });
    return map;
  }, [combinedData.comments]);

  if (!isOpen) return null;

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setIsParsing(true);
    setErrorMsg(null);
    setImportSuccessSummary(null);
    setParseProgress({
      rowsParsed: 0,
      playersFound: 0,
      phase: 'Чтение заголовков SQLite 3 и схемы таблиц...',
    });

    const selectedSrv = servers.find(s => s.id === targetServerId);
    const srvId = targetServerId === 'all' ? '' : targetServerId;
    const srvName =
      targetServerId === 'all'
        ? 'Общая база (.db)'
        : selectedSrv?.name || 'Выбранный сервер';

    try {
      const results: PlayerDbImportParseResult[] = [];
      for (let i = 0; i < fileList.length; i++) {
        const file = fileList[i];
        const parsed = await parsePlayerDatabaseFile(file, {
          serverId: srvId,
          serverName: srvName,
          onProgress: prog => {
            setParseProgress({
              rowsParsed: prog.rowsProcessed,
              playersFound: prog.playersFound,
              phase: prog.phase,
            });
          },
        });
        results.push(parsed);
      }
      setParseResults(results);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Ошибка чтения файла базы данных (.db)');
    } finally {
      setIsParsing(false);
      setParseProgress(null);
    }
  };

  const handleExecuteImport = async () => {
    if (combinedData.dossiers.length === 0 || isImporting) return;
    setIsImporting(true);
    setErrorMsg(null);
    const startedAt = Date.now();
    setImportProgress({
      uploaded: 0,
      total: combinedData.dossiers.length,
      percent: 2,
      phase: 'Подготовка пакетов для высокоскоростной записи в MySQL...',
      startedAt,
    });

    const selectedSrv = servers.find(s => s.id === targetServerId);
    const srvId = targetServerId === 'all' ? '' : targetServerId;
    const srvName =
      targetServerId === 'all' ? '' : selectedSrv?.name || '';

    try {
      const summary = await onConfirmImport(combinedData.dossiers, {
        comments: importComments ? combinedData.comments : [],
        serverId: srvId,
        serverName: srvName,
        overwriteNicknames,
        adminName,
        adminEmail,
        adminId,
        onProgress: prog => {
          setImportProgress(prev => ({
            ...prog,
            startedAt: prev?.startedAt || startedAt,
          }));
        },
      });
      setImportSuccessSummary(summary);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Ошибка при сохранении импортированных игроков в базу данных.');
    } finally {
      setIsImporting(false);
      setImportProgress(null);
    }
  };

  const formatLabel = (fmt: PlayerDbImportParseResult['detectedFormat']) => {
    switch (fmt) {
      case 'sqlite3':
        return 'SQLite 3 (.db / DaRT)';
      case 'json':
        return 'JSON база досье';
      case 'sql':
        return 'SQL дамп (INSERT INTO)';
      case 'csv':
        return 'CSV / Таблица игроков';
      case 'battleye_log':
        return 'Лог BattlEye (GUID / IP)';
      default:
        return 'Бинарный файл (.db)';
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 overflow-y-auto">
      <div className="bg-slate-900 border border-slate-700/80 rounded-2xl w-full max-w-5xl shadow-2xl overflow-hidden my-auto flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 bg-slate-950/90 border-b border-slate-800">
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-center text-amber-400">
              <Database className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <span>Импорт базы игроков из файла (.db / SQLite / DaRT / CSV / JSON / SQL)</span>
                <span className="px-2 py-0.5 text-[10px] font-mono rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  SQLite 3 Native Reader
                </span>
              </h3>
              <p className="text-xs text-slate-400">
                Прямое чтение бинарных баз <code className="text-amber-300">players.db</code> (DaRT, DayZ/Arma SQLite), а также дампов SQL, CSV и JSON с синхронизацией в MySQL
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto space-y-5 flex-1">
          {/* Options Row */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 bg-slate-950/70 border border-slate-800/90 rounded-xl p-4">
            <div>
              <label className="block text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-1.5 flex items-center gap-1.5">
                <Server className="w-3.5 h-3.5 text-amber-400" />
                <span>Привязка к серверу:</span>
              </label>
              <select
                value={targetServerId}
                onChange={e => setTargetServerId(e.target.value)}
                className="w-full bg-slate-900 border border-slate-700 focus:border-amber-500 rounded-lg px-3 py-2 text-xs text-white focus:outline-none"
              >
                <option value="all">🌐 Общая база всех серверов</option>
                {servers.map(srv => (
                  <option key={srv.id} value={srv.id}>
                    🖥️ {srv.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-col justify-center space-y-2">
              <label className="flex items-center space-x-2.5 text-xs text-slate-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={importComments}
                  onChange={e => setImportComments(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-900 text-amber-500 focus:ring-amber-500"
                />
                <span>Импортировать заметки/комментарии из .db</span>
              </label>
              <label className="flex items-center space-x-2.5 text-xs text-slate-200 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={overwriteNicknames}
                  onChange={e => setOverwriteNicknames(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-900 text-amber-500 focus:ring-amber-500"
                />
                <span>Обновлять основной никнейм из .db при совпадении GUID</span>
              </label>
            </div>

            <div className="flex flex-col justify-center text-[11px] text-slate-400 bg-slate-900/70 rounded-lg p-2.5 border border-slate-800">
              <div className="font-semibold text-slate-300 mb-0.5 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                <span>Умное слияние досье</span>
              </div>
              <span>
                Существующие игроки не дублируются: их история никнеймов, IP-адресов и серверов автоматически объединяется по GUID.
              </span>
            </div>
          </div>

          {/* File Dropzone */}
          <div
            onDragOver={e => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={e => {
              e.preventDefault();
              setIsDragging(false);
              handleFilesSelected(e.dataTransfer.files);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`border-2 border-dashed rounded-2xl p-6 text-center transition-all cursor-pointer ${
              isDragging
                ? 'border-amber-400 bg-amber-500/10'
                : 'border-slate-700 hover:border-amber-500/60 bg-slate-950/50 hover:bg-slate-900/60'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".db,.sqlite,.sqlite3,.s3db,.json,.csv,.tsv,.sql,.txt,.log"
              onChange={e => handleFilesSelected(e.target.files)}
              className="hidden"
            />
            <div className="flex flex-col items-center justify-center space-y-2">
              <div className="w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400">
                {isParsing ? (
                  <RefreshCw className="w-6 h-6 animate-spin" />
                ) : (
                  <Upload className="w-6 h-6" />
                )}
              </div>
              <div className="text-sm font-bold text-white">
                {isParsing
                  ? parseProgress?.phase || 'Анализ структуры файла .db и извлечение записей...'
                  : 'Нажмите для выбора файла .db или перетащите его сюда'}
              </div>
              {isParsing && parseProgress && (
                <div className="text-xs font-mono text-amber-300">
                  Обработано строк: <strong>{parseProgress.rowsParsed.toLocaleString('ru-RU')}</strong> • Распознано игроков: <strong>{parseProgress.playersFound.toLocaleString('ru-RU')}</strong>
                </div>
              )}
              <p className="text-xs text-slate-400 max-w-xl">
                Поддерживаются файлы <strong className="text-amber-300">.db, .sqlite, .sqlite3, .s3db</strong> (базы DaRT <code className="text-slate-300">players.db</code>, SQLite 3), а также <strong className="text-slate-300">.sql, .csv, .json, .txt</strong>. Оптимизировано для баз до <strong className="text-emerald-400">200 000+</strong> игроков.
              </p>
            </div>
          </div>

          {isImporting && importProgress && (
            <div className="bg-slate-950/90 border border-amber-500/40 rounded-xl p-4 space-y-2.5 shadow-lg">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="font-bold text-amber-300 flex items-center gap-2">
                  <RefreshCw className="w-4 h-4 animate-spin text-amber-400 shrink-0" />
                  <span>{importProgress.phase}</span>
                </div>
                <div className="font-mono text-slate-300">
                  Записано: <strong className="text-white">{importProgress.uploaded.toLocaleString('ru-RU')}</strong> из{' '}
                  <strong className="text-white">{importProgress.total.toLocaleString('ru-RU')}</strong> (
                  <strong className="text-amber-400">{importProgress.percent}%</strong>)
                  {importProgress.uploaded > 0 && importProgress.startedAt > 0 && (
                    <span className="ml-2 text-emerald-400">
                      •{' '}
                      {Math.round(
                        importProgress.uploaded /
                          Math.max(0.5, (Date.now() - importProgress.startedAt) / 1000)
                      ).toLocaleString('ru-RU')}{' '}
                      игр./сек
                    </span>
                  )}
                </div>
              </div>
              <div className="w-full h-2.5 bg-slate-900 rounded-full overflow-hidden border border-slate-800">
                <div
                  className="h-full bg-gradient-to-r from-amber-500 via-amber-400 to-emerald-400 transition-all duration-200"
                  style={{ width: `${Math.max(3, Math.min(100, importProgress.percent))}%` }}
                />
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="bg-rose-500/10 border border-rose-500/40 rounded-xl p-3.5 flex items-center space-x-3 text-xs text-rose-300">
              <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {importSuccessSummary && (
            <div className="bg-emerald-500/15 border border-emerald-500/40 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center space-x-3">
                <CheckCircle2 className="w-6 h-6 text-emerald-400 shrink-0" />
                <div>
                  <div className="text-sm font-bold text-emerald-300">
                    База игроков успешно загружена и синхронизирована!
                  </div>
                  <div className="text-xs text-emerald-200/80 mt-0.5">
                    Добавлено новых игроков: <strong>{importSuccessSummary.addedCount.toLocaleString('ru-RU')}</strong> • Обновлено существующих: <strong>{importSuccessSummary.updatedCount.toLocaleString('ru-RU')}</strong> • Импортировано заметок: <strong>{importSuccessSummary.commentsAdded.toLocaleString('ru-RU')}</strong> • Всего досье в базе: <strong>{importSuccessSummary.totalInStore.toLocaleString('ru-RU')}</strong>
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs transition-colors cursor-pointer shrink-0"
              >
                Готово
              </button>
            </div>
          )}

          {/* Parsed Summary & Preview Table */}
          {parseResults.length > 0 && (
            <div className="space-y-4">
              {/* Stats Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3">
                  <div className="text-[10px] font-bold text-slate-400 uppercase">Файлов / Формат</div>
                  <div className="text-xs font-bold text-white mt-1 truncate">
                    {parseResults.map(r => r.fileName).join(', ')}
                  </div>
                  <div className="text-[11px] text-amber-400 mt-0.5">
                    {formatLabel(parseResults[0].detectedFormat)}
                  </div>
                </div>

                <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3">
                  <div className="text-[10px] font-bold text-slate-400 uppercase">Найдено игроков</div>
                  <div className="text-lg font-extrabold text-white mt-0.5">
                    {combinedData.dossiers.length}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    Строк обработано: {combinedData.totalRowsParsed}
                  </div>
                </div>

                <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3">
                  <div className="text-[10px] font-bold text-slate-400 uppercase">Новые / Обновление</div>
                  <div className="text-sm font-bold mt-1 flex items-center gap-2">
                    <span className="text-emerald-400">+{combinedData.newCount} новых</span>
                    <span className="text-slate-600">/</span>
                    <span className="text-blue-400">{combinedData.updateCount} обнов.</span>
                  </div>
                  <div className="text-[10px] text-slate-400 mt-0.5">По совпадению GUID</div>
                </div>

                <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3">
                  <div className="text-[10px] font-bold text-slate-400 uppercase">GUID и IP-адреса</div>
                  <div className="text-xs font-bold text-slate-200 mt-1">
                    GUID: <span className="text-amber-400">{combinedData.withGuidCount}</span>
                  </div>
                  <div className="text-xs font-bold text-slate-200 mt-0.5">
                    IP: <span className="text-cyan-400">{combinedData.withIpCount}</span>
                  </div>
                </div>

                <div className="bg-slate-950/80 border border-slate-800 rounded-xl p-3">
                  <div className="text-[10px] font-bold text-slate-400 uppercase">Заметки / Таблицы</div>
                  <div className="text-xs font-bold text-purple-300 mt-1 flex items-center gap-1">
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>{combinedData.comments.length} заметок</span>
                  </div>
                  <div
                    className="text-[10px] text-slate-400 mt-0.5 truncate"
                    title={combinedData.tables.join(' | ')}
                  >
                    {combinedData.tables.join(', ') || 'Авто-схема'}
                  </div>
                </div>
              </div>

              {combinedData.warnings.map((w, idx) => (
                <div
                  key={idx}
                  className="bg-amber-500/10 border border-amber-500/30 rounded-xl px-3.5 py-2.5 text-xs text-amber-300 flex items-center gap-2"
                >
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>{w}</span>
                </div>
              ))}

              {/* Preview Search & Table */}
              {combinedData.dossiers.length > 0 && (
                <div className="bg-slate-950 border border-slate-800 rounded-xl overflow-hidden">
                  <div className="px-4 py-2.5 bg-slate-900/90 border-b border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="text-xs font-bold text-slate-300 flex items-center gap-2">
                      <Users className="w-4 h-4 text-amber-400" />
                      <span>
                        Предпросмотр распознанных игроков ({filteredPreviewDossiers.length} из{' '}
                        {combinedData.dossiers.length})
                      </span>
                    </div>
                    <div className="relative w-full sm:w-64">
                      <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={previewSearch}
                        onChange={e => setPreviewSearch(e.target.value)}
                        placeholder="Поиск по нику, GUID или IP..."
                        className="w-full bg-slate-950 border border-slate-700 rounded-lg pl-8 pr-3 py-1 text-xs text-white focus:outline-none focus:border-amber-500"
                      />
                    </div>
                  </div>

                  <div className="max-h-64 overflow-y-auto">
                    <table className="w-full text-left border-collapse text-xs">
                      <thead className="bg-slate-900/60 text-[10px] uppercase text-slate-400 sticky top-0">
                        <tr>
                          <th className="py-2 px-3">Статус</th>
                          <th className="py-2 px-3">Никнейм</th>
                          <th className="py-2 px-3">Страна / IP</th>
                          <th className="py-2 px-3">BattlEye GUID</th>
                          <th className="py-2 px-3">Последний вход</th>
                          <th className="py-2 px-3">Заметка (.db)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {filteredPreviewDossiers.map(d => {
                          const exists = existingGuidSet.has(d.playerGuid.toLowerCase());
                          const dbNote = commentByGuid.get(d.playerGuid.toLowerCase());
                          return (
                            <tr key={d.playerGuid} className="hover:bg-slate-900/50">
                              <td className="py-2 px-3">
                                {exists ? (
                                  <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-blue-500/15 text-blue-300 border border-blue-500/30">
                                    ОБНОВЛЕНИЕ
                                  </span>
                                ) : (
                                  <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                                    НОВЫЙ
                                  </span>
                                )}
                              </td>
                              <td className="py-2 px-3 font-bold text-white">
                                {d.currentNickname}
                                {d.allNicknames.length > 1 && (
                                  <span className="ml-1.5 text-[10px] text-slate-400 font-normal">
                                    (+{d.allNicknames.length - 1} ник.)
                                  </span>
                                )}
                              </td>
                              <td className="py-2 px-3 font-mono text-slate-300">
                                <span className="inline-flex items-center gap-1.5">
                                  <PlayerCountryFlag countryCode={d.country} />
                                  <span>{d.lastIp}</span>
                                </span>
                              </td>
                              <td className="py-2 px-3 font-mono text-[11px] text-amber-300/90">
                                {d.playerGuid}
                              </td>
                              <td className="py-2 px-3 text-slate-400">
                                {formatMoscowDateTime(d.lastSeen, { withMskSuffix: true })}
                              </td>
                              <td className="py-2 px-3 text-slate-300 max-w-[200px] truncate">
                                {dbNote || <span className="text-slate-600">—</span>}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 bg-slate-950/90 border-t border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="text-xs text-slate-400 flex items-center gap-2">
            <Globe className="w-4 h-4 text-blue-400 shrink-0" />
            <span>
              Все загруженные игроки автоматически сохраняются в локальное хранилище и синхронизируются с MySQL.
            </span>
          </div>

          <div className="flex items-center space-x-3 justify-end">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold transition-colors cursor-pointer"
            >
              Закрыть
            </button>

            <button
              type="button"
              disabled={combinedData.dossiers.length === 0 || isImporting || isParsing}
              onClick={handleExecuteImport}
              className={`px-5 py-2 rounded-xl text-xs font-bold flex items-center space-x-2 transition-all cursor-pointer ${
                combinedData.dossiers.length === 0 || isImporting || isParsing
                  ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                  : 'bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-amber-500 text-black shadow-lg shadow-amber-500/20'
              }`}
            >
              {isImporting ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Импорт и синхронизация с MySQL...</span>
                </>
              ) : (
                <>
                  <Database className="w-4 h-4" />
                  <span>
                    Импортировать в базу ({combinedData.dossiers.length} игр.)
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
