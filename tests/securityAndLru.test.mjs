import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const securityUtils = require('../electron/modules/securityUtils.cjs');

test('hashPasswordScrypt produces unique salted scrypt$v1$ hashes and verifies correctly', () => {
  const h1 = securityUtils.hashPasswordScrypt('SuperSecret#2026');
  const h2 = securityUtils.hashPasswordScrypt('SuperSecret#2026');

  assert.equal(securityUtils.isScryptHash(h1), true);
  assert.equal(securityUtils.isScryptHash(h2), true);
  assert.notEqual(h1, h2, 'Each scrypt hash must have a unique 16-byte random salt');

  const ok = securityUtils.verifyPasswordAgainstStored('SuperSecret#2026', h1, h1);
  assert.equal(ok.matched, true);
  assert.equal(ok.needsUpgrade, false);

  const wrong = securityUtils.verifyPasswordAgainstStored('WrongPassword', h1, h1);
  assert.equal(wrong.matched, false);
  assert.equal(wrong.needsUpgrade, false);

  // Idempotency: hashing an already hashed scrypt string must return it unchanged
  assert.equal(securityUtils.ensurePasswordHashedScrypt(h1), h1);
});

test('verifyPasswordAgainstStored transparently supports legacy SHA-256 and plaintext with needsUpgrade=true', () => {
  const legacySha = crypto.createHash('sha256').update('LegacyPass99').digest('hex');
  const shaCheck = securityUtils.verifyPasswordAgainstStored('LegacyPass99', legacySha, legacySha);
  assert.equal(shaCheck.matched, true);
  assert.equal(shaCheck.needsUpgrade, true);

  const plainCheck = securityUtils.verifyPasswordAgainstStored('OldPlainPass', 'ENCv2:wrapped', 'OldPlainPass');
  assert.equal(plainCheck.matched, true);
  assert.equal(plainCheck.needsUpgrade, true);

  const badLegacy = securityUtils.verifyPasswordAgainstStored('WrongPass', legacySha, legacySha);
  assert.equal(badLegacy.matched, false);
});

test('LoginRateLimiter blocks brute-force per login and per IP and resets on success', () => {
  const limiter = new securityUtils.LoginRateLimiter({
    windowMs: 60_000,
    lockoutMs: 120_000,
    maxFailuresPerLogin: 3,
    maxFailuresPerIp: 5,
  });

  const t0 = 1_700_000_000_000;
  assert.equal(limiter.check('10.0.0.5', 'master', t0).allowed, true);

  limiter.recordFailure('10.0.0.5', 'master', t0 + 100);
  limiter.recordFailure('10.0.0.5', 'master', t0 + 200);
  assert.equal(limiter.check('10.0.0.5', 'master', t0 + 250).allowed, true);

  // 3rd failure triggers lockout for (ip, login)
  limiter.recordFailure('10.0.0.5', 'master', t0 + 300);
  const blocked = limiter.check('10.0.0.5', 'master', t0 + 350);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 119 && blocked.retryAfterSec <= 120);

  // Another login from the same IP is still allowed until maxFailuresPerIp (5)
  assert.equal(limiter.check('10.0.0.5', 'otherAdmin', t0 + 400).allowed, true);
  limiter.recordFailure('10.0.0.5', 'otherAdmin', t0 + 450);
  limiter.recordFailure('10.0.0.5', 'otherAdmin', t0 + 500);
  const ipBlocked = limiter.check('10.0.0.5', 'thirdAdmin', t0 + 550);
  assert.equal(ipBlocked.allowed, false);

  // Different IP is unaffected
  assert.equal(limiter.check('10.0.0.99', 'master', t0 + 550).allowed, true);

  // After lockout expires, access is restored and success clears counter
  const afterLock = limiter.check('10.0.0.5', 'master', t0 + 130_000);
  assert.equal(afterLock.allowed, true);
  limiter.recordSuccess('10.0.0.5', 'master');
});

test('resolveCorsOrigin enforces explicit allowlists, allows LAN/local, and rejects arbitrary public origins', () => {
  // Explicit allowlist
  assert.equal(
    securityUtils.resolveCorsOrigin('https://panel.example.com', 'https://panel.example.com,https://admin.local'),
    'https://panel.example.com'
  );
  assert.equal(
    securityUtils.resolveCorsOrigin('https://evil.attacker.tld', 'https://panel.example.com'),
    'null'
  );

  // Default policy (no explicit env allowlist)
  assert.equal(securityUtils.resolveCorsOrigin('http://localhost:3000', ''), 'http://localhost:3000');
  assert.equal(securityUtils.resolveCorsOrigin('http://192.168.1.50:3000', ''), 'http://192.168.1.50:3000');
  assert.equal(securityUtils.resolveCorsOrigin('http://10.10.0.5:3000', ''), 'http://10.10.0.5:3000');
  assert.equal(securityUtils.resolveCorsOrigin('https://evil.attacker.tld', ''), 'null');

  // Public embeddable widgets explicitly opt in
  assert.equal(securityUtils.resolveCorsOrigin('https://forum.example.org', '', true), '*');
});

test('escapeSqlStringLiteral safely escapes quotes, backslashes, newlines, NUL and Ctrl-Z', () => {
  assert.equal(securityUtils.escapeSqlStringLiteral(null), 'NULL');
  assert.equal(securityUtils.escapeSqlStringLiteral(undefined), 'NULL');
  assert.equal(securityUtils.escapeSqlStringLiteral(42), '42');
  assert.equal(securityUtils.escapeSqlStringLiteral(true), '1');
  assert.equal(securityUtils.escapeSqlStringLiteral(false), '0');

  const payload = "O'Reilly \\ '; DROP TABLE arma_admins; --\n\r\0\x1a";
  const escaped = securityUtils.escapeSqlStringLiteral(payload);
  assert.equal(escaped.startsWith("'"), true);
  assert.equal(escaped.endsWith("'"), true);
  assert.ok(escaped.includes("\\'"));
  assert.ok(escaped.includes('\\\\'));
  assert.ok(escaped.includes('\\n'));
  assert.ok(escaped.includes('\\r'));
  assert.ok(escaped.includes('\\0'));
  assert.ok(escaped.includes('\\Z'));
});

test('atomicWriteFileSync writes files cleanly without leaving temporary files behind', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arma-atomic-test-'));
  try {
    const targetFile = path.join(tmpDir, 'nested', 'config.json');
    securityUtils.atomicWriteFileSync(targetFile, JSON.stringify({ ok: true, rev: 1 }), 'utf8');
    securityUtils.atomicWriteFileSync(targetFile, JSON.stringify({ ok: true, rev: 2 }), 'utf8');

    const content = JSON.parse(fs.readFileSync(targetFile, 'utf8'));
    assert.deepEqual(content, { ok: true, rev: 2 });

    const filesInDir = fs.readdirSync(path.dirname(targetFile));
    assert.deepEqual(filesInDir, ['config.json']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getAppPackageVersion reads version dynamically from package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  assert.equal(securityUtils.getAppPackageVersion('0.0.0'), pkg.version);
});
