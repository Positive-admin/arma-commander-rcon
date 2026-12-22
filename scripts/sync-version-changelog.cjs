#!/usr/bin/env node
'use strict';

/**
 * AUTOMATIC VERSION & CHANGELOG SYNCHRONIZER
 *
 * Single source of truth: `src/data/changelog.json`
 * Automatically:
 *   1. Records/updates release entries when a new version is built or released
 *      (from explicit CLI flags OR automatically from Git commits since the previous version tag).
 *   2. Synchronizes the active version across `package.json`, `src/App.tsx`, `electron/main.cjs`,
 *      `electron/preload.cjs`, `src/data/changelog.json`, and root `CHANGELOG.md`.
 *   3. `src/data/projectChangelog.ts` imports `src/data/changelog.json` directly, so the in-app
 *      «История версий», «Авто-сборка изменений», and Update Modal update automatically!
 *
 * Usage:
 *   node scripts/sync-version-changelog.cjs
 *   node scripts/sync-version-changelog.cjs --check
 *   node scripts/sync-version-changelog.cjs --version 0.4.7 --title "Release title" --category "✨ Новые возможности" --item "Описание"
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const CHANGELOG_JSON_PATH = path.join(ROOT_DIR, 'src', 'data', 'changelog.json');
const CHANGELOG_MD_PATH = path.join(ROOT_DIR, 'CHANGELOG.md');
const PACKAGE_JSON_PATH = path.join(ROOT_DIR, 'package.json');
const PACKAGE_LOCK_PATH = path.join(ROOT_DIR, 'package-lock.json');
const APP_TSX_PATH = path.join(ROOT_DIR, 'src', 'App.tsx');
const ELECTRON_MAIN_PATH = path.join(ROOT_DIR, 'electron', 'main.cjs');
const ELECTRON_PRELOAD_PATH = path.join(ROOT_DIR, 'electron', 'preload.cjs');

function getTodayIsoDate() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function collectGitCommitsSinceLastTag(prevVersion) {
  try {
    const range = prevVersion ? `v${prevVersion}..HEAD` : 'HEAD~30..HEAD';
    let out = '';
    try {
      out = execFileSync('git', ['log', range, '--pretty=format:%s'], {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      out = execFileSync('git', ['log', '-n', '20', '--pretty=format:%s'], {
        cwd: ROOT_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    }
    const subjects = String(out || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && !/^merge\b/i.test(s) && !/^chore\(release\)/i.test(s));

    if (subjects.length === 0) return [];

    const buckets = {
      features: [],
      fixes: [],
      security: [],
      perf: [],
      other: [],
    };

    for (const s of subjects) {
      const clean = s.replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, '').trim();
      if (/^feat(?:\(|:)/i.test(s)) buckets.features.push(clean);
      else if (/^fix(?:\(|:)/i.test(s)) buckets.fixes.push(clean);
      else if (/^sec(?:urity)?(?:\(|:)/i.test(s)) buckets.security.push(clean);
      else if (/^perf(?:\(|:)/i.test(s)) buckets.perf.push(clean);
      else buckets.other.push(clean);
    }

    const categories = [];
    if (buckets.features.length > 0) categories.push({ name: '✨ Новые возможности', items: buckets.features });
    if (buckets.fixes.length > 0) categories.push({ name: '🐛 Исправления ошибок', items: buckets.fixes });
    if (buckets.security.length > 0) categories.push({ name: '🔐 Безопасность и приватность', items: buckets.security });
    if (buckets.perf.length > 0) categories.push({ name: '⚡ Оптимизация и производительность', items: buckets.perf });
    if (buckets.other.length > 0) categories.push({ name: '🛠️ Прочие изменения', items: buckets.other });
    return categories;
  } catch {
    return [];
  }
}

function renderChangelogMarkdown(data) {
  const lines = [];
  lines.push('# История версий и обновлений (Changelog)');
  lines.push('');
  lines.push(
    '> Файл генерируется автоматически из [`src/data/changelog.json`](src/data/changelog.json) командой `npm run changelog:sync` и при сборке релизов.'
  );
  lines.push('');
  lines.push(`**Актуальная версия:** \`v${data.currentVersion}\` (обновлено: ${data.updatedAt})`);
  lines.push('');

  for (const rel of data.releases || []) {
    const latestBadge = rel.isLatest ? ' *(Актуальная)*' : '';
    lines.push(`## v${rel.version} — ${rel.date}${latestBadge}`);
    lines.push('');
    if (rel.title) {
      lines.push(`**${rel.title}**`);
      lines.push('');
    }
    if (rel.description) {
      lines.push(rel.description);
      lines.push('');
    }
    for (const cat of rel.categories || []) {
      lines.push(`### ${cat.name}`);
      lines.push('');
      for (const item of cat.items || []) {
        lines.push(`- ${item}`);
      }
      lines.push('');
    }
    lines.push('---');
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}

function syncVersionInRuntimeFiles(version) {
  const updated = [];

  if (fs.existsSync(PACKAGE_JSON_PATH)) {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    if (pkg.version !== version) {
      pkg.version = version;
      fs.writeFileSync(PACKAGE_JSON_PATH, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      updated.push('package.json');
    }
  }

  if (fs.existsSync(PACKAGE_LOCK_PATH)) {
    try {
      const lock = JSON.parse(fs.readFileSync(PACKAGE_LOCK_PATH, 'utf8'));
      let changed = false;
      if (lock.version !== version) {
        lock.version = version;
        changed = true;
      }
      if (lock.packages && lock.packages[''] && lock.packages[''].version !== version) {
        lock.packages[''].version = version;
        changed = true;
      }
      if (changed) {
        fs.writeFileSync(PACKAGE_LOCK_PATH, JSON.stringify(lock, null, 2) + '\n', 'utf8');
        updated.push('package-lock.json');
      }
    } catch {}
  }

  if (fs.existsSync(APP_TSX_PATH)) {
    const orig = fs.readFileSync(APP_TSX_PATH, 'utf8');
    let next = orig.replace(
      /export const FALLBACK_COMPILED_VERSION = ['"][^'"]+['"];/g,
      `export const FALLBACK_COMPILED_VERSION = '${version}';`
    );
    next = next.replace(
      /export const FACTUAL_BUILTIN_APP_VERSION = ['"][^'"]+['"];/g,
      `export const FACTUAL_BUILTIN_APP_VERSION = '${version}';`
    );
    if (next !== orig) {
      fs.writeFileSync(APP_TSX_PATH, next, 'utf8');
      updated.push('src/App.tsx');
    }
  }

  if (fs.existsSync(ELECTRON_MAIN_PATH)) {
    const orig = fs.readFileSync(ELECTRON_MAIN_PATH, 'utf8');
    const next = orig.replace(/let appVersion = ['"][^'"]+['"];/, `let appVersion = '${version}';`);
    if (next !== orig) {
      fs.writeFileSync(ELECTRON_MAIN_PATH, next, 'utf8');
      updated.push('electron/main.cjs');
    }
  }

  if (fs.existsSync(ELECTRON_PRELOAD_PATH)) {
    const orig = fs.readFileSync(ELECTRON_PRELOAD_PATH, 'utf8');
    const next = orig.replace(
      /let appPackageVersion = ['"][^'"]+['"];/,
      `let appPackageVersion = '${version}';`
    );
    if (next !== orig) {
      fs.writeFileSync(ELECTRON_PRELOAD_PATH, next, 'utf8');
      updated.push('electron/preload.cjs');
    }
  }

  return updated;
}

function checkSyncStatus() {
  const errors = [];
  const raw = JSON.parse(fs.readFileSync(CHANGELOG_JSON_PATH, 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
  const topVersion = String(raw.releases?.[0]?.version || '').trim();

  if (String(raw.currentVersion || '').trim() !== topVersion) {
    errors.push(`changelog.json currentVersion (${raw.currentVersion}) != releases[0].version (${topVersion})`);
  }
  if (String(pkg.version || '').trim() !== String(raw.currentVersion || '').trim()) {
    errors.push(`package.json version (${pkg.version}) != changelog.json currentVersion (${raw.currentVersion})`);
  }

  const expectedMd = renderChangelogMarkdown(raw);
  const actualMd = fs.existsSync(CHANGELOG_MD_PATH) ? fs.readFileSync(CHANGELOG_MD_PATH, 'utf8') : '';
  if (actualMd.replace(/\r\n/g, '\n') !== expectedMd.replace(/\r\n/g, '\n')) {
    errors.push('CHANGELOG.md не синхронизирован с src/data/changelog.json (выполните: npm run changelog:sync)');
  }

  return { ok: errors.length === 0, errors, currentVersion: raw.currentVersion };
}

function syncVersionChangelog(options = {}) {
  const raw = JSON.parse(fs.readFileSync(CHANGELOG_JSON_PATH, 'utf8'));
  const pkg = fs.existsSync(PACKAGE_JSON_PATH)
    ? JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'))
    : {};

  const targetVersion = String(
    options.version || raw.releases?.[0]?.version || pkg.version || raw.currentVersion || '0.4.6'
  )
    .trim()
    .replace(/^v/i, '');
  const today = String(options.date || getTodayIsoDate());

  const releases = Array.isArray(raw.releases) ? raw.releases : [];
  const existingIdx = releases.findIndex(
    (r) => String(r.version || '').trim().replace(/^v/i, '') === targetVersion
  );

  if (existingIdx < 0) {
    const prevVersion = releases[0]?.version || '';
    let categories =
      Array.isArray(options.categories) && options.categories.length > 0
        ? options.categories
        : collectGitCommitsSinceLastTag(prevVersion);

    if (categories.length === 0) {
      categories = [
        {
          name: '✨ Обновление версии',
          items: [
            options.title || `Плановая сборка и синхронизация версии v${targetVersion}`,
          ],
        },
      ];
    }

    const newRelease = {
      version: targetVersion,
      date: today,
      tag: 'Текущая версия',
      isLatest: true,
      title: options.title || `Обновление Arma Commander v${targetVersion}`,
      description:
        options.description ||
        `Автоматически зафиксированный релиз версии v${targetVersion}.`,
      categories,
    };

    for (const r of releases) {
      r.isLatest = false;
      if (r.tag === 'Текущая версия') r.tag = 'Прошлая версия';
    }
    releases.unshift(newRelease);
    raw.updatedAt = today;
  } else {
    if (existingIdx === 0) {
      releases[0].isLatest = true;
      releases[0].tag = 'Текущая версия';
      for (let i = 1; i < releases.length; i++) {
        releases[i].isLatest = false;
        if (releases[i].tag === 'Текущая версия') releases[i].tag = 'Прошлая версия';
      }
    }
    if (Array.isArray(options.categories) && options.categories.length > 0) {
      releases[existingIdx].categories = options.categories;
    }
    if (options.title) releases[existingIdx].title = options.title;
    if (options.description) releases[existingIdx].description = options.description;
    if (releases[0]?.date) raw.updatedAt = releases[0].date;
  }

  raw.currentVersion = releases[0]?.version || targetVersion;
  raw.releases = releases;

  fs.writeFileSync(CHANGELOG_JSON_PATH, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  const md = renderChangelogMarkdown(raw);
  fs.writeFileSync(CHANGELOG_MD_PATH, md, 'utf8');
  const syncedFiles = syncVersionInRuntimeFiles(raw.currentVersion);

  return {
    currentVersion: raw.currentVersion,
    releasesCount: releases.length,
    markdownPath: CHANGELOG_MD_PATH,
    syncedFiles,
  };
}

function parseCliArgs(argv) {
  const opts = { check: false };
  let currentCat = '✨ Основные изменения';
  const catMap = new Map();

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--version' && argv[i + 1]) opts.version = argv[++i];
    else if (arg === '--date' && argv[i + 1]) opts.date = argv[++i];
    else if (arg === '--title' && argv[i + 1]) opts.title = argv[++i];
    else if (arg === '--description' && argv[i + 1]) opts.description = argv[++i];
    else if (arg === '--category' && argv[i + 1]) currentCat = argv[++i];
    else if (arg === '--item' && argv[i + 1]) {
      const text = argv[++i];
      if (!catMap.has(currentCat)) catMap.set(currentCat, []);
      catMap.get(currentCat).push(text);
    }
  }
  if (catMap.size > 0) {
    opts.categories = Array.from(catMap.entries()).map(([name, items]) => ({ name, items }));
  }
  return opts;
}

if (require.main === module) {
  const opts = parseCliArgs(process.argv);
  if (opts.check) {
    const status = checkSyncStatus();
    if (!status.ok) {
      console.error('[Changelog Check FAILED]');
      for (const err of status.errors) console.error(`  - ${err}`);
      process.exit(1);
    }
    console.log(`[Changelog Check PASSED] v${status.currentVersion} полностью синхронизирована.`);
    process.exit(0);
  }
  const res = syncVersionChangelog(opts);
  const extra = res.syncedFiles.length > 0 ? ` (обновлены: ${res.syncedFiles.join(', ')})` : '';
  console.log(
    `[Changelog Sync] OK: v${res.currentVersion} (${res.releasesCount} версий) -> ${path.relative(ROOT_DIR, res.markdownPath)}${extra}`
  );
}

module.exports = {
  syncVersionChangelog,
  renderChangelogMarkdown,
  checkSyncStatus,
};
