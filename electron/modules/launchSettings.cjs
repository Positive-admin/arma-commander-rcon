'use strict';

/**
 * WINDOWS / CROSS-PLATFORM AUTO-START & LAUNCH SETTINGS MODULE
 *
 * Fixes critical issues with Electron auto-start on Windows:
 * 1. Portable EXEs extract into a temp directory (`process.execPath`), which is deleted
 *    on reboot; we resolve `process.env.PORTABLE_EXECUTABLE_FILE` first!
 * 2. Writes/reads directly from HKCU\Software\Microsoft\Windows\CurrentVersion\Run
 *    via `reg.exe` so checkboxes reflect the true Windows startup entry and persist
 *    across reboots even with custom args (`--hidden`, `--server`, `--node`).
 * 3. Persists local preference state atomically in `userData/arma-launch-settings.json`.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { atomicWriteFileSync } = require('./securityUtils.cjs');

const WINDOWS_RUN_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const WINDOWS_STARTUP_APPROVED_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';

function getRegistryValueName(role = 'client') {
  if (role === 'server') return 'ArmaCommanderServer';
  if (role === 'node') return 'ArmaCommanderNode';
  return 'ArmaCommanderRCON';
}

/**
 * Resolves the permanent executable path that survives Windows reboot.
 * For Portable Electron builds, PORTABLE_EXECUTABLE_FILE is the actual `.exe`
 * chosen by the user, whereas `process.execPath` is a temporary unpacked path.
 */
function resolvePersistentExecutablePath(env = process.env, execPath = process.execPath) {
  const portablePath = String(env.PORTABLE_EXECUTABLE_FILE || '').trim();
  if (portablePath) {
    return path.resolve(portablePath);
  }
  return path.resolve(String(execPath || ''));
}

function buildStartupArgs({ role = 'client', startMinimized = false, hasPackagedRoleMarker = false } = {}) {
  const args = [];
  if (!hasPackagedRoleMarker) {
    if (role === 'server') args.push('--server');
    else if (role === 'node') args.push('--node');
  }
  if (startMinimized) {
    args.push('--hidden');
  }
  return args;
}

function formatWindowsRunCommand(exePath, args = []) {
  const quotedExe = `"${String(exePath || '').replace(/"/g, '')}"`;
  if (!Array.isArray(args) || args.length === 0) return quotedExe;
  const cleanArgs = args.map((a) => String(a || '').trim()).filter(Boolean);
  return cleanArgs.length > 0 ? `${quotedExe} ${cleanArgs.join(' ')}` : quotedExe;
}

function parseWindowsRegQueryValue(stdout, valueName) {
  const text = String(stdout || '');
  const lines = text.split(/\r?\n/);
  const escaped = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`^\\s*${escaped}\\s+REG_\\w+\\s+(.+?)\\s*$`, 'i');
  for (const line of lines) {
    const m = line.match(rx);
    if (m && m[1]) {
      return m[1].trim();
    }
  }
  return '';
}

