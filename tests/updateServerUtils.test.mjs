import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isSafeUpdateAssetFilename,
  listUpdateServerAssets,
  serveUpdateAssetHttp,
} = require('../electron/modules/updateServerUtils.cjs');

test('isSafeUpdateAssetFilename allows only valid release manifests, installers and blockmaps', () => {
  assert.equal(isSafeUpdateAssetFilename('latest.yml'), true);
  assert.equal(isSafeUpdateAssetFilename('server.yml'), true);
  assert.equal(isSafeUpdateAssetFilename('Arma-Commander-Setup-1.0.1.exe'), true);
  assert.equal(isSafeUpdateAssetFilename('Arma-Commander-Setup-1.0.1.exe.blockmap'), true);
  assert.equal(isSafeUpdateAssetFilename('Arma-Commander-Server-Setup-1.0.1.exe'), true);
  assert.equal(isSafeUpdateAssetFilename('Arma-Commander-Server-Setup-1.0.1.exe.blockmap'), true);
  assert.equal(isSafeUpdateAssetFilename('Arma-Commander-Portable-1.0.1.exe'), true);

  // Must strictly reject traversal and unrelated files
  assert.equal(isSafeUpdateAssetFilename('../.env'), false);
  assert.equal(isSafeUpdateAssetFilename('db-config.vault'), false);
  assert.equal(isSafeUpdateAssetFilename('foo/latest.yml'), false);
  assert.equal(isSafeUpdateAssetFilename('malware.exe'), false);
});

test('updateServerUtils auto-generates latest.yml and serves HTTP 206 Partial Content byte ranges for .blockmap delta', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arma-updates-test-'));
  const updatesDir = path.join(tmpDir, 'updates');
  fs.mkdirSync(updatesDir, { recursive: true });

  const sampleExeData = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-MOCK-INSTALLER-PAYLOAD');
  const sampleBlockmap = Buffer.from('MOCK-BLOCKMAP-DATA');
  fs.writeFileSync(path.join(updatesDir, 'Arma-Commander-Setup-1.0.1.exe'), sampleExeData);
  fs.writeFileSync(path.join(updatesDir, 'Arma-Commander-Setup-1.0.1.exe.blockmap'), sampleBlockmap);

  const status = listUpdateServerAssets(updatesDir);
  assert.equal(status.clientVersion, '1.0.1');
  assert.equal(status.hasLatestYml, true);
  assert.equal(status.hasClientSetup, true);
  assert.equal(status.hasClientBlockmap, true);
  assert.equal(status.readyForClientDelta, true);

  const server = http.createServer((req, res) => {
    const file = decodeURIComponent(String(req.url || '').replace(/^\/api\/updates\//, ''));
    serveUpdateAssetHttp(req, res, updatesDir, file);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. Check latest.yml
    const ymlRes = await fetch(`http://127.0.0.1:${port}/api/updates/latest.yml`);
    assert.equal(ymlRes.status, 200);
    const ymlText = await ymlRes.text();
    assert.ok(ymlText.includes('version: 1.0.1'));
    assert.ok(ymlText.includes('Arma-Commander-Setup-1.0.1.exe'));
    assert.ok(ymlText.includes('sha512: '));

    // 2. Check HTTP Range (206 Partial Content) used by electron-updater .blockmap differential downloader
    const rangeRes = await fetch(`http://127.0.0.1:${port}/api/updates/Arma-Commander-Setup-1.0.1.exe`, {
      headers: { Range: 'bytes=10-19' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(rangeRes.headers.get('content-range'), `bytes 10-19/${sampleExeData.length}`);
    const rangeBody = await rangeRes.text();
    assert.equal(rangeBody, 'ABCDEFGHIJ');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
