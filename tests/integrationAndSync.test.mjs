import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  BoundedLruMap,
  parseTelemetryIntervalMs,
  downsampleTelemetryPoints,
  DomainRevisionTracker,
} = require('../electron/modules/realtimeSyncState.cjs');
const {
  isTrustedProxyIp,
  resolveTrustedClientIp,
  resolveRequestPublicBaseUrl,
  LoginRateLimiter,
  resolveCorsOrigin,
} = require('../electron/modules/securityUtils.cjs');
const {
  scanAndCleanDuplicatesChunked,
} = require('../electron/modules/databaseMaintenance.cjs');

test('BoundedLruMap evicts least-recently-used key instead of wiping entire cache', () => {
  const lru = new BoundedLruMap(16);
  for (let i = 0; i < 16; i++) {
    lru.set(`ip-${i}`, { countryCode: 'RU', idx: i });
  }
  assert.equal(lru.size, 16);
  // Touch ip-0 so it becomes most recently used
  assert.equal(lru.get('ip-0').idx, 0);
  // Insert 17th entry -> ip-1 should be evicted, ip-0 preserved
  lru.set('ip-16', { countryCode: 'DE', idx: 16 });
  assert.equal(lru.size, 16);
  assert.equal(lru.has('ip-0'), true);
  assert.equal(lru.has('ip-1'), false);
  assert.equal(lru.has('ip-16'), true);
});

test('downsampleTelemetryPoints compresses 1200 raw points to <= 240 preserving peak online', () => {
  const baseTs = Date.now() - 24 * 60 * 60 * 1000;
  const raw = [];
  for (let i = 0; i < 1200; i++) {
    raw.push({
      id: `pt-${i}`,
      serverId: 'srv-1',
      timestamp: baseTs + i * 60_000,
      playersOnline: i === 555 ? 64 : (i % 30),
      maxPlayers: 64,
      serverFps: 48,
      latencyMs: 32,
      isOnline: true,
      currentMap: i > 1000 ? 'Chernarus' : 'Altis',
    });
  }
  const downsampled = downsampleTelemetryPoints(raw, 240);
  assert.ok(downsampled.length <= 240, `Expected <= 240 points, got ${downsampled.length}`);
  assert.ok(downsampled.length >= 100, 'Expected sufficient temporal resolution');
  const maxPeak = Math.max(...downsampled.map((p) => p.playersOnline));
  assert.equal(maxPeak, 64, 'Peak online value must be preserved');
  assert.equal(downsampled[downsampled.length - 1].currentMap, 'Chernarus');
  assert.equal(parseTelemetryIntervalMs('24h'), 24 * 60 * 60 * 1000);
  assert.equal(parseTelemetryIntervalMs('all'), null);
});

test('DomainRevisionTracker increments global and domain revisions monotonically', () => {
  const tracker = new DomainRevisionTracker();
  const r1 = tracker.bump('bans');
  const r2 = tracker.bump('comments');
  assert.equal(r1, 2);
  assert.equal(r2, 3);
  const snap = tracker.getSnapshot();
  assert.equal(snap.globalRevision, 3);
  assert.equal(snap.domains.bans, 2);
  assert.equal(snap.domains.comments, 2);
  assert.equal(snap.domains.servers, 1);
});

test('Reverse-proxy IP spoofing protection honors X-Forwarded-* ONLY from trusted proxies', () => {
  assert.equal(isTrustedProxyIp('127.0.0.1', 'loopback,private'), true);
  assert.equal(isTrustedProxyIp('192.168.10.2', 'loopback,private'), true);
  assert.equal(isTrustedProxyIp('203.0.113.55', 'loopback,private'), false);
  assert.equal(isTrustedProxyIp('127.0.0.1', 'false'), false);

  // Untrusted public attacker trying to spoof X-Forwarded-For
  const spoofedReq = {
    socket: { remoteAddress: '203.0.113.55' },
    headers: {
      'x-forwarded-for': '198.51.100.77',
      'x-forwarded-proto': 'https',
      host: 'panel.example.com',
    },
  };
  assert.equal(resolveTrustedClientIp(spoofedReq, 'loopback,private'), '203.0.113.55');
  assert.equal(resolveRequestPublicBaseUrl(spoofedReq, '', 'loopback,private'), 'http://panel.example.com');

  // Trusted Nginx/Caddy reverse proxy on loopback forwarding HTTPS request
  const proxiedReq = {
    socket: { remoteAddress: '::ffff:127.0.0.1' },
    headers: {
      'x-forwarded-for': '198.51.100.77, 127.0.0.1',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'panel.example.com',
    },
  };
  assert.equal(resolveTrustedClientIp(proxiedReq, 'loopback,private'), '198.51.100.77');
  assert.equal(resolveRequestPublicBaseUrl(proxiedReq, '', 'loopback,private'), 'https://panel.example.com');
});