function readWindowsRunRegistryEntry(valueName, execSyncImpl = execFileSync) {
  try {
    const out = execSyncImpl('reg.exe', ['query', WINDOWS_RUN_REG_KEY, '/v', valueName], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const command = parseWindowsRegQueryValue(out, valueName);
    if (!command) return { exists: false, command: '', hasHiddenFlag: false };
    return {
      exists: true,
      command,
      hasHiddenFlag: /(?:^|\s)--hidden(?:\s|$)/i.test(command),
    };
  } catch {
    return { exists: false, command: '', hasHiddenFlag: false };
  }
}

function writeWindowsRunRegistryEntry(valueName, commandStr, execSyncImpl = execFileSync) {
  execSyncImpl(
    'reg.exe',
    ['add', WINDOWS_RUN_REG_KEY, '/v', valueName, '/t', 'REG_SZ', '/d', commandStr, '/f'],
    {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  // Ensure Task Manager StartupApproved does not keep this entry disabled from an older toggle
  try {
    execSyncImpl('reg.exe', ['delete', WINDOWS_STARTUP_APPROVED_KEY, '/v', valueName, '/f'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    // Ignore if value was not in StartupApproved
  }
}

function deleteWindowsRunRegistryEntry(valueName, execSyncImpl = execFileSync) {
  try {
    execSyncImpl('reg.exe', ['delete', WINDOWS_RUN_REG_KEY, '/v', valueName, '/f'], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    // Already absent
  }
}

function getLaunchSettingsFilePath(userDataDir) {
  return path.join(userDataDir, 'arma-launch-settings.json');
}

function readPersistedLaunchSettings(userDataDir) {
  try {
    const filePath = getLaunchSettingsFilePath(userDataDir);
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        const openAtLogin = Boolean(parsed.openAtLogin);
        return {
          openAtLogin,
          startMinimized: openAtLogin ? Boolean(parsed.startMinimized) : false,
        };
      }
    }
  } catch {}
  return { openAtLogin: false, startMinimized: false };
}

function savePersistedLaunchSettings(userDataDir, settings) {
  try {
    const openAtLogin = Boolean(settings.openAtLogin);
    const startMinimized = openAtLogin ? Boolean(settings.startMinimized) : false;
    atomicWriteFileSync(
      getLaunchSettingsFilePath(userDataDir),
      JSON.stringify(
        {
          openAtLogin,
          startMinimized,
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {}
}

/**
 * Reads current startup configuration, verifying the live OS registry entry on Windows.
 */
function getLaunchSettingsState(options = {}) {
  const {
    platform = process.platform,
    userDataDir = process.cwd(),
    role = 'client',
    hasPackagedRoleMarker = false,
    env = process.env,
    execPath = process.execPath,
    electronApp = null,
    execSyncImpl = execFileSync,
  } = options;

  const exePath = resolvePersistentExecutablePath(env, execPath);
  const valueName = getRegistryValueName(role);
  const persisted = readPersistedLaunchSettings(userDataDir);

  if (platform === 'win32') {
    const regState = readWindowsRunRegistryEntry(valueName, execSyncImpl);
    if (regState.exists) {
      return {
        success: true,
        openAtLogin: true,
        startMinimized: regState.hasHiddenFlag,
        executablePath: exePath,
        registryKey: `${WINDOWS_RUN_REG_KEY}\\${valueName}`,
      };
    }

    // Check legacy Electron loginItemSettings entry (e.g. from older versions)
    if (electronApp && typeof electronApp.getLoginItemSettings === 'function') {
      try {
        const legacy = electronApp.getLoginItemSettings({ path: exePath });
        if (legacy && legacy.openAtLogin) {
          return {
            success: true,
            openAtLogin: true,
            startMinimized: Boolean(persisted.startMinimized),
            executablePath: exePath,
            registryKey: `${WINDOWS_RUN_REG_KEY}\\${valueName}`,
          };
        }
      } catch {}
    }

    return {
      success: true,
      openAtLogin: false,
      startMinimized: false,
      executablePath: exePath,
      registryKey: `${WINDOWS_RUN_REG_KEY}\\${valueName}`,
    };
  }

  // macOS / Linux fallback via Electron API
  if (electronApp && typeof electronApp.getLoginItemSettings === 'function') {
    try {
      const args = buildStartupArgs({
        role,
        startMinimized: persisted.startMinimized,
        hasPackagedRoleMarker,
      });
      const st = electronApp.getLoginItemSettings({ path: exePath, args });
      const openAtLogin = Boolean(st && st.openAtLogin);
      return {
        success: true,
        openAtLogin,
        startMinimized: openAtLogin ? Boolean(persisted.startMinimized) : false,
        executablePath: exePath,
      };
    } catch {}
  }

  return {
    success: true,
    openAtLogin: persisted.openAtLogin,
    startMinimized: persisted.startMinimized,
    executablePath: exePath,
  };
}

/**
 * Applies and verifies OS auto-start settings (HKCU\...\Run on Windows).
 */
function applyLaunchSettingsState(nextSettings = {}, options = {}) {
  const {
    platform = process.platform,
    userDataDir = process.cwd(),
    role = 'client',
    hasPackagedRoleMarker = false,
    env = process.env,
    execPath = process.execPath,
    electronApp = null,
    execSyncImpl = execFileSync,
  } = options;

  const openAtLogin = Boolean(nextSettings.openAtLogin);
  const startMinimized = openAtLogin ? Boolean(nextSettings.startMinimized) : false;
  const exePath = resolvePersistentExecutablePath(env, execPath);
  const valueName = getRegistryValueName(role);
  const args = buildStartupArgs({ role, startMinimized, hasPackagedRoleMarker });

  if (platform === 'win32') {
    // Clean up any duplicate Electron-managed login item entry so Windows never launches 2 copies
    if (electronApp && typeof electronApp.setLoginItemSettings === 'function') {
      try {
        electronApp.setLoginItemSettings({ openAtLogin: false, path: process.execPath });
        if (exePath !== process.execPath) {
          electronApp.setLoginItemSettings({ openAtLogin: false, path: exePath });
        }
      } catch {}
    }

    try {
      if (openAtLogin) {
        const commandStr = formatWindowsRunCommand(exePath, args);
        writeWindowsRunRegistryEntry(valueName, commandStr, execSyncImpl);
      } else {
        deleteWindowsRunRegistryEntry(valueName, execSyncImpl);
      }

      // Verify directly from Windows registry
      const verified = readWindowsRunRegistryEntry(valueName, execSyncImpl);
      if (openAtLogin && !verified.exists) {
        return {
          success: false,
          openAtLogin: false,
          startMinimized: false,
          error: 'Windows не подтвердил запись автозапуска в реестре HKCU\\...\\Run.',
        };
      }

      const finalState = {
        openAtLogin: verified.exists,
        startMinimized: verified.exists ? verified.hasHiddenFlag : false,
      };
      savePersistedLaunchSettings(userDataDir, finalState);
      return {
        success: true,
        ...finalState,
        executablePath: exePath,
        command: verified.command || '',
        registryKey: `${WINDOWS_RUN_REG_KEY}\\${valueName}`,
      };
    } catch (err) {
      return {
        success: false,
        openAtLogin: false,
        startMinimized: false,
        error: `Не удалось обновить автозапуск Windows: ${err && err.message ? err.message : String(err)}`,
      };
    }
  }

  // macOS / Linux
  try {
    if (electronApp && typeof electronApp.setLoginItemSettings === 'function') {
      electronApp.setLoginItemSettings({
        openAtLogin,
        path: exePath,
        args,
        openAsHidden: startMinimized,
      });
    }
    savePersistedLaunchSettings(userDataDir, { openAtLogin, startMinimized });
    return {
      success: true,
      openAtLogin,
      startMinimized,
      executablePath: exePath,
    };
  } catch (err) {
    return {
      success: false,
      openAtLogin: false,
      startMinimized: false,
      error: err && err.message ? err.message : String(err),
    };
  }
}

module.exports = {
  WINDOWS_RUN_REG_KEY,
  getRegistryValueName,
  resolvePersistentExecutablePath,
  buildStartupArgs,
  formatWindowsRunCommand,
  parseWindowsRegQueryValue,
  readWindowsRunRegistryEntry,
  writeWindowsRunRegistryEntry,
  deleteWindowsRunRegistryEntry,
  getLaunchSettingsState,
  applyLaunchSettingsState,
};
