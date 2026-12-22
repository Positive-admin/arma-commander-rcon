const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { spawnSync } = require('child_process');
const readline = require('readline');

// Colored console logs for Windows Terminal & Command Prompt
const colors = {
  reset: '\x1b[0m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  bold: '\x1b[1m',
};

const NPM_REGISTRIES = [
  { name: 'Официальный npmjs.org', url: 'https://registry.npmjs.org/', probePath: 'vite' },
  { name: 'Зеркало npmmirror.com (Alibaba CDN)', url: 'https://registry.npmmirror.com/', probePath: 'vite' },
  { name: 'Зеркало Tencent Cloud', url: 'https://mirrors.cloud.tencent.com/npm/', probePath: 'vite' },
  { name: 'Зеркало Huawei Cloud', url: 'https://mirrors.huaweicloud.com/repository/npm/', probePath: 'vite' },
  { name: 'Зеркало Yarnpkg Registry', url: 'https://registry.yarnpkg.com/', probePath: 'vite' },
];

const ELECTRON_MIRRORS = [
  {
    name: 'GitHub Releases (основной)',
    electronMirror: '',
    builderBinariesMirror: '',
    probeUrl: 'https://github.com/electron/electron/releases',
  },
  {
    name: 'Зеркало cdn.npmmirror.com',
    electronMirror: 'https://cdn.npmmirror.com/binaries/electron/',
    builderBinariesMirror: 'https://cdn.npmmirror.com/binaries/electron-builder-binaries/',
    probeUrl: 'https://cdn.npmmirror.com/binaries/electron/',
  },
  {
    name: 'Зеркало npmmirror.com',
    electronMirror: 'https://npmmirror.com/mirrors/electron/',
    builderBinariesMirror: 'https://npmmirror.com/mirrors/electron-builder-binaries/',
    probeUrl: 'https://npmmirror.com/mirrors/electron/',
  },
  {
    name: 'Зеркало Huawei Cloud Electron',
    electronMirror: 'https://mirrors.huaweicloud.com/electron/',
    builderBinariesMirror: 'https://cdn.npmmirror.com/binaries/electron-builder-binaries/',
    probeUrl: 'https://mirrors.huaweicloud.com/electron/',
  },
];

function log(msg, color = colors.reset) {
  console.log(`${color}${msg}${colors.reset}`);
}

function probeUrlReachable(targetUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    const finish = (ok, status = 0) => {
      if (settled) return;
      settled = true;
      resolve({ ok, status, latencyMs: Date.now() - start });
    };
    try {
      const parsed = new URL(targetUrl);
      const client = parsed.protocol === 'http:' ? http : https;
      const req = client.request(
        {
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
          path: parsed.pathname + parsed.search,
          method: 'HEAD',
          timeout: timeoutMs,
          headers: {
            'User-Agent': 'ArmaCommander-Builder/1.0',
            Accept: '*/*',
          },
        },
        (res) => {
          res.resume();
          const code = res.statusCode || 0;
          finish(code >= 200 && code < 400, code);
        }
      );
      req.on('timeout', () => {
        try {
          req.destroy();
        } catch {}
        finish(false, 0);
      });
      req.on('error', () => finish(false, 0));
      req.end();
    } catch {
      finish(false, 0);
    }
  });
}

