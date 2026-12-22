/**
 * PROJECT CHANGELOG & VERSION HISTORY (Единый источник истории версий)
 *
 * Автоматически формируется из единого реестра `src/data/changelog.json`.
 * Используется вкладкой «История версий», инструментом «Авто-сборка изменений»
 * в редакторе анонсов и окном обновлений приложения.
 */

import changelogJson from './changelog.json';
import { getMoscowDateKey } from '../utils/moscowTime';

export interface ChangelogSection {
  category: string;
  emoji: string;
  items: string[];
}

export interface VersionReleaseRecord {
  version: string;
  date: string;
  title: string;
  description?: string;
  isLatest?: boolean;
  sections: ChangelogSection[];
}

interface RawJsonCategory {
  name: string;
  items: string[];
}

interface RawJsonRelease {
  version: string;
  date: string;
  tag?: string;
  isLatest?: boolean;
  title: string;
  description?: string;
  categories?: RawJsonCategory[];
}

function splitEmojiAndCategory(rawName: string): { emoji: string; category: string } {
  const trimmed = String(rawName || '').trim();
  if (!trimmed) return { emoji: '✨', category: 'ОСНОВНЫЕ ИЗМЕНЕНИЯ' };
  const spaceIdx = trimmed.indexOf(' ');
  if (spaceIdx > 0 && spaceIdx <= 4) {
    const lead = trimmed.slice(0, spaceIdx).trim();
    const rest = trimmed.slice(spaceIdx + 1).trim();
    if (lead && rest && !/^[A-Za-zА-Яа-яЁё0-9]/.test(lead)) {
      return { emoji: lead, category: rest.toUpperCase() };
    }
  }
  return { emoji: '✨', category: trimmed.toUpperCase() };
}

/**
 * Полная структурированная история версий проекта (единый источник: src/data/changelog.json)
 */
export const PROJECT_VERSION_HISTORY: VersionReleaseRecord[] = (
  Array.isArray((changelogJson as any)?.releases)
    ? ((changelogJson as any).releases as RawJsonRelease[])
    : []
).map((rel, idx) => ({
  version: String(rel.version || '').trim().replace(/^v/i, ''),
  date: String(rel.date || '').trim(),
  title: String(rel.title || '').trim(),
  description: rel.description ? String(rel.description).trim() : undefined,
  isLatest: Boolean(rel.isLatest ?? idx === 0),
  sections: (Array.isArray(rel.categories) ? rel.categories : []).map((cat) => {
    const parsed = splitEmojiAndCategory(cat.name);
    return {
      emoji: parsed.emoji,
      category: parsed.category,
      items: Array.isArray(cat.items) ? cat.items.map((x) => String(x)) : [],
    };
  }),
}));

/**
 * Получить текстовое представление списка изменений для конкретной версии
 * или самой свежей версии из файла проекта.
 */
export function getLatestProjectChangelog(targetVersion?: string): string {
  const cleanTarget = targetVersion ? targetVersion.trim().replace(/^v/i, '') : '';
  const release =
    (cleanTarget && PROJECT_VERSION_HISTORY.find((r) => r.version === cleanTarget)) ||
    PROJECT_VERSION_HISTORY.find((r) => r.isLatest) ||
    PROJECT_VERSION_HISTORY[0];

  if (!release) {
    return `📌 ОФИЦИАЛЬНЫЙ СПИСОК ИЗМЕНЕНИЙ — ВЕРСИЯ v${cleanTarget || '0.0.0'}`;
  }

  const versionToDisplay = cleanTarget || release.version;
  const todayStr = getMoscowDateKey(Date.now());
  const dateToDisplay = cleanTarget && cleanTarget !== release.version ? todayStr : release.date;

  const lines: string[] = [];
  lines.push(`📌 ОФИЦИАЛЬНЫЙ СПИСОК ИЗМЕНЕНИЙ — ВЕРСИЯ v${versionToDisplay}`);
  lines.push(`📅 Дата релиза: ${dateToDisplay} | ${release.title}`);
  lines.push(``);

  for (const sec of release.sections) {
    lines.push(`${sec.emoji} ${sec.category}`);
    for (const item of sec.items) {
      lines.push(` • ${item}`);
    }
    lines.push(``);
  }

  return lines.join('\n').trim();
}

/**
 * Краткий список изменений (для превью и статусных подсказок)
 */
export function getProjectChangelogSummary(targetVersion?: string): string[] {
  const cleanTarget = targetVersion ? targetVersion.trim().replace(/^v/i, '') : '';
  const release =
    (cleanTarget && PROJECT_VERSION_HISTORY.find((r) => r.version === cleanTarget)) ||
    PROJECT_VERSION_HISTORY.find((r) => r.isLatest) ||
    PROJECT_VERSION_HISTORY[0];

  if (!release) return [];

  const summaryPoints: string[] = [];
  for (const sec of release.sections) {
    for (const item of sec.items) {
      summaryPoints.push(`${sec.emoji} ${item}`);
    }
  }
  return summaryPoints;
}
