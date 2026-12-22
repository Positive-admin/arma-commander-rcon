const { app, BrowserWindow, shell, Menu, Tray, nativeImage, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const { hashPasswordScrypt, atomicWriteFileSync, getAppPackageVersion } = require('./modules/securityUtils.cjs');
const { getLaunchSettingsState, applyLaunchSettingsState } = require('./modules/launchSettings.cjs');
const { parseUpdaterFeedConfig, getUpdaterCapabilities } = require('./modules/autoUpdaterUtils.cjs');
const startedHiddenAtBoot = process.argv.includes('--hidden');
const exeBaseName = path.basename(process.execPath || '').toLowerCase();
const portableExeName = path.basename(process.env.PORTABLE_EXECUTABLE_FILE || '').toLowerCase();
const portableAppName = String(process.env.PORTABLE_EXECUTABLE_APP_FILENAME || '').toLowerCase();
const hasPackagedServerMarker = fs.existsSync(path.join(__dirname, 'server-role.json'));
const hasPackagedNodeMarker = fs.existsSync(path.join(__dirname, 'node-role.json'));
const isNodeAgentProcess =
  hasPackagedNodeMarker ||
  process.argv.includes('--node') ||
  String(process.env.ARMA_APP_ROLE || '').toLowerCase() === 'node' ||
  String(process.env.ARMA_ROLE || '').toLowerCase() === 'node' ||
  exeBaseName.includes('arma-commander-node') ||
  exeBaseName.includes('arma commander node') ||
  portableExeName.includes('arma-commander-node') ||
  portableAppName.includes('arma-commander-node');

const isServerHostProcess =
  !isNodeAgentProcess &&
  (hasPackagedServerMarker ||
    process.argv.includes('--server') ||
    String(process.env.ARMA_APP_ROLE || '').toLowerCase() === 'server' ||
    String(process.env.ARMA_ROLE || '').toLowerCase() === 'server' ||
    exeBaseName.includes('arma-commander-server') ||
    exeBaseName.includes('arma commander server') ||
    portableExeName.includes('arma-commander-server') ||
    portableAppName.includes('arma-commander-server'));

if (isNodeAgentProcess) {
  try {
    app.setPath('userData', path.join(app.getPath('appData'), 'arma-commander-node'));
  } catch {}
} else if (isServerHostProcess) {
  try {
    app.setPath('userData', path.join(app.getPath('appData'), 'arma-commander-server'));
  } catch {}
}

let activeServerPort = 3000;
let mainStartupBindError = '';
let backgroundNodeAgent = null;

// Handle --reset-master-password CLI flag
if (process.argv.includes('--reset-master-password')) {
  (async () => {
    try {
      const readline = require('readline');
      const crypto = require('crypto');
      const mysql = require('mysql2/promise');
      const { decryptVaultFile } = require('../src/server/bootstrap');

      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });

      const question = (query) => new Promise((resolve) => rl.question(query, resolve));

      console.log('=== ARMA COMMANDER: Сброс пароля Мастер-Администратора ===');
      const login = await question('Введите логин Мастер-Администратора: ');
      const newPassword = await question('Введите новый пароль: ');
      rl.close();

      if (!login || !newPassword) {
        console.error('❌ Ошибка: логин и пароль не могут быть пустыми.');
        process.exit(1);
      }

      const baseDir = process.env.ARMA_DATA_DIR || process.cwd();
      const vaultPath = path.join(baseDir, 'db-config.vault');
      let dbConfig = {
        host: process.env.ARMA_DB_HOST || '127.0.0.1',
        port: Number(process.env.ARMA_DB_PORT) || 3306,
        user: process.env.ARMA_DB_USER || 'root',
        password: process.env.ARMA_DB_PASSWORD || '',
        database: process.env.ARMA_DB_NAME || 'arma_commander',
      };

      const vaultData = decryptVaultFile(vaultPath);
      if (vaultData && vaultData.host && vaultData.user && vaultData.database) {
        dbConfig = {
          host: String(vaultData.host),
          port: Number(vaultData.port) || 3306,
          user: String(vaultData.user),
          password: String(vaultData.password || ''),
          database: String(vaultData.database),
        };
      }

      const connection = await mysql.createConnection({
        ...dbConfig,
        connectTimeout: 5000,
      });

      const passwordHash = hashPasswordScrypt(String(newPassword));

      // Update in arma_admins
      const [res1] = await connection.execute(
        'UPDATE `arma_admins` SET `password_hash` = ? WHERE `login` = ? AND (`role` = "master" OR `is_master` = 1)',
        [passwordHash, String(login).trim()]
      );

      // Also update in admin_accounts fallback
      let updatedCount = Number(res1?.affectedRows || 0);
      if (updatedCount === 0) {
        const [res2] = await connection.execute(
          'UPDATE `admin_accounts` SET `password_hash` = ? WHERE `login` = ? AND (`role` = "master" OR `is_master` = 1)',
          [passwordHash, String(login).trim()]
        );
        updatedCount += Number(res2?.affectedRows || 0);
      }

      await connection.end();

      if (updatedCount > 0) {
        console.log('✅ Пароль обновлен');
        process.exit(0);
      } else {
        console.error(`❌ Ошибка: Мастер-администратор с логином "${login}" не найден в базе данных.`);
        process.exit(1);
      }
    } catch (err) {
      console.error('❌ Ошибка сброса пароля:', err?.message || err);
      process.exit(1);
    }
  })();
} else {
  // Normal app flow continues
}

