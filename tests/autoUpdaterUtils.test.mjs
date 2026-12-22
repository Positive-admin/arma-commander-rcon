import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  parseUpdaterFeedConfig,
  getUpdaterCapabilities,
} = require('../electron/modules/autoUpdaterUtils.cjs');

test('parseUpdaterFeedConfig parses GitHub URLs with separate Client (latest) and Server (server) channels', () => {
  assert.deepEqual(parseUpdaterFeedConfig('https://github.com/acme-org/arma-commander-rcon'), {
    provider: 'github',
    owner: 'acme-org',
    repo: 'arma-commander-rcon',
    releaseType: 'release',
    channel: 'latest',
  });

  assert.deepEqual(
    parseUpdaterFeedConfig('https://github.com/acme-org/arma-commander-rcon/releases/latest', { channel: 'server' }),
    {
      provider: 'github',
      owner: 'acme-org',
      repo: 'arma-commander-rcon',
      releaseType: 'release',
      channel: 'server',
    }
  );
});

test('parseUpdaterFeedConfig rejects placeholder GitHub URLs, Yandex.Disk and FTP links', () => {
  assert.equal(parseUpdaterFeedConfig('https://github.com/YOUR_GITHUB_USERNAME/arma-commander-rcon'), null);
  assert.equal(parseUpdaterFeedConfig('https://github.com/username/repository/releases'), null);
  assert.equal(parseUpdaterFeedConfig('https://disk.yandex.ru/d/YOUR_PUBLIC_FOLDER'), null);
  assert.equal(parseUpdaterFeedConfig('ftp://example.com/updates'), null);
  assert.equal(parseUpdaterFeedConfig(''), null);
});

test('parseUpdaterFeedConfig supports generic HTTPS update server hosting latest.yml / server.yml + blockmap', () => {
  assert.deepEqual(parseUpdaterFeedConfig('https://updates.example.com/arma/latest.yml'), {
    provider: 'generic',
    url: 'https://updates.example.com/arma',
    channel: 'latest',
  });

  assert.deepEqual(
    parseUpdaterFeedConfig('https://updates.example.com/arma/server.yml', { channel: 'server' }),
    {
      provider: 'generic',
      url: 'https://updates.example.com/arma',
      channel: 'server',
    }
  );
});

test('getUpdaterCapabilities enables differential auto-update for both Client and Server NSIS installs (not dev or portable)', () => {
  const clientCaps = getUpdaterCapabilities({ isPackaged: true, env: {}, platform: 'win32', appMode: 'client' });
  assert.equal(clientCaps.canAutoUpdate, true);
  assert.equal(clientCaps.supportsBlockmapDelta, true);
  assert.equal(clientCaps.channel, 'latest');
  assert.equal(clientCaps.appMode, 'client');

  const serverCaps = getUpdaterCapabilities({ isPackaged: true, env: {}, platform: 'win32', appMode: 'server' });
  assert.equal(serverCaps.canAutoUpdate, true);
  assert.equal(serverCaps.supportsBlockmapDelta, true);
  assert.equal(serverCaps.channel, 'server');
  assert.equal(serverCaps.appMode, 'server');

  const portableCaps = getUpdaterCapabilities({
    isPackaged: true,
    env: { PORTABLE_EXECUTABLE_FILE: 'C:\\Tools\\Arma-Commander-Portable-0.4.6.exe' },
    platform: 'win32',
  });
  assert.equal(portableCaps.canAutoUpdate, false);
  assert.equal(portableCaps.isPortable, true);

  const devCaps = getUpdaterCapabilities({ isPackaged: false, env: {}, platform: 'win32' });
  assert.equal(devCaps.canAutoUpdate, false);
  assert.equal(devCaps.isPackaged, false);
});