async function resolveBestElectronMirrorEnv(baseEnv) {
  // Respect explicit user overrides if already set
  if (baseEnv.ELECTRON_MIRROR) {
    return {
      ELECTRON_MIRROR: baseEnv.ELECTRON_MIRROR,
      ELECTRON_BUILDER_BINARIES_MIRROR:
        baseEnv.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://cdn.npmmirror.com/binaries/electron-builder-binaries/',
    };
  }
  for (const m of ELECTRON_MIRRORS) {
    const res = await probeUrlReachable(m.probeUrl, 3800);
    if (res.ok) {
      log(`  ✓ Бинарники Electron доступны через: ${m.name} (${res.latencyMs} мс)`, colors.green);
      if (m.electronMirror) {
        return {
          ELECTRON_MIRROR: m.electronMirror,
          ELECTRON_BUILDER_BINARIES_MIRROR: m.builderBinariesMirror,
          npm_config_electron_mirror: m.electronMirror,
        };
      }
      return {};
    }
    log(`  [!] ${m.name} недоступен (${res.status || 'таймаут'}), проверяем следующее зеркало...`, colors.yellow);
  }
  // Safe fallback mirror if all HEAD probes timed out
  return {
    ELECTRON_MIRROR: 'https://cdn.npmmirror.com/binaries/electron/',
    ELECTRON_BUILDER_BINARIES_MIRROR: 'https://cdn.npmmirror.com/binaries/electron-builder-binaries/',
    npm_config_electron_mirror: 'https://cdn.npmmirror.com/binaries/electron/',
  };
}