function getServerEngineModule() {
  if (!isServerHostProcess) return null;
  if (!process.env.ARMA_DATA_DIR) {
    try {
      const candidateDir = process.env.PORTABLE_EXECUTABLE_DIR || (app.isPackaged ? app.getPath('userData') : process.cwd());
      if (candidateDir) {
        fs.mkdirSync(candidateDir, { recursive: true });
        process.env.ARMA_DATA_DIR = candidateDir;
      }
    } catch {}
  }
  return require('./rconEngine.cjs');
}

// Chromium & V8 RAM + Disk Footprint optimization flags
const APP_AUTHOR = 'Arma Commander';
try {
  app.commandLine.appendSwitch('js-flags', '--max-old-space-size=768');
  app.commandLine.appendSwitch('renderer-process-limit', '1');
  app.commandLine.appendSwitch('disable-site-isolation-trials');
  app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
  app.commandLine.appendSwitch('disk-cache-size', '10485760'); // Limit Chromium disk cache to 10 MB max
  app.commandLine.appendSwitch('media-cache-size', '5242880'); // Limit media cache to 5 MB max
  let appVersion = getAppPackageVersion('0.4.5');
  try {
    if (!appVersion && typeof app.getVersion === 'function' && app.getVersion()) {
      appVersion = app.getVersion();
    }
  } catch {}

  if (typeof app.setAboutPanelOptions === 'function') {
    app.setAboutPanelOptions({
      applicationName: 'Arma Commander RCON',
      applicationVersion: appVersion,
      copyright: 'Copyright © 2026 Arma Commander Contributors',
      authors: ['Arma Commander Contributors'],
    });
  }

} catch {
  // ignore if called after ready
}

let mainWindow = null;
let bridgeServer = null;
let tray = null;
let isQuittingApp = false;
let minimizeToTrayEnabled = false;

function getTraySettingsFilePath() {
  return path.join(app.getPath('userData'), 'arma-tray-settings.json');
}

let serverModeEnabled = false;

function loadTrayPreference() {
  try {
    const file = getTraySettingsFilePath();
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof parsed.minimizeToTray === 'boolean') minimizeToTrayEnabled = parsed.minimizeToTray;
      if (typeof parsed.serverMode === 'boolean') serverModeEnabled = parsed.serverMode;
    }
  } catch {}
}

function saveTrayPreference(enabled, isServerMode = false) {
  minimizeToTrayEnabled = Boolean(enabled);
  serverModeEnabled = Boolean(isServerMode);
  try {
    atomicWriteFileSync(
      getTraySettingsFilePath(),
      JSON.stringify({ minimizeToTray: minimizeToTrayEnabled, serverMode: serverModeEnabled, updatedAt: new Date().toISOString() }),
      'utf8'
    );
  } catch {}
  if (minimizeToTrayEnabled) ensureSystemTray();
  updateTrayContextMenu();
}