test('scanAndCleanDuplicatesChunked paginates tables in bounded chunks without SELECT *', async () => {
  const executedSql = [];
  const fakeDossiers = [
    { player_guid: 'aaaa1111bbbb2222cccc3333dddd4444', current_nickname: 'Alpha', steam_id: '76561198000000001', last_ip: '1.1.1.1', country: 'RU', all_ips_json: '["1.1.1.1"]', last_seen: '2026-01-01 10:00:00', total_play_minutes: 120, total_sessions: 5 },
    { player_guid: 'AAAA1111BBBB2222CCCC3333DDDD4444', current_nickname: 'Alpha', steam_id: '76561198000000001', last_ip: '1.1.1.1', country: 'RU', all_ips_json: '["1.1.1.1"]', last_seen: '2026-01-01 09:00:00', total_play_minutes: 10, total_sessions: 1 },
    { player_guid: 'a2s-temp-alpha', current_nickname: 'Alpha', steam_id: '76561198000000001', last_ip: '0.0.0.0', country: 'RU', all_ips_json: '[]', last_seen: '2026-01-01 08:00:00', total_play_minutes: 5, total_sessions: 1 },
  ];
  const fakeBans = [
    { id: 'b1', player_guid: 'g1', target_guid: 'g1', target_ip: '2.2.2.2', reason: 'TK', active: 1, banned_at: '2026-01-02 10:00:00' },
    { id: 'b2', player_guid: 'g1', target_guid: 'g1', target_ip: '2.2.2.2', reason: 'TK', active: 1, banned_at: '2026-01-01 10:00:00' },
  ];
  const fakeComments = [
    { id: 'c1', player_guid: 'g1', admin_name: 'Admin', comment: 'Note 1', created_at: '2026-01-02 10:00:00' },
    { id: 'c2', player_guid: 'g1', admin_name: 'Admin', comment: 'Note 1', created_at: '2026-01-01 10:00:00' },
  ];

  const fakePool = {
    async query(sql, params = []) {
      executedSql.push(sql);
      assert.equal(sql.includes('SELECT *'), false, `Unbounded SELECT * forbidden: ${sql}`);
      if (sql.includes('FROM `arma_player_dossiers`')) {
        const [limit, offset] = params;
        return [fakeDossiers.slice(offset, offset + limit)];
      }
      if (sql.includes('FROM `player_bans`')) {
        const [limit, offset] = params;
        return [fakeBans.slice(offset, offset + limit)];
      }
      if (sql.includes('FROM `player_comments`')) {
        const [limit, offset] = params;
        return [fakeComments.slice(offset, offset + limit)];
      }
      return [[]];
    },
    async execute() {
      return [{ affectedRows: 1 }];
    },
  };

  const res = await scanAndCleanDuplicatesChunked(fakePool, {
    shouldClean: false,
    chunkSize: 2,
    fromMariaDateTime: (v) => String(v || ''),
    decryptServerSecret: (v) => String(v || ''),
    sanitizeDossierIpsNode: (_arr, lastIp) => ({ lastIp, allIps: lastIp ? [{ ip: lastIp }] : [] }),
    isValidPlayerIpv4Node: (ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) && ip !== '0.0.0.0',
    detectCountryHeuristicNode: () => 'RU',
    unwrapAndCleanIpv4Node: (v) => v,
  });

  assert.equal(res.success, true);
  assert.equal(res.summary.totalDossiersScanned, 3);
  assert.equal(res.summary.duplicateDossiersCount, 2);
  assert.equal(res.summary.duplicateBansCount, 1);
  assert.equal(res.summary.duplicateCommentsCount, 1);
  assert.ok(executedSql.some((s) => s.includes('LIMIT ? OFFSET ?')), 'Must paginate with LIMIT ? OFFSET ?');
});

test('HTTP integration: rate limiter returns 429 + Retry-After and strict CORS rejects untrusted origin', async () => {
  const limiter = new LoginRateLimiter({ maxFailuresPerLogin: 2, maxFailuresPerIp: 5, lockoutMs: 60_000 });
  const server = http.createServer((req, res) => {
    const clientIp = resolveTrustedClientIp(req, 'loopback,private');
    const origin = String(req.headers.origin || '');
    const cors = resolveCorsOrigin(origin, 'https://panel.example.com', false);
    res.setHeader('Access-Control-Allow-Origin', cors);

    if (req.url === '/api/auth/login' && req.method === 'POST') {
      const check = limiter.check(clientIp, 'master');
      if (!check.allowed) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': String(check.retryAfterSec),
        });
        res.end(JSON.stringify({ success: false, retryAfterSec: check.retryAfterSec }));
        return;
      }
      limiter.recordFailure(clientIp, 'master');
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { Origin: 'https://evil.attacker.com', 'X-Forwarded-For': '198.51.100.10' },
    });
    assert.equal(r1.status, 401);
    assert.equal(r1.headers.get('access-control-allow-origin'), 'null');

    const r2 = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { Origin: 'https://panel.example.com', 'X-Forwarded-For': '198.51.100.10' },
    });
    assert.equal(r2.status, 401);
    assert.equal(r2.headers.get('access-control-allow-origin'), 'https://panel.example.com');

    const r3 = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { Origin: 'https://panel.example.com', 'X-Forwarded-For': '198.51.100.10' },
    });
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get('retry-after')) > 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