async function installNpmDependenciesWithMirrors(projectDir, electronMirrorEnv) {
  const lockPath = path.join(projectDir, 'package-lock.json');
  const originalLockContent = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf8') : null;

  // Probe registries first so blocked ones (e.g. registry.npmjs.org) are skipped immediately instead of hanging
  const orderedRegistries = [];
  const unavailableRegistries = [];
  for (const reg of NPM_REGISTRIES) {
    const probe = await probeUrlReachable(`${reg.url}${reg.probePath}`, 3500);
    if (probe.ok) {
      log(`  ✓ Реестр доступен: ${reg.name} (${probe.latencyMs} мс)`, colors.green);
      orderedRegistries.push(reg);
    } else {
      log(`  [!] ${reg.name} недоступен (${probe.status || 'таймаут/блокировка'})`, colors.yellow);
      unavailableRegistries.push(reg);
    }
  }

  // Try responsive registries first, then fallback to remaining ones just in case HEAD was filtered
  const tryQueue = [...orderedRegistries, ...unavailableRegistries];

  let installedSuccessfully = false;
  try {
    for (const reg of tryQueue) {
      const isMirror = reg.url !== 'https://registry.npmjs.org/';
      // npm 10 ignores --registry for tarballs when package-lock.json hardcodes registry.npmjs.org
      if (originalLockContent) {
        if (isMirror) {
          const rewritten = originalLockContent.replace(/https:\/\/registry\.npmjs\.org\//g, reg.url);
          fs.writeFileSync(lockPath, rewritten, 'utf8');
        } else {
          fs.writeFileSync(lockPath, originalLockContent, 'utf8');
        }
      }

      const mirrorEnv = {
        ...process.env,
        ...electronMirrorEnv,
        npm_config_registry: reg.url,
        npm_config_fetch_retries: '2',
        npm_config_fetch_retry_mintimeout: '3000',
        npm_config_fetch_retry_maxtimeout: '15000',
        npm_config_fetch_timeout: '40000',
      };

      log(`  -> Попытка установки через ${reg.name} (${reg.url})...`, colors.cyan);
      try {
        runCommand(
          'npm',
          [
            'install',
            '--legacy-peer-deps',
            `--registry=${reg.url}`,
            '--no-audit',
            '--no-fund',
          ],
          { env: mirrorEnv }
        );
        installedSuccessfully = true;
        log(`  ✓ Зависимости успешно установлены через ${reg.name}!`, colors.green);
        break;
      } catch (err) {
        log(`  [Предупреждение] Ошибка через ${reg.name}, пробуем с --force или переключаем зеркало...`, colors.yellow);
        try {
          runCommand(
            'npm',
            [
              'install',
              '--legacy-peer-deps',
              '--force',
              `--registry=${reg.url}`,
              '--no-audit',
              '--no-fund',
            ],
            { env: mirrorEnv }
          );
          installedSuccessfully = true;
          log(`  ✓ Зависимости успешно установлены (--force) через ${reg.name}!`, colors.green);
          break;
        } catch {
          log(`  [!] Зеркало ${reg.name} не смогло скачать пакеты, переключаемся на следующее...`, colors.yellow);
        }
      }
    }
  } finally {
    // Always restore original package-lock.json so repo stays clean
    if (originalLockContent !== null) {
      try {
        fs.writeFileSync(lockPath, originalLockContent, 'utf8');
      } catch {}
    }
  }

  if (!installedSuccessfully) {
    const hasLocalModules =
      fs.existsSync(path.join(projectDir, 'node_modules', 'vite')) &&
      fs.existsSync(path.join(projectDir, 'node_modules', 'electron'));
    if (hasLocalModules) {
      log(
        '  [Предупреждение] Все зеркала npm недоступны, но найдена локальная папка node_modules — продолжаем сборку в автономном режиме!',
        colors.yellow
      );
      return;
    }
    throw new Error(
      'Не удалось скачать зависимости npm ни с одного зеркала. Проверьте подключение к интернету / VPN / прокси.'
    );
  }
}

function prompt(question) {
  return new Promise((resolve) => {
    // If not running in an interactive terminal, default immediately
    if (!process.stdin.isTTY) {
      return resolve('');
    }
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function runCommand(cmd, args, options = {}) {
  log(`> ${cmd} ${args.join(' ')}`, colors.cyan);
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: true,
    ...options,
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`Command "${cmd} ${args.join(' ')}" failed with exit code ${res.status}`);
  }
  return res;
}

async function main() {
  log('=====================================================================', colors.cyan);
  log('   ARMA COMMANDER RCON - Сборка Windows EXE (Installer + Portable)   ', colors.cyan);
  log('   Автоматическая сборка релиза и синхронизация истории версий       ', colors.green);
  log('=====================================================================', colors.cyan);

  // 1. Locate package.json
  const cwd = process.cwd();
  let projectDir = cwd;
  if (!fs.existsSync(path.join(projectDir, 'package.json'))) {
    if (fs.existsSync(path.join(cwd, 'project', 'package.json'))) {
      projectDir = path.join(cwd, 'project');
      process.chdir(projectDir);
      log(`[Инфо] Переход в рабочую папку проекта: ${projectDir}`, colors.yellow);
    } else if (fs.existsSync(path.join(cwd, '..', 'package.json'))) {
      projectDir = path.join(cwd, '..');
      process.chdir(projectDir);
      log(`[Инфо] Переход в рабочую папку проекта: ${projectDir}`, colors.yellow);
    } else {
      log(`[ОШИБКА] Файл package.json не найден ни в ${cwd}, ни в ${cwd}\\project`, colors.red);
      process.exit(1);
    }
  }

  // Ensure leftover temporary Server build markers from an interrupted run are cleaned before Client builds
  for (const staleFile of [
    path.join(projectDir, 'electron', 'server-role.json'),
    path.join(projectDir, 'electron-builder-server.json'),
  ]) {
    if (fs.existsSync(staleFile)) {
      try { fs.unlinkSync(staleFile); } catch {}
    }
  }

  const pkgPath = path.join(projectDir, 'package.json');
  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (e) {
    log(`[ОШИБКА] Не удалось прочитать package.json: ${e.message}`, colors.red);
    process.exit(1);
  }

  const currentVersion = String(pkg.version || '0.2.8').trim().replace(/^v/i, '');
  log(`Текущая версия в package.json: v${currentVersion}`, colors.yellow);

  let rawVersion = process.env.APP_BUILD_VERSION || '';
  if (!rawVersion) {
    rawVersion = await prompt(`Введите версию собираемого приложения (нажмите Enter, чтобы оставить ${currentVersion}): `);
  }
  const version = String(rawVersion || currentVersion).trim().replace(/^v/i, '');

  log(`\n[1/4] Установка версии приложения v${version} во все модули перед компиляцией...`, colors.cyan);

  // Update package.json with standard Electron-builder configuration
  pkg.version = version;
  pkg.author = { name: 'Arma Commander Contributors', email: 'noreply@example.com' };
  pkg.main = 'electron/main.cjs';
  pkg.build = pkg.build || {};
  pkg.build.appId = 'com.armacommander.admin';
  pkg.build.productName = 'Arma Commander RCON';
  pkg.build.copyright = 'Copyright (c) 2026 Arma Commander Contributors';
  pkg.build.asar = true;
  pkg.build.compression = 'normal';
  pkg.build.removePackageScripts = true;
  pkg.build.directories = { output: 'release' };
  pkg.build.files = [
    'dist/**/*',
    'electron/**/*',
    'public/**/*',
    'package.json',
  ];
  pkg.build.extraResources = [
    {
      from: 'resources/steamcmd',
      to: 'steamcmd',
      filter: ['**/*'],
    },
  ];

  const iconPath = fs.existsSync(path.join(projectDir, 'public', 'icon.ico'))
    ? 'public/icon.ico'
    : (fs.existsSync(path.join(projectDir, 'icon.ico')) ? 'icon.ico' : undefined);

  pkg.build.win = {
    icon: iconPath,
    target: [
      { target: 'nsis', arch: ['x64'] },
      { target: 'portable', arch: ['x64'] },
    ],
  };

  pkg.build.nsis = {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    artifactName: 'Arma-Commander-Setup-${version}.${ext}',
    shortcutName: 'Arma Commander RCON',
    uninstallDisplayName: 'Arma Commander RCON',
  };

  pkg.build.portable = {
    artifactName: 'Arma-Commander-Portable-${version}.${ext}',
  };

  // Preserve or configure GitHub Releases differential updater (.blockmap + latest.yml)
  const ghRepoEnv = String(process.env.GITHUB_REPOSITORY || '').trim();
  const [envOwner, envRepo] = ghRepoEnv.includes('/') ? ghRepoEnv.split('/') : ['', ''];
  const ghOwner = String(process.env.ARMA_GH_OWNER || envOwner || '').trim();
  const ghRepo = String(process.env.ARMA_GH_REPO || envRepo || '').trim();
  if (ghOwner && ghRepo) {
    pkg.build.publish = [
      {
        provider: 'github',
        owner: ghOwner,
        repo: ghRepo,
        releaseType: 'release',
      },
    ];
  } else if (!Array.isArray(pkg.build.publish) || pkg.build.publish.length === 0) {
    pkg.build.publish = [
      {
        provider: 'github',
        owner: 'Positive-admin',
        repo: 'arma-commander-rcon',
        releaseType: 'release',
      },
    ];
  }

  // Write updated package.json
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');
  log(`  ✓ package.json -> version: "${version}"`, colors.green);

  // Also update parent package.json if present
  const parentPkgPath = path.join(projectDir, '..', 'package.json');
  if (fs.existsSync(parentPkgPath)) {
    try {
      const parentPkg = JSON.parse(fs.readFileSync(parentPkgPath, 'utf8'));
      parentPkg.version = version;
      fs.writeFileSync(parentPkgPath, JSON.stringify(parentPkg, null, 2), 'utf8');
    } catch {}
  }

  // Bake version directly into src/App.tsx (FACTUAL_BUILTIN_APP_VERSION)
  const appTsxPath = path.join(projectDir, 'src', 'App.tsx');
  if (fs.existsSync(appTsxPath)) {
    try {
      let appTsx = fs.readFileSync(appTsxPath, 'utf8');
      appTsx = appTsx.replace(
        /export const FALLBACK_COMPILED_VERSION = ['"][^'"]+['"];/g,
        `export const FALLBACK_COMPILED_VERSION = '${version}';`
      );
      appTsx = appTsx.replace(
        /export const FACTUAL_BUILTIN_APP_VERSION = ['"][^'"]+['"];/g,
        `export const FACTUAL_BUILTIN_APP_VERSION = '${version}';`
      );
      fs.writeFileSync(appTsxPath, appTsx, 'utf8');
      log(`  ✓ src/App.tsx -> версия бинарника запечена: v${version}`, colors.green);
    } catch (e) {
      log(`  [Предупреждение] Не удалось обновить src/App.tsx: ${e.message}`, colors.yellow);
    }
  }

  // Bake version directly into electron/preload.cjs
  const preloadPath = path.join(projectDir, 'electron', 'preload.cjs');
  if (fs.existsSync(preloadPath)) {
    try {
      let preloadContent = fs.readFileSync(preloadPath, 'utf8');
      preloadContent = preloadContent.replace(
        /let appPackageVersion = ['"][^'"]+['"];/,
        `let appPackageVersion = '${version}';`
      );
      fs.writeFileSync(preloadPath, preloadContent, 'utf8');
      log(`  ✓ electron/preload.cjs -> appPackageVersion: "${version}"`, colors.green);
    } catch {}
  }

  // Bake version directly into electron/main.cjs
  const mainCjsPath = path.join(projectDir, 'electron', 'main.cjs');
  if (fs.existsSync(mainCjsPath)) {
    try {
      let mainContent = fs.readFileSync(mainCjsPath, 'utf8');
      mainContent = mainContent.replace(
        /let appVersion = ['"][^'"]+['"];/,
        `let appVersion = '${version}';`
      );
      fs.writeFileSync(mainCjsPath, mainContent, 'utf8');
      log(`  ✓ electron/main.cjs -> appVersion: "${version}"`, colors.green);
    } catch {}
  }

  // Automatically synchronize version history (src/data/changelog.json -> CHANGELOG.md & in-app UI)
  try {
    const { syncVersionChangelog } = require('./sync-version-changelog.cjs');
    const syncRes = syncVersionChangelog({ version });
    log(
      `  ✓ src/data/changelog.json & CHANGELOG.md -> синхронизирована версия v${syncRes.currentVersion} (${syncRes.releasesCount} версий)`,
      colors.green
    );
  } catch (e) {
    log(`  [Предупреждение] Не удалось синхронизировать историю версий: ${e.message}`, colors.yellow);
  }

  // Ensure AppErrorBoundary is always resolvable if imported in src/main.tsx
  const mainTsxPath = path.join(projectDir, 'src', 'main.tsx');
  const errBoundaryPath = path.join(projectDir, 'src', 'components', 'AppErrorBoundary.tsx');
  if (fs.existsSync(mainTsxPath) && !fs.existsSync(errBoundaryPath)) {
    try {
      const compDir = path.join(projectDir, 'src', 'components');
      if (!fs.existsSync(compDir)) fs.mkdirSync(compDir, { recursive: true });
      fs.writeFileSync(
        errBoundaryPath,
        `import React, { Component, ErrorInfo, ReactNode } from 'react';
export class AppErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() { return { hasError: true }; }
  componentDidCatch(e: Error, i: ErrorInfo) {
    console.error('[AppErrorBoundary]', e, i);
    setTimeout(() => this.setState({ hasError: false }), 350);
  }
  render() { return this.state.hasError ? null : this.props.children; }
}
`,
        'utf8'
      );
      log(`  ✓ src/components/AppErrorBoundary.tsx -> восстановлен модуль защиты UI`, colors.green);
    } catch {}
  }

  // 2. Install NPM dependencies with automatic mirror fallback
  log('\n[2/4] Проверка доступности серверов и установка зависимостей npm...', colors.cyan);
  const electronMirrorEnv = await resolveBestElectronMirrorEnv(process.env);
  await installNpmDependenciesWithMirrors(projectDir, electronMirrorEnv);

  // 3. Compile frontend with Vite (passing VITE_APP_VERSION explicitly)
  log(`\n[3/4] Сборка веб-интерфейса (Vite build, версия v${version})...`, colors.cyan);
  const distDir = path.join(projectDir, 'dist');
  if (fs.existsSync(distDir)) {
    try {
      fs.rmSync(distDir, { recursive: true, force: true });
    } catch {}
  }

  const buildEnv = {
    ...process.env,
    ...electronMirrorEnv,
    VITE_APP_VERSION: version,
    APP_BUILD_VERSION: version,
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    ELECTRON_BUILDER_ALLOW_UNRESOLVED_DEPENDENCIES: 'true',
  };

  runCommand('npx', ['vite', 'build'], { env: buildEnv });

  const indexHtml = path.join(projectDir, 'dist', 'index.html');
  if (!fs.existsSync(indexHtml)) {
    throw new Error('Vite build не создал dist/index.html!');
  }
  log(`[Успешно] Веб-интерфейс v${version} скомпилирован в dist/`, colors.green);

  // 4. Compile Windows EXE with Electron Builder
  log(`\n[4/4] Компиляция Windows .EXE v${version} (Installer + Portable) через Electron Builder...`, colors.cyan);

  // Stop any running instances of Arma Commander or stuck makensis.exe that could lock output files in release/
  if (process.platform === 'win32') {
    const procsToKill = [
      'Arma Commander RCON.exe',
      'Arma Commander Server.exe',
      'Arma-Commander-Server.exe',
      `Arma-Commander-Setup-${version}.exe`,
      `Arma-Commander-Server-Setup-${version}.exe`,
      `Arma-Commander-Portable-${version}.exe`,
      'makensis.exe',
    ];
    for (const procName of procsToKill) {
      try {
        spawnSync('taskkill', ['/F', '/IM', procName, '/T'], { stdio: 'ignore', shell: true });
      } catch {}
    }
  }

  const releaseDir = path.join(projectDir, 'release');
  if (!fs.existsSync(releaseDir)) {
    fs.mkdirSync(releaseDir, { recursive: true });
  } else {
    // Clean or rename existing target files so makensis.exe never fails with "Can't open output file"
    const oldTrashDir = path.join(releaseDir, `.old_${Date.now()}`);
    const entries = fs.readdirSync(releaseDir);
    for (const entry of entries) {
      if (entry.startsWith('.old_')) {
        try {
          fs.rmSync(path.join(releaseDir, entry), { recursive: true, force: true });
        } catch {}
        continue;
      }
      const fullPath = path.join(releaseDir, entry);
      const isTargetFile =
        entry.includes(version) ||
        entry.endsWith('.nsis.7z') ||
        entry.endsWith('.blockmap') ||
        entry.includes('__uninstaller') ||
        entry === 'win-unpacked';
      if (isTargetFile) {
        try {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } catch {
          // If locked by Windows Explorer / Defender, rename it out of the way (Windows allows renaming locked EXEs)
          try {
            if (!fs.existsSync(oldTrashDir)) fs.mkdirSync(oldTrashDir, { recursive: true });
            fs.renameSync(fullPath, path.join(oldTrashDir, entry));
          } catch {}
        }
      }
    }
  }

  // Build Portable and NSIS sequentially to avoid parallel makensis.exe + Windows Defender file lock conflicts
  const runElectronBuilderWithMirrorFallback = async (targetArgs, label) => {
    try {
      runCommand('npx', ['electron-builder', ...targetArgs], { env: buildEnv });
      return;
    } catch (firstErr) {
      log(`  [Предупреждение] Ошибка сборки ${label}. Проверяем альтернативные зеркала Electron...`, colors.yellow);
    }

    for (const mirror of ELECTRON_MIRRORS.filter((m) => m.electronMirror)) {
      const retryEnv = {
        ...buildEnv,
        ELECTRON_MIRROR: mirror.electronMirror,
        ELECTRON_BUILDER_BINARIES_MIRROR: mirror.builderBinariesMirror,
        npm_config_electron_mirror: mirror.electronMirror,
      };
      log(`  -> Повторная попытка ${label} через ${mirror.name}...`, colors.cyan);
      await new Promise((r) => setTimeout(r, 2000));
      try {
        runCommand('npx', ['electron-builder', ...targetArgs], { env: retryEnv });
        return;
      } catch {}
    }

    throw new Error(`Не удалось собрать ${label} через Electron Builder ни на одном зеркале.`);
  };

  log('  -> Сборка Portable-версии (Arma-Commander-Portable)...', colors.cyan);
  await runElectronBuilderWithMirrorFallback(['--win', 'portable', '--x64', '--publish', 'never'], 'Portable');

  // Brief pause so Windows Defender finishes scanning the Portable EXE before NSIS makensis.exe writes Setup EXE
  await new Promise((r) => setTimeout(r, 1500));

  try {
    log('  -> Сборка установочной версии (Arma-Commander-Setup)...', colors.cyan);
    await runElectronBuilderWithMirrorFallback(['--win', 'nsis', '--x64', '--publish', 'never'], 'Setup');
  } catch (errNsis) {
    log(`  [Предупреждение] Файл Setup временно заблокирован антивирусом/проводником. Освобождаем и повторяем через 3 сек...`, colors.yellow);
    const lockedSetupPath = path.join(releaseDir, `Arma-Commander-Setup-${version}.exe`);
    const lockedUninstPath = path.join(releaseDir, `Arma-Commander-Setup-${version}.__uninstaller.exe`);
    for (const p of [lockedSetupPath, lockedUninstPath]) {
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch {
          try {
            fs.renameSync(p, `${p}.locked_${Date.now()}`);
          } catch {}
        }
      }
    }
    await new Promise((r) => setTimeout(r, 3000));
    await runElectronBuilderWithMirrorFallback(['--win', 'nsis', '--x64', '--publish', 'never'], 'Setup');
  }

  // Clean only unpacked client temp directory before packaging Server Setup installer (KEEP .blockmap & latest.yml!)
  for (const dirOrFile of fs.readdirSync(releaseDir)) {
    if (
      dirOrFile === 'win-unpacked' ||
      dirOrFile.endsWith('.nsis.7z') ||
      dirOrFile.includes('__uninstaller')
    ) {
      try {
        fs.rmSync(path.join(releaseDir, dirOrFile), { recursive: true, force: true });
      } catch {}
    }
  }

  // Build dedicated Server NSIS Setup Installer (Arma-Commander-Server-Setup-<version>.exe + .blockmap + server.yml)
  const serverRoleMarkerPath = path.join(projectDir, 'electron', 'server-role.json');
  const serverBuilderConfigPath = path.join(projectDir, 'electron-builder-server.json');
  try {
    fs.writeFileSync(
      serverRoleMarkerPath,
      JSON.stringify({ role: 'server', version, builtAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
    const basePublish = Array.isArray(pkg.build.publish) && pkg.build.publish[0]
      ? { ...pkg.build.publish[0], channel: 'server' }
      : {
          provider: 'github',
          owner: 'Positive-admin',
          repo: 'arma-commander-rcon',
          releaseType: 'release',
          channel: 'server',
        };
    const serverBuilderConfig = {
      appId: 'com.armacommander.server',
      productName: 'Arma Commander Server',
      executableName: 'Arma-Commander-Server',
      copyright: 'Copyright (c) 2026 Arma Commander Contributors',
      asar: true,
      compression: 'normal',
      removePackageScripts: true,
      directories: { output: 'release' },
      files: ['dist/**/*', 'electron/**/*', 'public/**/*', 'package.json'],
      publish: [basePublish],
      win: {
        ...(iconPath ? { icon: iconPath } : {}),
        target: [{ target: 'nsis', arch: ['x64'] }],
      },
      nsis: {
        oneClick: false,
        allowToChangeInstallationDirectory: true,
        artifactName: 'Arma-Commander-Server-Setup-${version}.${ext}',
        shortcutName: 'Arma Commander Server',
        uninstallDisplayName: 'Arma Commander Server',
      },
    };
    fs.writeFileSync(serverBuilderConfigPath, JSON.stringify(serverBuilderConfig, null, 2), 'utf8');

    await new Promise((r) => setTimeout(r, 1500));
    try {
      log('  -> Сборка установочной серверной версии (Arma-Commander-Server-Setup + server.yml)...', colors.cyan);
      await runElectronBuilderWithMirrorFallback(
        ['--win', 'nsis', '--x64', '--publish', 'never', '--config', 'electron-builder-server.json'],
        'Server Setup'
      );
    } catch (errSrvNsis) {
      log('  [Предупреждение] Файл Server Setup временно заблокирован антивирусом/проводником. Повтор через 3 сек...', colors.yellow);
      const lockedSrvSetup = path.join(releaseDir, `Arma-Commander-Server-Setup-${version}.exe`);
      const lockedSrvUninst = path.join(releaseDir, `Arma-Commander-Server-Setup-${version}.__uninstaller.exe`);
      for (const p of [lockedSrvSetup, lockedSrvUninst]) {
        if (fs.existsSync(p)) {
          try { fs.unlinkSync(p); } catch {
            try { fs.renameSync(p, `${p}.locked_${Date.now()}`); } catch {}
          }
        }
      }
      await new Promise((r) => setTimeout(r, 3000));
      await runElectronBuilderWithMirrorFallback(
        ['--win', 'nsis', '--x64', '--publish', 'never', '--config', 'electron-builder-server.json'],
        'Server Setup'
      );
    }
  } finally {
    for (const tmpPath of [serverRoleMarkerPath, serverBuilderConfigPath]) {
      if (fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    }
  }

  // Check generated EXE & differential updater files (.blockmap, latest.yml, server.yml)
  const releaseFiles = fs.readdirSync(releaseDir);
  const exeFiles = releaseFiles.filter(
    (f) =>
      f.toLowerCase().endsWith('.exe') &&
      !f.toLowerCase().includes('unins') &&
      !f.toLowerCase().includes('.locked_')
  );

  if (exeFiles.length === 0) {
    throw new Error('Electron Builder не создал .exe файлов в папке release/!');
  }

  log('\n=====================================================================', colors.green);
  log('   СБОРКА УСПЕШНО ЗАВЕРШЕНА (КЛИЕНТ + СЕРВЕР 24/7)!', colors.green);
  log('=====================================================================', colors.green);
  log(`Готовые файлы для загрузки в GitHub Releases находятся в папке: ${releaseDir}`, colors.yellow);
  for (const f of exeFiles) {
    const stat = fs.statSync(path.join(releaseDir, f));
    log(`  ✓ ${f} (${(stat.size / 1024 / 1024).toFixed(2)} МБ)`, colors.green);
  }
  log('\nРекомендуемый источник загрузки релизов (GitHub Releases или Яндекс.Диск): https://disk.yandex.ru/d/YOUR_PUBLIC_FOLDER', colors.cyan);

  // Open release directory in Windows Explorer if possible
  if (process.platform === 'win32') {
    try {
      spawnSync('explorer', [releaseDir], { shell: true });
    } catch {}
  }
}

main().catch((err) => {
  log('\n=====================================================================', colors.red);
  log('   [ОШИБКА СБОРКИ]', colors.red);
  log('=====================================================================', colors.red);
  log(err.stack || err.message || String(err), colors.red);
  log('\nПожалуйста, устраните указанную выше причину и повторите запуск.', colors.yellow);
  process.exit(1);
});
