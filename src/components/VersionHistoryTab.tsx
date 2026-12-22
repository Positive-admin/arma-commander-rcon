import React, { useState, useMemo } from 'react';
import {
  History,
  Tag,
  Calendar,
  Sparkles,
  Search,
  Check,
  Copy,
  Download,
  RefreshCw,
  ExternalLink,
  ChevronRight,
  ShieldCheck,
  Radio,
  AlertTriangle,
  Flame,
  ArrowUpRight,
  Info,
} from 'lucide-react';
import changelogData from '../data/changelog.json';
import { PROJECT_VERSION_HISTORY, getLatestProjectChangelog } from '../data/projectChangelog';
import { formatMoscowDate } from '../utils/moscowTime';

export interface VersionCategoryItem {
  name: string;
  items: string[];
}

export interface SyntheticRelease {
  version: string;
  date: string;
  title: string;
  description?: string;
  tag?: string;
  isLatest?: boolean;
  isAnnouncedInMySQL?: boolean;
  announcedBy?: string;
  rawText?: string;
  categories: VersionCategoryItem[];
}

export interface VersionHistoryTabProps {
  currentAppVersion: string;
  effectiveRemoteVersion?: string;
  announcedAt?: string;
  announcedBy?: string;
  announcedChangelog?: string;
  yandexDiskUrl?: string;
  onOpenUpdateModal?: (version: string) => void;
  onCheckUpdates?: () => void;
  isCheckingUpdates?: boolean;
}

const DEFAULT_YANDEX_DISK_URL = 'https://disk.yandex.ru/d/YOUR_PUBLIC_FOLDER';

/**
 * Semver comparison helper
 */
