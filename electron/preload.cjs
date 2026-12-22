const { contextBridge, ipcRenderer } = require('electron');

let appPackageVersion = '1.0.2';
try {
  const path = require('path');
  const fs = require('fs');
  const pkgPath = path.join(__dirname, '../package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (pkg && pkg.version) {
      appPackageVersion = String(pkg.version).trim().replace(/^v/i, '');
    }
  }
} catch {}

// Expose safe desktop environment info, capabilities and updater to the renderer window
contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  platform: process.platform,
  version: appPackageVersion,
  getAppVersion: () => ipcRenderer.invoke('arma:get-app-version'),
  electronVersion: process.versions.electron,
  setMinimizeToTray: (enabled) => ipcRenderer.invoke('arma:set-minimize-to-tray', Boolean(enabled)),
  getMinimizeToTray: () => ipcRenderer.invoke('arma:get-minimize-to-tray'),
  hideToTrayNow: () => ipcRenderer.invoke('arma:hide-to-tray-now'),
  trimMemory: () => ipcRenderer.invoke('arma:trim-memory'),
  setAutoStart: (enabled) => ipcRenderer.invoke('arma:set-auto-start', Boolean(enabled)),
  getAutoStart: () => ipcRenderer.invoke('arma:get-auto-start'),
  getLaunchSettings: () => ipcRenderer.invoke('arma:get-launch-settings'),
  setLaunchSettings: (settings) => ipcRenderer.invoke('arma:set-launch-settings', settings),
  getUserRole: () => ipcRenderer.invoke('arma:get-user-role'),
  updateUserRole: (newRole) => ipcRenderer.invoke('arma:update-user-role', newRole),
  getUpdaterCapabilities: () => ipcRenderer.invoke('arma:get-updater-capabilities'),
  setUpdateUrl: (url) => ipcRenderer.invoke('arma:set-update-url', url),
  checkForUpdates: (url, fallbackUrl) => ipcRenderer.invoke('arma:check-for-updates', url, fallbackUrl),
  downloadUpdate: (url, fallbackUrl) => ipcRenderer.invoke('arma:download-update', url, fallbackUrl),
  installUpdate: (params) => ipcRenderer.invoke('arma:install-update', params),
  onUpdateEvent: (channel, callback) => {
    const validChannels = [
      'arma:update-available',
      'arma:update-not-available',
      'arma:download-progress',
      'arma:update-downloaded',
      'arma:update-error'
    ];
    if (validChannels.includes(channel)) {
      ipcRenderer.on(channel, (_event, ...args) => callback(...args));
    }
  },
  openExternalUrl: (url) => ipcRenderer.invoke('arma:open-external-url', url),
  getAppMode: () => ipcRenderer.invoke('arma:get-app-mode'),
  restartApp: () => ipcRenderer.invoke('arma:restart-app'),
  executeRconCommand: (payload) => ipcRenderer.invoke('arma:rcon-command', payload),
  connectAndQueryServer: (payload) => ipcRenderer.invoke('arma:rcon-connect-and-query', payload),
  peekRconLiveEvents: () => ipcRenderer.invoke('arma:rcon-peek-events'),
  onLiveRconEvent: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, packet) => callback(packet);
    ipcRenderer.on('arma:live-rcon-event', listener);
    return () => {
      try {
        ipcRenderer.removeListener('arma:live-rcon-event', listener);
      } catch {}
    };
  },
});
