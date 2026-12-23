#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT_DIR, 'GitHub');

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'target',
  'release',
  'release-out',
  'GitHub',
  'arma-commander-data',
  'arma-commander-2-data',
  'updates-storage',
  'gen',
  'binaries',
]);

const EXCLUDED_FILES = new Set([
  '.env',
  '.env.local',
  '.vault-key',
  '.session-secret',
  'server-sql-config.json',
  'Thumbs.db',
  '.DS_Store',
]);

function copyClean(src, dst, stats) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const name = entry.name;
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(name)) continue;
      stats.dirs += 1;
      copyClean(path.join(src, name), path.join(dst, name), stats);
    } else if (entry.isFile()) {
      if (EXCLUDED_FILES.has(name)) continue;
      if (name.endsWith('.log') || name.endsWith('.vault') || name.endsWith('.exe')) continue;
      fs.copyFileSync(path.join(src, name), path.join(dst, name));
      stats.files += 1;
    }
  }
}

console.log('[GitHub Prepare] 1/4 Синхронизация и проверка CHANGELOG.md...');
execFileSync(process.execPath, [path.join(__dirname, 'sync-version-changelog.cjs')], {
  cwd: ROOT_DIR,
  stdio: 'inherit',
});
execFileSync(process.execPath, [path.join(__dirname, 'sync-version-changelog.cjs'), '--check'], {
  cwd: ROOT_DIR,
  stdio: 'inherit',
});

console.log('[GitHub Prepare] 2/4 Проверка приватности исходного проекта...');
execFileSync(process.execPath, [path.join(__dirname, 'check-privacy.cjs')], {
  cwd: ROOT_DIR,
  stdio: 'inherit',
});

console.log('[GitHub Prepare] 3/4 Сборка чистой папки GitHub/...');
if (fs.existsSync(OUTPUT_DIR)) {
  fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
}
const stats = { files: 0, dirs: 0 };
copyClean(ROOT_DIR, OUTPUT_DIR, stats);
console.log(`[GitHub Prepare] Скопировано файлов: ${stats.files}, папок: ${stats.dirs} -> GitHub/`);

console.log('[GitHub Prepare] 4/4 Повторная проверка приватности внутри папки GitHub/...');
execFileSync(process.execPath, [path.join(__dirname, 'check-privacy.cjs'), OUTPUT_DIR], {
  cwd: ROOT_DIR,
  stdio: 'inherit',
});

console.log('\n=====================================================================');
console.log('  [OK] Папка GitHub/ полностью готова к публикации v1.0.0!');
console.log(`  Путь: ${OUTPUT_DIR}`);
console.log('=====================================================================\n');