export function compareSemver(vA?: string | null, vB?: string | null): number {
  const cleanA = String(vA || '0.0.0').trim().replace(/^v/i, '').split('-')[0];
  const cleanB = String(vB || '0.0.0').trim().replace(/^v/i, '').split('-')[0];
  const partsA = cleanA.split('.').map((n) => parseInt(n, 10) || 0);
  const partsB = cleanB.split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(partsA.length, partsB.length, 3);
  for (let i = 0; i < len; i++) {
    const a = partsA[i] || 0;
    const b = partsB[i] || 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

/**
 * Parses raw text/markdown from the Version Editor into structured categories and items.
 */
function parseChangelogTextToCategories(rawText: string): {
  title?: string;
  date?: string;
  categories: VersionCategoryItem[];
} {
  if (!rawText || !rawText.trim()) {
    return { categories: [] };
  }

  const lines = rawText.split('\n');
  let extractedTitle: string | undefined;
  let extractedDate: string | undefined;
  const categories: VersionCategoryItem[] = [];
  let currentCategory: VersionCategoryItem | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Check for title or date headers
    if (/^📌\s*ОФИЦИАЛЬНЫЙ СПИСОК/i.test(line) || /^#+\s*ARMA COMMANDER/i.test(line)) {
      continue;
    }
    if (/^📅\s*Дата(?:\s*релиза)?:/i.test(line)) {
      const match = line.match(/^📅\s*Дата(?:\s*релиза)?:\s*([^|]+)(?:\|\s*(.+))?/i);
      if (match) {
        extractedDate = match[1]?.trim();
        if (match[2]?.trim()) {
          extractedTitle = match[2]?.trim();
        }
      }
      continue;
    }

    // Check if line is a bullet item
    const isBullet = /^[\u2022\u25cf\-\*]\s+/.test(line);
    if (isBullet) {
      const itemText = line.replace(/^[\u2022\u25cf\-\*]\s+/, '').trim();
      if (!currentCategory) {
        currentCategory = { name: '✨ Основные изменения', items: [] };
        categories.push(currentCategory);
      }
      currentCategory.items.push(itemText);
      continue;
    }

    // Line is likely a category header (e.g. 🔍 РЕЕСТР БАНОВ or ### Category)
    const isHeader =
      /^(\uD83D[\uDC00-\uDFFF]|\uD83C[\uDC00-\uDFFF]|\uD83E[\uDC00-\uDFFF]|[\u2600-\u27BF])/.test(line) ||
      /^#+\s+/.test(line) ||
      /^[A-ZА-ЯЁ0-9\s,\.\-—:]{4,}$/.test(line);

    if (isHeader) {
      const cleanCatName = line.replace(/^#+\s*/, '').trim();
      currentCategory = { name: cleanCatName, items: [] };
      categories.push(currentCategory);
    } else {
      // General paragraph text under category or freeform
      if (!currentCategory) {
        currentCategory = { name: '✨ Список изменений', items: [] };
        categories.push(currentCategory);
      }
      currentCategory.items.push(line);
    }
  }

  return { title: extractedTitle, date: extractedDate, categories };
}

export const VersionHistoryTab: React.FC<VersionHistoryTabProps> = ({
  currentAppVersion,
  effectiveRemoteVersion,
  announcedAt,
  announcedBy,
  announcedChangelog,
  yandexDiskUrl = DEFAULT_YANDEX_DISK_URL,
  onOpenUpdateModal,
  onCheckUpdates,
  isCheckingUpdates = false,
}) => {
  const cleanCurrentVer = (currentAppVersion || '0.2.8').trim().replace(/^v/i, '');
  const cleanRemoteVer = (effectiveRemoteVersion || '').trim().replace(/^v/i, '');

  // Build complete dynamic releases list taking MySQL announced version into primary account
  const releases: SyntheticRelease[] = useMemo(() => {
    const list: SyntheticRelease[] = [];
    const seenVersions = new Set<string>();

    // 1. If an announced version exists in MySQL / MariaDB, synthesize it as the top release
    if (cleanRemoteVer) {
      const rawChangelog = announcedChangelog || getLatestProjectChangelog(cleanRemoteVer);
      const parsed = parseChangelogTextToCategories(rawChangelog);

      const releaseDate =
        parsed.date ||
        (announcedAt ? formatMoscowDate(announcedAt) : '2026-11-06');
      const releaseTitle =
        parsed.title ||
        `Официальный релиз из MySQL (Анонсировал: ${announcedBy || 'Главный Администратор'})`;

      const isOutdated = compareSemver(cleanRemoteVer, cleanCurrentVer) > 0;
      const isCurrent = cleanRemoteVer === cleanCurrentVer;

      list.push({
        version: cleanRemoteVer,
        date: releaseDate,
        title: releaseTitle,
        description: `Релиз анонсирован через «Инструмент написания версий и оповещение клиентов по MySQL». Доступен для загрузки на Яндекс.Диске.`,
        tag: isOutdated ? 'Новая в MySQL' : isCurrent ? 'Текущая' : 'В базе MySQL',
        isLatest: true,
        isAnnouncedInMySQL: true,
        announcedBy: announcedBy || 'Главный Администратор',
        rawText: rawChangelog,
        categories:
          parsed.categories.length > 0
            ? parsed.categories
            : [
                {
                  name: '✨ Список изменений',
                  items: [rawChangelog || 'Улучшения производительности, оптимизация базы данных и фиксы.'],
                },
              ],
      });
      seenVersions.add(cleanRemoteVer);
    }

    // 2. Add releases from changelog.json
    const staticReleases = (changelogData.releases || []) as any[];
    for (const sr of staticReleases) {
      const v = String(sr.version || '').trim().replace(/^v/i, '');
      if (!v || seenVersions.has(v)) continue;
      seenVersions.add(v);

      list.push({
        version: v,
        date: sr.date || '2026-11-06',
        title: sr.title || `Версия v${v}`,
        description: sr.description,
        tag: sr.tag,
        isLatest: list.length === 0,
        isAnnouncedInMySQL: false,
        categories: Array.isArray(sr.categories) ? sr.categories : [],
      });
    }

    // 3. Fallback to PROJECT_VERSION_HISTORY if list is still empty
    if (list.length === 0) {
      for (const pr of PROJECT_VERSION_HISTORY) {
        const v = String(pr.version).trim().replace(/^v/i, '');
        if (seenVersions.has(v)) continue;
        seenVersions.add(v);

        list.push({
          version: v,
          date: pr.date,
          title: pr.title,
          isLatest: pr.isLatest,
          categories: pr.sections.map((s) => ({
            name: `${s.emoji} ${s.category}`,
            items: s.items,
          })),
        });
      }
    }

    return list;
  }, [cleanRemoteVer, cleanCurrentVer, announcedChangelog, announcedAt, announcedBy]);

  // Selected release in viewer
  const [selectedVersion, setSelectedVersion] = useState<string>(() => {
    if (cleanRemoteVer) return cleanRemoteVer;
    return releases[0]?.version || cleanCurrentVer;
  });

  // Keep selectedVersion synchronized if remote version arrives later
  React.useEffect(() => {
    if (cleanRemoteVer && (!selectedVersion || selectedVersion === '0.2.7')) {
      setSelectedVersion(cleanRemoteVer);
    }
  }, [cleanRemoteVer]);

  const [searchQuery, setSearchQuery] = useState('');
  const [copiedVersion, setCopiedVersion] = useState<string | null>(null);

  const activeRelease =
    releases.find((r) => r.version === selectedVersion) ||
    releases.find((r) => r.version === cleanRemoteVer) ||
    releases[0];

  const isUpdateAvailableForUser = Boolean(
    cleanRemoteVer && compareSemver(cleanRemoteVer, cleanCurrentVer) > 0
  );

  const handleCopyReleaseNotes = (release: SyntheticRelease | undefined) => {
    if (!release) return;
    if (release.rawText) {
      navigator.clipboard.writeText(release.rawText);
    } else {
      const lines: string[] = [
        `📌 ARMA COMMANDER — СПИСОК ИЗМЕНЕНИЙ v${release.version}`,
        `📅 Дата: ${release.date} | ${release.title}`,
        ``,
      ];
      for (const cat of release.categories || []) {
        lines.push(`${cat.name}`);
        for (const item of cat.items || []) {
          lines.push(` • ${item}`);
        }
        lines.push(``);
      }
      navigator.clipboard.writeText(lines.join('\n'));
    }
    setCopiedVersion(release.version);
    setTimeout(() => setCopiedVersion(null), 2500);
  };

  const filteredCategories = activeRelease?.categories
    ?.map((cat) => {
      if (!searchQuery.trim()) return cat;
      const lower = searchQuery.toLowerCase();
      const matchedItems = cat.items.filter((item) =>
        item.toLowerCase().includes(lower)
      );
      if (cat.name.toLowerCase().includes(lower) || matchedItems.length > 0) {
        return {
          ...cat,
          items: matchedItems.length > 0 ? matchedItems : cat.items,
        };
      }
      return null;
    })
    .filter(Boolean) as VersionCategoryItem[];

  return (
    <div className="flex-1 overflow-y-auto custom-scrollbar p-4 sm:p-6 space-y-5 animate-fadeIn">
      {/* Dynamic Status Notification Banner */}
      {isUpdateAvailableForUser ? (
        <div className="p-4 rounded-2xl bg-gradient-to-r from-rose-950/90 via-amber-950/60 to-slate-900 border-2 border-amber-500/60 shadow-2xl flex flex-wrap items-center justify-between gap-4 animate-pulse-slow">
          <div className="flex items-center space-x-3.5">
            <div className="p-3 rounded-2xl bg-gradient-to-br from-amber-500 to-rose-600 text-black shadow-lg shadow-amber-500/30">
              <Flame className="w-6 h-6 animate-bounce" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <span className="px-2 py-0.5 rounded-full bg-rose-500/20 border border-rose-500/40 text-rose-300 font-mono text-[11px] font-black uppercase">
                  Версия устарела
                </span>
                <h3 className="text-sm sm:text-base font-extrabold text-white">
                  Доступно обновление: v{cleanRemoteVer} (у вас установлена v{cleanCurrentVer})
                </h3>
              </div>
              <p className="text-xs text-amber-200/90 mt-1">
                Анонсировал:{' '}
                <strong className="text-white">
                  {announcedBy || 'Главный Администратор'}
                </strong>{' '}
                через «Инструмент написания версий и оповещение клиентов по MySQL».
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2.5">
            <a
              href={yandexDiskUrl}
              target="_blank"
              rel="noreferrer"
              className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-amber-400 hover:from-amber-400 hover:to-amber-300 text-black font-extrabold text-xs flex items-center space-x-2 shadow-lg shadow-amber-500/30 transition-all cursor-pointer hover:scale-105 active:scale-95"
            >
              <Download className="w-4 h-4" />
              <span>Скачать v{cleanRemoteVer} с Яндекс.Диска</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>
      ) : (
        <div className="p-3.5 rounded-2xl bg-slate-900/80 border border-emerald-500/30 flex flex-wrap items-center justify-between gap-3 shadow-lg">
          <div className="flex items-center space-x-3">
            <div className="p-2 rounded-xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-400">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <span className="text-xs font-bold text-white">
                  Установлена актуальная версия приложения
                </span>
                <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 font-mono text-[10px] font-bold">
                  v{cleanCurrentVer}
                </span>
                {cleanRemoteVer && (
                  <span className="text-[10px] text-slate-400 font-mono">
                    (в MySQL: v{cleanRemoteVer})
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Сверка версии выполняется в реальном времени с базой данных MySQL и Яндекс.Диском.
              </p>
            </div>
          </div>

          <div className="flex items-center space-x-2">
            {onCheckUpdates && (
              <button
                type="button"
                onClick={onCheckUpdates}
                disabled={isCheckingUpdates}
                className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-xs font-semibold flex items-center space-x-1.5 transition-all cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isCheckingUpdates ? 'animate-spin' : ''}`} />
                <span>{isCheckingUpdates ? 'Сверка с MySQL...' : 'Проверить обновления'}</span>
              </button>
            )}
            <a
              href={yandexDiskUrl}
              target="_blank"
              rel="noreferrer"
              className="px-3 py-1.5 rounded-xl bg-amber-500/20 hover:bg-amber-500 text-amber-300 hover:text-black border border-amber-500/40 text-xs font-bold flex items-center space-x-1.5 transition-all cursor-pointer"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Яндекс.Диск</span>
            </a>
          </div>
        </div>
      )}

      {/* Main Grid: Release Timeline Selector & Release Details */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left Column: Version Timeline */}
        <div className="lg:col-span-4 space-y-2.5">
          <div className="flex items-center justify-between text-[11px] font-bold text-slate-400 uppercase tracking-wider">
            <span>Релизы программы:</span>
            <span className="font-mono text-slate-500 text-[10px]">
              Найдено: {releases.length}
            </span>
          </div>

          <div className="space-y-2">
            {releases.map((rel) => {
              const isSelected = selectedVersion === rel.version;
              const isInstalled = rel.version === cleanCurrentVer;
              const isRemoteNewer = cleanRemoteVer === rel.version && compareSemver(rel.version, cleanCurrentVer) > 0;

              return (
                <button
                  key={rel.version}
                  type="button"
                  onClick={() => setSelectedVersion(rel.version)}
                  className={`w-full text-left p-3.5 rounded-2xl border transition-all cursor-pointer flex items-center justify-between gap-3 ${
                    isSelected
                      ? 'bg-indigo-600/20 border-indigo-500 text-white shadow-lg shadow-indigo-950/50'
                      : isRemoteNewer
                      ? 'bg-amber-950/30 border-amber-500/40 hover:border-amber-500 text-slate-300'
                      : 'bg-slate-950/70 border-slate-800 hover:border-slate-700 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center space-x-2">
                      <span
                        className={`font-mono font-bold text-sm ${
                          isRemoteNewer
                            ? 'text-amber-400'
                            : isSelected
                            ? 'text-white'
                            : 'text-amber-300'
                        }`}
                      >
                        v{rel.version}
                      </span>

                      {rel.isAnnouncedInMySQL && (
                        <span className="px-1.5 py-0.2 rounded text-[9px] font-extrabold uppercase bg-amber-500/20 text-amber-300 border border-amber-500/40">
                          {rel.tag || 'MySQL'}
                        </span>
                      )}

                      {isInstalled && (
                        <span className="px-1.5 py-0.2 rounded text-[9px] font-extrabold uppercase bg-indigo-500/30 text-indigo-200 border border-indigo-500/40">
                          Установлена
                        </span>
                      )}
                    </div>

                    <div className="text-xs font-semibold text-slate-200 truncate mt-1">
                      {rel.title}
                    </div>

                    <div className="text-[10px] text-slate-500 flex items-center space-x-2 mt-0.5">
                      <span className="flex items-center space-x-1">
                        <Calendar className="w-3 h-3" />
                        <span>{rel.date}</span>
                      </span>
                      {rel.announcedBy && (
                        <span className="text-slate-400 truncate">
                          • {rel.announcedBy}
                        </span>
                      )}
                    </div>
                  </div>

                  <ChevronRight
                    className={`w-4 h-4 shrink-0 transition-transform ${
                      isSelected ? 'text-indigo-400 translate-x-1' : 'text-slate-600'
                    }`}
                  />
                </button>
              );
            })}
          </div>

          {/* Source Box: Yandex Disk Release Folder */}
          <div className="p-3.5 rounded-2xl bg-slate-950 border border-amber-500/30 space-y-2 mt-4 text-xs">
            <div className="font-bold text-amber-300 flex items-center space-x-1.5">
              <Radio className="w-3.5 h-3.5 text-amber-400" />
              <span>Яндекс.Диск (Сборки и обновления)</span>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Все официальные релизы приложения <code className="text-amber-300 font-mono">.EXE</code> публикуются на общем Яндекс.Диске команды:
            </p>
            <div className="p-2 rounded-xl bg-slate-900 border border-slate-800 text-[10px] font-mono text-amber-300 break-all select-all flex items-center justify-between gap-2">
              <span className="truncate">{yandexDiskUrl}</span>
              <a
                href={yandexDiskUrl}
                target="_blank"
                rel="noreferrer"
                className="text-indigo-400 hover:text-white shrink-0 p-1"
                title="Открыть в браузере"
              >
                <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>
        </div>

        {/* Right Column: Selected Release Notes */}
        <div className="lg:col-span-8 space-y-4">
          {activeRelease ? (
            <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-5 space-y-4 shadow-xl">
              {/* Release Header */}
              <div className="border-b border-slate-800/80 pb-4 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center space-x-2.5">
                    <h3 className="text-lg font-black text-white font-mono">
                      Версия v{activeRelease.version}
                    </h3>
                    <span className="px-2 py-0.5 rounded-md bg-amber-500/15 border border-amber-500/30 text-amber-300 text-xs font-bold">
                      {activeRelease.date}
                    </span>
                    {activeRelease.isAnnouncedInMySQL && (
                      <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[10px] font-bold">
                        Из базы данных MySQL
                      </span>
                    )}
                  </div>

                  <p className="text-xs text-slate-200 font-semibold mt-1">
                    {activeRelease.title}
                  </p>

                  {activeRelease.description && (
                    <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                      {activeRelease.description}
                    </p>
                  )}
                </div>

                <div className="flex items-center space-x-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleCopyReleaseNotes(activeRelease)}
                    className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-xs font-semibold flex items-center space-x-1.5 transition-all cursor-pointer"
                    title="Скопировать список изменений этой версии в буфер обмена"
                  >
                    {copiedVersion === activeRelease.version ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                        <span className="text-emerald-400">Скопировано!</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" />
                        <span>Копировать список</span>
                      </>
                    )}
                  </button>

                  {onOpenUpdateModal ? (
                    <button
                      type="button"
                      onClick={() => onOpenUpdateModal(activeRelease.version)}
                      className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs flex items-center space-x-1.5 shadow-lg shadow-indigo-600/30 transition-all cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Скачать v{activeRelease.version}</span>
                    </button>
                  ) : (
                    <a
                      href={yandexDiskUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs flex items-center space-x-1.5 shadow-lg shadow-indigo-600/30 transition-all cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Скачать v{activeRelease.version}</span>
                    </a>
                  )}
                </div>
              </div>

              {/* Search Bar for specific features */}
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-slate-500 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Поиск по изменениям этой версии (например: IP, баны, чат, серверы)..."
                  className="w-full pl-9 pr-4 py-2 bg-slate-900 border border-slate-800 rounded-xl text-xs text-white placeholder-slate-500 outline-none focus:border-indigo-500 transition-all"
                />
              </div>

              {/* Categorized Changes List */}
              <div className="space-y-4 pt-1">
                {filteredCategories && filteredCategories.length > 0 ? (
                  filteredCategories.map((cat, cIdx) => (
                    <div
                      key={cIdx}
                      className="p-3.5 rounded-xl bg-slate-900/60 border border-slate-800/80 space-y-2"
                    >
                      <div className="text-xs font-bold text-amber-300 flex items-center space-x-2">
                        <span>{cat.name}</span>
                      </div>
                      <ul className="space-y-1.5 pl-1">
                        {cat.items.map((item, iIdx) => (
                          <li
                            key={iIdx}
                            className="text-xs text-slate-300 flex items-start space-x-2 leading-relaxed"
                          >
                            <span className="text-indigo-400 font-bold shrink-0 mt-0.5">•</span>
                            <span>{item}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))
                ) : (
                  <div className="p-6 text-center text-xs text-slate-500">
                    По запросу «{searchQuery}» изменений не найдено.
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="p-8 text-center text-sm text-slate-500">
              Выберите версию слева для просмотра информации.
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
