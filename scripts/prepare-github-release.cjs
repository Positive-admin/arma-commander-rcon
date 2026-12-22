#!/usr/bin/env node
'use strict';

/**
 * GITHUB RELEASE PACKAGE BUILDER (`GitHub/` folder)
 *
 * Collects a 100% clean, ready-to-upload copy of the repository into `<root>/GitHub/`
 * containing ONLY files meant to be published on GitHub (source code, placeholder configs,
 * CI & Release workflows for differential `.blockmap` auto-updates, setup docs, SQL schema,
 * CHANGELOG.md, LICENSE, CONTRIBUTING.md).
 *
 * Strictly excludes:
 *   - node_modules/, dist/, release/, build/, logs/, updates/, GitHub/
 *   - resources/steamcmd/ binaries
 *   - .env, .vault-key, *.vault, mariadb-config*.json, server-*.json, *.db, *.log, MASTER-RECOVERY-KEY.txt
 *
 * Automatically runs `sync-version-changelog.cjs --check` and `check-privacy.cjs`
 * both before copying AND inside the generated `GitHub/` folder.
 *
 * Run via: npm run github:prepare
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT_DIR, 'GitHub');

const EXCLUDED_DIRS = new Set([
  '.git',
  'GitHub',
  'node_modules',
  'dist',
  'dist-electron',
  'release',
  'build',
  'coverage',
  'logs',
  'updates',
  'project',
  'upload',
  'tmp',
]);

const EXCLUDED_FILES = new Set([
  '.env',
  '.vault-key',
  'db-config.vault',
  'mariadb-config.json',
  'server-admins.json',
  'server-settings.json',
  'server-cluster.json',
  '.server-cluster-peers.json',
  '.server-moderation-config.json',
  '.server-moderation-audit.json',
  '.admin-personal-prefs.json',
  '.node-tokens.json',
  '.node-running-servers.json',
  '.server-presets.json',
  'arma-launch-settings.json',
  'arma-tray-settings.json',
  'yandex-cloud-backup.json',
  'arma-commander-backup.json',
  'MASTER-RECOVERY-KEY.txt',
  'bun.lock',
  '.DS_Store',
]);

const EXCLUDED_EXTS = new Set(['.vault', '.bak', '.db', '.sqlite', '.sqlite3', '.log', '.exe', '.blockmap', '.asar']);

function shouldExcludePath(relPosix, entryName, isDir) {
  if (isDir) {
    if (EXCLUDED_DIRS.has(entryName)) return true;
    return false;
  }

  if (EXCLUDED_FILES.has(entryName)) return true;
  if (/^\.env\./i.test(entryName) && entryName.toLowerCase() !== '.env.example') return true;
  if (/^mariadb-config.*\.json$/i.test(entryName)) return true;
  if (/^electron-builder-.*\.json$/i.test(entryName)) return true;
  if (relPosix === 'electron/server-role.json' || relPosix === 'electron/node-role.json') return true;

  const ext = path.extname(entryName).toLowerCase();
  if (EXCLUDED_EXTS.has(ext)) return true;

  return false;
}

function copyTreeClean(srcDir, dstDir, relBase = '', stats = { files: 0, dirs: 0 }) {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });

  for (const entry of entries) {
    const relPosix = relBase ? `${relBase}/${entry.name}` : entry.name;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);

    if (entry.isDirectory()) {
      if (shouldExcludePath(relPosix, entry.name, true)) continue;
      stats.dirs += 1;
      copyTreeClean(srcPath, dstPath, relPosix, stats);
    } else if (entry.isFile()) {
      if (shouldExcludePath(relPosix, entry.name, false)) continue;
      fs.copyFileSync(srcPath, dstPath);
      stats.files += 1;
    }
  }

  // Remove empty directories created if all children were excluded (e.g., resources/)
  if (relBase && fs.existsSync(dstDir) && fs.readdirSync(dstDir).length === 0) {
    fs.rmdirSync(dstDir);
  }

  return stats;
}

function main() {
  console.log('[GitHub Prepare] 1/4 Синхронизация и проверка CHANGELOG.md...');
  execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'sync-version-changelog.cjs'), '--check'], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  });

  console.log('[GitHub Prepare] 2/4 Проверка приватности исходного проекта...');
  execFileSync(process.execPath, [path.join(ROOT_DIR, 'scripts', 'check-privacy.cjs')], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
  });

  console.log('[GitHub Prepare] 3/4 Сборка чистой папки GitHub/...');
  if (fs.existsSync(OUTPUT_DIR)) {
    fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
  }
  const stats = copyTreeClean(ROOT_DIR, OUTPUT_DIR);

  // Ensure placeholder .gitkeep in resources/steamcmd is not needed; keep package clean
  console.log(`[GitHub Prepare] Скопировано файлов: ${stats.files}, папок: ${stats.dirs} -> GitHub/`);

  console.log('[GitHub Prepare] 4/4 Повторная проверка приватности внутри папки GitHub/...');
  execFileSync(process.execPath, [path.join(OUTPUT_DIR, 'scripts', 'check-privacy.cjs')], {
    cwd: OUTPUT_DIR,
    stdio: 'inherit',
  });

  console.log('');
  console.log('=====================================================================');
  console.log('  [OK] Папка GitHub/ полностью готова к загрузке в репозиторий!');
  console.log(`  Путь: ${OUTPUT_DIR}`);
  console.log('  Далее откройте GitHub/GITHUB-RELEASE-GUIDE.md для публикации релиза');
  console.log('  и активации классического автообновления (.blockmap + latest.yml).');
  console.log('=====================================================================');
}

main();