function resolveCustomIconPath() {
  const candidates = [
    path.join(__dirname, '../public/icon.ico'),
    path.join(__dirname, '../public/icon.png'),
    path.join(__dirname, '../dist/icon.ico'),
    path.join(__dirname, '../dist/icon.png'),
    path.join(__dirname, '../icon.ico'),
    path.join(__dirname, '../icon.png'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function createTrayImage() {
  const customPath = resolveCustomIconPath();
  if (customPath) {
    const img = nativeImage.createFromPath(customPath);
    if (!img.isEmpty()) return img.resize({ width: 16, height: 16 });
  }
  // Fallback embedded 16x16 PNG tactical shield icon
  const base64Png =
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAaklEQVQ4T2NkoBAwUqifYdQABgYGBob/DAwM/xkZGRkZGBj+MzExsTIxMfEja2ZiYmJkYmLiR9bMxMTEyMTExI+smYmJiZGJiYkfWTMTExMjExMTP7pmkIG4DWBkZGRkZGBg+E+sAQB8shHxlZ3C0wAAAABJRU5ErkJggg==';
  return nativeImage.createFromDataURL(`data:image/png;base64,${base64Png}`);
}

function showAndFocusMainWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function updateTrayContextMenu(userRole = 'admin') {
  if (!tray) return;
  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Развернуть Arma Commander',
      click: () => showAndFocusMainWindow(),
    },
    {
      label: 'Свернуть в трей',
      click: () => {
        if (mainWindow) mainWindow.hide();
      },
    },
    { type: 'separator' },
    {
      label: 'Режим сервера (запуск в трее)',
      type: 'checkbox',
      checked: serverModeEnabled,
      visible: userRole === 'server',
      click: (item) => {
        saveTrayPreference(minimizeToTrayEnabled, item.checked, userRole);
      },
    },
    {
      label: 'Сворачивать в трей при закрытии',
      type: 'checkbox',
      checked: minimizeToTrayEnabled,
      click: (item) => {
        saveTrayPreference(item.checked, serverModeEnabled, userRole);
      },
    },
    { type: 'separator' },
    {
      label: 'Полный выход из приложения',
      click: () => {
        isQuittingApp = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(contextMenu);
}

function updateNodeAgentTrayMenu(summary = {}) {
  if (!tray) return;
  const statusLabel = summary.connected
    ? `Статус: Подключен к Hub (${summary.wsUrl || 'ws://...:3000/ws/node'})`
    : 'Статус: Ожидание подключения / Реконнект...';
  const contextMenu = Menu.buildFromTemplate([
    {
      label: `Arma Commander Node (${summary.nodeId || 'Node'})`,
      enabled: false,
    },
    {
      label: statusLabel,
      enabled: false,
    },
    {
      label: `Активных игровых серверов: ${summary.activeServersCount ?? 0}`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: 'Переподключить к Управляющему Серверу',
      click: () => {
        if (backgroundNodeAgent) {
          backgroundNodeAgent.stop();
          backgroundNodeAgent.start();
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Выход из агента (Node)',
      click: () => {
        isQuittingApp = true;
        if (backgroundNodeAgent) {
          backgroundNodeAgent.stop();
        }
        app.quit();
      },
    },
  ]);
  tray.setToolTip(
    `Arma Commander Node [${summary.nodeId || 'node'}] — ${
      summary.connected ? 'Онлайн' : 'Реконнект'
    }`
  );
  tray.setContextMenu(contextMenu);
}

function ensureSystemTray(userRole = 'admin') {
  if (tray) return tray;
  try {
    tray = new Tray(createTrayImage());
    if (isNodeAgentProcess || userRole === 'node') {
      tray.setToolTip(`Arma Commander Node — Удаленный агент (Автор: ${APP_AUTHOR})`);
      updateNodeAgentTrayMenu(backgroundNodeAgent ? backgroundNodeAgent.getSummary() : {});
      return tray;
    }
    tray.setToolTip(`Arma Commander — RCON & MySQL Панель (Автор: ${APP_AUTHOR})`);
    updateTrayContextMenu(userRole);
    // ... tray listeners ...
    tray.on('click', () => {
      if (isNodeAgentProcess) return;
      if (mainWindow && mainWindow.isVisible() && !mainWindow.isMinimized()) {
        mainWindow.focus();
      } else {
        showAndFocusMainWindow();
      }
    });
    tray.on('double-click', () => {
      if (isNodeAgentProcess) return;
      showAndFocusMainWindow();
    });
  } catch (err) {
    console.error('Failed to initialize system tray:', err.message);
  }
  return tray;
}

function loadAppContent(win) {
  if (!win || win.isDestroyed()) return;
  const devUrl = process.env.VITE_DEV_SERVER_URL || process.env.ELECTRON_START_URL;
  if (devUrl) {
    win.loadURL(devUrl).catch(() => {});
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html')).catch(() => {});
  }
}

function createWindow(options = {}) {
  const startHidden = Boolean(options.startHidden);
  const customIcon = resolveCustomIconPath();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: !startHidden,
    backgroundColor: '#020617', // Slate-950 dark theme
    title: isServerHostProcess
      ? `Arma Commander Server - Серверная панель (Автор: ${APP_AUTHOR})`
      : `Arma Commander - RCON & MySQL Панель Администрирования (Автор: ${APP_AUTHOR})`,
    ...(customIcon ? { icon: customIcon } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false, // Ensure preload.cjs can read package.json inside app.asar
      webSecurity: false, // Allow local HTTP calls to 127.0.0.1:19845 and Firebase/MySQL APIs from file://
      backgroundThrottling: false,
      spellcheck: false,
    },
    autoHideMenuBar: true,
  });

  // Remove default application menu for a clean full-screen look
  Menu.setApplicationMenu(null);

  // Intercept minimize & close when minimizeToTrayEnabled is enabled; trim cache on every minimize
  mainWindow.on('minimize', (event) => {
    if (mainWindow && mainWindow.webContents && mainWindow.webContents.session) {
      mainWindow.webContents.session.clearCache().catch(() => {});
    }
    if (minimizeToTrayEnabled) {
      event.preventDefault();
      ensureSystemTray();
      mainWindow.hide();
    }
  });

  mainWindow.on('close', (event) => {
    if (minimizeToTrayEnabled && !isQuittingApp) {
      event.preventDefault();
      ensureSystemTray();
      mainWindow.hide();
      if (mainWindow.webContents && mainWindow.webContents.session) {
        mainWindow.webContents.session.clearCache().catch(() => {});
      }
      return false;
    }
  });

  // Open external links (Steam profiles, external URLs) in the user's default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http:') || url.startsWith('https:')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Auto-recover renderer if Chromium process ever crashes or runs out of memory (prevents dark blank window!)
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.warn('[Electron Watchdog] Render process gone:', details && details.reason);
    if (!isQuittingApp && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          loadAppContent(mainWindow);
        }
      }, 600);
    }
  });

  mainWindow.webContents.on('unresponsive', () => {
    console.warn('[Electron Watchdog] Window became unresponsive, attempting reload...');
    if (!isQuittingApp && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.reload();
        }
      }, 2000);
    }
  });

  loadAppContent(mainWindow);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.on('before-quit', () => {
  isQuittingApp = true;
});

