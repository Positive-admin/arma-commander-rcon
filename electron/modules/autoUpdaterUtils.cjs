'use strict';

/**
 * ELECTRON-UPDATER FEED & CAPABILITIES HELPER
 *
 * Parses GitHub Releases URLs and Generic HTTP(S) feed URLs for `electron-updater`,
 * enabling classic differential `.blockmap` delta updates without re-downloading
 * the full installer.
 *
 * Supports separate channels inside a single GitHub Release:
 *   - Client (`latest`): reads `latest.yml` + `Arma-Commander-Setup-<ver>.exe.blockmap`
 *   - Server (`server`): reads `server.yml` + `Arma-Commander-Server-Setup-<ver>.exe.blockmap`
 */

function normalizeChannel(channel) {
  const clean = String(channel || 'latest').trim().toLowerCase();
  if (clean === 'server') return 'server';
  return 'latest';
}

function parseUpdaterFeedConfig(rawUrl, options = {}) {
  const input = String(rawUrl || '').trim();
  if (!input) return null;

  const channel = normalizeChannel(options.channel);

  // Reject Yandex.Disk / FTP links that do not support electron-updater YAML + HTTP Range (.blockmap)
  if (/^(?:ftp|ftps):\/\//i.test(input)) return null;
  if (/(?:disk\.yandex\.|yadi\.sk)/i.test(input)) return null;

  // Match GitHub repository or releases URL:
  //   https://github.com/owner/repo
  //   https://github.com/owner/repo/releases
  //   https://github.com/owner/repo/releases/latest
  const ghMatch = input.match(
    /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/releases(?:\/.*)?)?\/?$/i
  );
  if (ghMatch) {
    const owner = ghMatch[1];
    const repo = ghMatch[2];
    if (
      !owner ||
      !repo ||
      /^YOUR_GITHUB/i.test(owner) ||
      /^username$/i.test(owner) ||
      /^repository$/i.test(repo) ||
      /^repo$/i.test(repo)
    ) {
      return null;
    }
    return {
      provider: 'github',
      owner,
      repo,
      releaseType: 'release',
      channel,
    };
  }

  // Match Generic HTTP(S) update server hosting latest.yml / server.yml + Setup.exe + .blockmap
  if (/^https?:\/\/[^/\s]+/i.test(input)) {
    const normalizedUrl = input.replace(/\/(?:latest|server)\.yml$/i, '').replace(/\/+$/, '');
    return {
      provider: 'generic',
      url: normalizedUrl,
      channel,
    };
  }

  return null;
}

function getUpdaterCapabilities({
  isPackaged = false,
  env = process.env,
  platform = process.platform,
  appMode = 'client',
} = {}) {
  const isPortable = Boolean(env && (env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_EXECUTABLE_DIR));
  const isSupportedOs = platform === 'win32' || platform === 'darwin' || platform === 'linux';
  const canAutoUpdate = Boolean(isPackaged && !isPortable && isSupportedOs);
  const channel = appMode === 'server' ? 'server' : 'latest';

  let reason = '';
  if (!isPackaged) {
    reason = 'Автообновление работает в установленной Windows-сборке (Setup .EXE).';
  } else if (isPortable) {
    reason = 'Portable-версия обновляется заменой файла вручную (для автообновления патчами установите Setup-версию).';
  }

  return {
    canAutoUpdate,
    isPackaged: Boolean(isPackaged),
    isPortable,
    supportsBlockmapDelta: canAutoUpdate,
    channel,
    appMode: appMode === 'server' ? 'server' : 'client',
    reason,
  };
}

module.exports = {
  normalizeChannel,
  parseUpdaterFeedConfig,
  getUpdaterCapabilities,
};