// Ensure single instance running
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showAndFocusMainWindow();
  });

  app.whenReady().then(() => {
    loadTrayPreference();
    ensureSystemTray();

    ipcMain.handle('arma:get-app-version', () => {
      try {
        const pkgPath = path.join(__dirname, '../package.json');
        if (fs.existsSync(pkgPath)) {
          const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          if (parsed && parsed.version) {
            return String(parsed.version).trim().replace(/^v/i, '');
          }
        }
      } catch {}
      return (typeof app.getVersion === 'function' ? app.getVersion() : '') || '0.2.8';
    });

    ipcMain.handle('arma:set-minimize-to-tray', (_event, enabled) => {
      saveTrayPreference(Boolean(enabled));
      return { success: true, minimizeToTray: minimizeToTrayEnabled };
    });

    ipcMain.handle('arma:get-minimize-to-tray', () => {
      return { success: true, minimizeToTray: minimizeToTrayEnabled };
    });

    ipcMain.handle('arma:hide-to-tray-now', () => {
      ensureSystemTray();
      if (mainWindow) mainWindow.hide();
      return { success: true };
    });

    ipcMain.handle('arma:trim-memory', async () => {
      try {
        if (mainWindow && mainWindow.webContents && mainWindow.webContents.session) {
          await mainWindow.webContents.session.clearCache();
        }
        if (global.gc) global.gc();
      } catch {
        // ignore
      }
      return { success: true };
    });

    const getLaunchSettingsRuntimeOptions = () => ({
      platform: process.platform,
      userDataDir: app.getPath('userData'),
      role: isNodeAgentProcess ? 'node' : isServerHostProcess ? 'server' : 'client',
      hasPackagedRoleMarker: isNodeAgentProcess ? hasPackagedNodeMarker : hasPackagedServerMarker,
      env: process.env,
      execPath: process.execPath,
      electronApp: app,
    });

    ipcMain.handle('arma:get-launch-settings', () => {
      return getLaunchSettingsState(getLaunchSettingsRuntimeOptions());
    });

    ipcMain.handle('arma:set-launch-settings', (_event, payload) => {
      const next = payload && typeof payload === 'object' ? payload : {};
      return applyLaunchSettingsState(
        {
          openAtLogin: Boolean(next.openAtLogin),
          startMinimized: Boolean(next.startMinimized),
        },
        getLaunchSettingsRuntimeOptions()
      );
    });

    ipcMain.handle('arma:set-auto-start', (_event, enabled) => {
      const current = getLaunchSettingsState(getLaunchSettingsRuntimeOptions());
      const res = applyLaunchSettingsState(
        {
          openAtLogin: Boolean(enabled),
          startMinimized: Boolean(enabled) ? Boolean(current.startMinimized) : false,
        },
        getLaunchSettingsRuntimeOptions()
      );
      return {
        ...res,
        autoStart: Boolean(res.openAtLogin),
      };
    });

    ipcMain.handle('arma:get-auto-start', () => {
      const res = getLaunchSettingsState(getLaunchSettingsRuntimeOptions());
      return {
        ...res,
        autoStart: Boolean(res.openAtLogin),
      };
    });

    ipcMain.handle('arma:get-user-role', async () => {
        return 'admin'; 
    });

    ipcMain.handle('arma:update-user-role', async (_event, newRole) => {
        ensureSystemTray(newRole);
        updateTrayContextMenu(newRole);
        return { success: true };
    });

    let isUpdateDownloadedReady = false;
    let lastConfiguredFeedSignature = '';
    const updaterAppMode = isServerHostProcess ? 'server' : 'client';
    const updaterChannel = isServerHostProcess ? 'server' : 'latest';
    autoUpdater.channel = updaterChannel;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowDowngrade = false;

    function configureUpdaterFeedFromUrl(rawUrl) {
        const feedConfig = parseUpdaterFeedConfig(rawUrl, { channel: updaterChannel });
        if (!feedConfig) return { configured: false, feedConfig: null };
        const sig = JSON.stringify(feedConfig);
        if (sig !== lastConfiguredFeedSignature) {
            autoUpdater.channel = updaterChannel;
            autoUpdater.setFeedURL(feedConfig);
            lastConfiguredFeedSignature = sig;
        }
        return { configured: true, feedConfig };
    }

    ipcMain.handle('arma:get-updater-capabilities', async () => {
        return getUpdaterCapabilities({
            isPackaged: app.isPackaged,
            env: process.env,
            platform: process.platform,
            appMode: updaterAppMode,
        });
    });

    ipcMain.handle('arma:set-update-url', async (_event, updateUrl) => {
        try {
            const caps = getUpdaterCapabilities({
                isPackaged: app.isPackaged,
                env: process.env,
                platform: process.platform,
                appMode: updaterAppMode,
            });
            const { configured, feedConfig } = configureUpdaterFeedFromUrl(updateUrl);
            if (!caps.canAutoUpdate) {
                return { success: true, configured, feedConfig, skippedCheck: true, capabilities: caps };
            }
            if (configured) {
                await autoUpdater.checkForUpdates().catch(() => null);
            }
            return { success: true, configured, feedConfig, capabilities: caps };
        } catch (err) {
            console.error('Failed to set update URL:', err);
            return { success: false, error: err.message };
        }
    });

    function isRetryableNetworkUpdateError(err) {
        const msg = String(err?.message || err || '').toUpperCase();
        return (
            msg.includes('ERR_CONNECTION_RESET') ||
            msg.includes('ECONNRESET') ||
            msg.includes('ETIMEDOUT') ||
            msg.includes('ERR_TIMED_OUT') ||
            msg.includes('ERR_CONNECTION_TIMED_OUT') ||
            msg.includes('ERR_CONNECTION_CLOSED') ||
            msg.includes('ENOTFOUND') ||
            msg.includes('EAI_AGAIN') ||
            msg.includes('ERR_NAME_NOT_RESOLVED') ||
            msg.includes('ERR_TUNNEL_CONNECTION_FAILED') ||
            msg.includes('ERR_SSL')
        );
    }

    ipcMain.handle('arma:check-for-updates', async (_event, updateUrl, fallbackUrl) => {
        try {
            const caps = getUpdaterCapabilities({
                isPackaged: app.isPackaged,
                env: process.env,
                platform: process.platform,
                appMode: updaterAppMode,
            });
            if (!caps.canAutoUpdate) {
                return { success: false, unsupported: true, error: caps.reason, capabilities: caps };
            }
            if (updateUrl) {
                configureUpdaterFeedFromUrl(updateUrl);
            }
            try {
                const result = await autoUpdater.checkForUpdates();
                return {
                    success: true,
                    updateInfo: result ? result.updateInfo : null,
                    capabilities: caps,
                    usedFallback: false,
                };
            } catch (primaryErr) {
                if (fallbackUrl && fallbackUrl !== updateUrl && isRetryableNetworkUpdateError(primaryErr)) {
                    const fb = configureUpdaterFeedFromUrl(fallbackUrl);
                    if (fb.configured) {
                        const fbResult = await autoUpdater.checkForUpdates();
                        return {
                            success: true,
                            updateInfo: fbResult ? fbResult.updateInfo : null,
                            capabilities: caps,
                            usedFallback: true,
                            fallbackUrl,
                        };
                    }
                }
                throw primaryErr;
            }
        } catch (err) {
            console.error('Check for updates error:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('arma:download-update', async (_event, updateUrl, fallbackUrl) => {
        try {
            const caps = getUpdaterCapabilities({
                isPackaged: app.isPackaged,
                env: process.env,
                platform: process.platform,
                appMode: updaterAppMode,
            });
            if (!caps.canAutoUpdate) {
                return { success: false, unsupported: true, error: caps.reason, capabilities: caps };
            }
            const tryDownloadFromUrl = async (targetUrl) => {
                if (targetUrl) {
                    configureUpdaterFeedFromUrl(targetUrl);
                }
                isUpdateDownloadedReady = false;
                const checkRes = await autoUpdater.checkForUpdates();
                if (!checkRes || !checkRes.updateInfo) {
                    throw new Error(
                        `Релиз не найден на сервере обновлений (проверьте наличие ${updaterChannel}.yml и .blockmap).`
                    );
                }
                await autoUpdater.downloadUpdate();
                return checkRes.updateInfo;
            };

            try {
                const info = await tryDownloadFromUrl(updateUrl);
                return { success: true, updateInfo: info, usedFallback: false };
            } catch (primaryErr) {
                if (fallbackUrl && fallbackUrl !== updateUrl && isRetryableNetworkUpdateError(primaryErr)) {
                    console.warn('[AutoUpdater] Primary feed failed with network error, retrying via server fallback:', fallbackUrl);
                    const info = await tryDownloadFromUrl(fallbackUrl);
                    return { success: true, updateInfo: info, usedFallback: true, fallbackUrl };
                }
                throw primaryErr;
            }
        } catch (err) {
            console.error('Download update error:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('arma:open-external-url', async (_event, targetUrl) => {
        try {
            const url = String(targetUrl || 'https://github.com/').trim();
            await shell.openExternal(url);
            return { success: true, url };
        } catch (err) {
            console.error('Open external URL error:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('arma:install-update', async (_event, params = {}) => {
        try {
            if (isUpdateDownloadedReady || params?.applyDownloaded) {
                isQuittingApp = true;
                // Silent in-place NSIS differential update + automatic relaunch
                setImmediate(() => {
                    autoUpdater.quitAndInstall(true, true);
                });
                return { success: true, installingInPlace: true };
            }
            const targetUrl = String(params?.url || 'https://github.com/').trim();
            await shell.openExternal(targetUrl);
            return { success: true, openedExternal: true, url: targetUrl };
        } catch (err) {
            console.error('Install update error:', err);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('arma:get-app-mode', () => {
      let bindError = mainStartupBindError || '';
      if (isServerHostProcess && !bindError) {
        try {
          const eng = getServerEngineModule();
          if (eng && typeof eng.getLastServerBindError === 'function') {
            bindError = eng.getLastServerBindError() || '';
          }
        } catch (err) {
          bindError = err?.message || String(err);
        }
      }
      return {
        mode: isServerHostProcess ? 'server' : 'client',
        serverPort: isServerHostProcess ? activeServerPort : null,
        bindError,
        directSqlAllowed: isServerHostProcess,
        directRconAllowed: isServerHostProcess,
      };
    });

    ipcMain.handle('arma:restart-app', () => {
      try {
        isQuittingApp = true;
        app.relaunch();
        app.exit(0);
      } catch {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.reload();
        }
      }
      return { success: true };
    });

    ipcMain.handle('arma:rcon-command', async (_event, payload) => {
      if (!isServerHostProcess) {
        return {
          success: false,
          authenticated: false,
          blockedByClientIsolation: true,
          error: 'Прямое подключение к RCON и SQL отключено в клиентском режиме. Вызовы выполняются только через сервер.',
          response: '',
          commandResults: {},
          serverMessages: [],
          knownPlayers: [],
          livePlayers: [],
          latencyMs: 0,
        };
      }
      try {
        const eng = getServerEngineModule();
        return await eng.executeDirectRconCommand(payload || {});
      } catch (err) {
        return {
          success: false,
          authenticated: false,
          error: err?.message || 'Ошибка IPC RCON',
          response: '',
          commandResults: {},
          serverMessages: [],
          knownPlayers: [],
          livePlayers: [],
          latencyMs: 0,
        };
      }
    });

    ipcMain.handle('arma:rcon-connect-and-query', async (_event, payload) => {
      if (!isServerHostProcess) {
        return {
          success: false,
          rconAuthenticated: false,
          a2sSuccess: false,
          blockedByClientIsolation: true,
          rconError: 'Прямое подключение к RCON и SQL отключено в клиентском режиме. Вызовы выполняются только через сервер.',
          players: [],
          serverMessages: [],
          playerEvents: [],
          availableMissions: [],
          latencyMs: 0,
        };
      }
      try {
        const eng = getServerEngineModule();
        return await eng.connectAndInspectArmaServer(payload || {});
      } catch (err) {
        return {
          success: false,
          rconAuthenticated: false,
          a2sSuccess: false,
          rconError: err?.message || 'Ошибка IPC RCON Inspect',
          players: [],
          serverMessages: [],
          playerEvents: [],
          availableMissions: [],
          latencyMs: 0,
        };
      }
    });

    ipcMain.handle('arma:rcon-peek-events', async () => {
      if (!isServerHostProcess) {
        return { success: false, blockedByClientIsolation: true, sessions: [], recentEvents: [], timestamp: Date.now() };
      }
      try {
        const eng = getServerEngineModule();
        return eng.peekRconLiveEvents();
      } catch {
        return { success: false, sessions: [], recentEvents: [], timestamp: Date.now() };
      }
    });

    if (isServerHostProcess) {
      try {
        const eng = getServerEngineModule();
        if (eng && typeof eng.setRealtimeEventSink === 'function') {
          eng.setRealtimeEventSink((packet) => {
            try {
              if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
                mainWindow.webContents.send('arma:live-rcon-event', packet);
              }
            } catch {
              // ignore closed window
            }
          });
        }
        const serverPort = Number(process.env.PORT) || (typeof eng.getConfiguredServerPort === 'function' ? eng.getConfiguredServerPort() : 3000) || 3000;
        activeServerPort = serverPort;
        bridgeServer = eng.startLocalBridgeServer(serverPort);
      } catch (e) {
        mainStartupBindError = e?.message || String(e);
        console.error('Failed to start server host engine:', e);
      }
    }

    autoUpdater.on('update-available', (info) => {
        if (mainWindow) mainWindow.webContents.send('arma:update-available', info);
    });

    autoUpdater.on('update-not-available', (info) => {
        if (mainWindow) mainWindow.webContents.send('arma:update-not-available', info);
    });

    autoUpdater.on('download-progress', (progressObj) => {
        if (mainWindow) mainWindow.webContents.send('arma:download-progress', progressObj);
    });

    autoUpdater.on('update-downloaded', (info) => {
        isUpdateDownloadedReady = true;
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('arma:update-downloaded', info);
        }
    });

    autoUpdater.on('error', (err) => {
        if (mainWindow) mainWindow.webContents.send('arma:update-error', err ? err.message : 'Ошибка обновления');
    });

    // При запуске с флагом/ролью node не открываем окно браузера, скрываем dock и запускаем только NodeAgent в фоне с иконкой в трее
    if (isNodeAgentProcess) {
      if (app.dock && typeof app.dock.hide === 'function') {
        app.dock.hide();
      }
      ensureSystemTray('node');
      try {
        const { NodeAgent } = require('./nodeAgentRuntime.cjs');
        backgroundNodeAgent = new NodeAgent({
          userDataPath: app.getPath('userData'),
          onStatusChange: (summary) => {
            updateNodeAgentTrayMenu(summary);
          },
        });
        backgroundNodeAgent.start();
        updateNodeAgentTrayMenu(backgroundNodeAgent.getSummary());
      } catch (err) {
        console.error('[NodeAgent] Failed to initialize background NodeAgent:', err);
      }
      return;
    }

    const shouldStartHidden = Boolean(serverModeEnabled || startedHiddenAtBoot);
    createWindow({ startHidden: shouldStartHidden });
    if (shouldStartHidden && mainWindow) {
      ensureSystemTray(isServerHostProcess ? 'server' : 'admin');
      mainWindow.hide();
    }

    // Periodic gentle memory & Chromium HTTP cache trim every 5 minutes
    const memoryTrimTimer = setInterval(() => {
      try {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && mainWindow.webContents.session) {
          mainWindow.webContents.session.clearCache().catch(() => {});
        }
        if (typeof global.gc === 'function') {
          global.gc();
        }
      } catch {}
    }, 5 * 60 * 1000);
    app.on('before-quit', () => {
      clearInterval(memoryTrimTimer);
      if (backgroundNodeAgent) {
        backgroundNodeAgent.stop();
      }
    });

    app.on('activate', () => {
      if (isNodeAgentProcess) return;
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      } else {
        showAndFocusMainWindow();
      }
    });
  });
}

app.on('window-all-closed', () => {
  // В режиме удаленного агента (node) приложение продолжает работать в фоне через системный трей без окон
  if (isNodeAgentProcess) {
    return;
  }
  if (bridgeServer) {
    try {
      bridgeServer.close();
    } catch {
      // ignore
    }
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

