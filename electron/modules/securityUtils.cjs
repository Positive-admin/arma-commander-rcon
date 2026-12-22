'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SCRYPT_PREFIX = 'scrypt$v1$';
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const SCRYPT_KEYLEN = 32;

function isScryptHash(value) {
  const s = String(value || '').trim();
  if (!s.startsWith(SCRYPT_PREFIX)) return false;
  const parts = s.split('$');
  return parts.length === 4 && /^[0-9a-f]{32}$/i.test(parts[2]) && /^[0-9a-f]{64}$/i.test(parts[3]);
}

function hashPasswordScrypt(password) {
  const raw = String(password || '');
  if (!raw) return '';
  if (isScryptHash(raw)) return raw;
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(raw, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS).toString('hex');
  return `${SCRYPT_PREFIX}${salt}$${derived}`;
}

function safeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifySingleScrypt(plainPassword, scryptStr) {
  if (!isScryptHash(scryptStr)) return false;
  try {
    const [, , salt, expectedHex] = String(scryptStr).trim().split('$');
    const derived = crypto.scryptSync(String(plainPassword || ''), salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/**
 * Verifies a password against scrypt$v1$ hash, with backward-compatible fallback
 * for legacy SHA-256 or ENCv2-wrapped credentials (marking needsUpgrade: true
 * so the caller transparently migrates the account to scrypt on login).
 */
function verifyPasswordAgainstStored(plainPassword, rawStored, decryptedStored = '') {
  const pass = String(plainPassword || '');
  const raw = String(rawStored || '').trim();
  const dec = String(decryptedStored || '').trim();
  if (!pass || (!raw && !dec)) {
    return { matched: false, needsUpgrade: false };
  }

  if (isScryptHash(raw)) {
    return { matched: verifySingleScrypt(pass, raw), needsUpgrade: false };
  }
  if (isScryptHash(dec)) {
    return { matched: verifySingleScrypt(pass, dec), needsUpgrade: false };
  }

  // Legacy migration paths (constant-time comparisons)
  const inputSha256 = crypto.createHash('sha256').update(pass).digest('hex').toLowerCase();
  if (
    safeStringEqual(dec.toLowerCase(), inputSha256) ||
    safeStringEqual(raw.toLowerCase(), inputSha256) ||
    safeStringEqual(dec, pass) ||
    safeStringEqual(raw, pass)
  ) {
    return { matched: true, needsUpgrade: true };
  }

  return { matched: false, needsUpgrade: false };
}

function ensurePasswordHashedScrypt(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (isScryptHash(s)) return s;
  return hashPasswordScrypt(s);
}

function escapeSqlStringLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val === 'boolean') return val ? '1' : '0';
  const str = String(val)
    .replace(/\\/g, '\\\\')
    .replace(/\0/g, '\\0')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\x1a/g, '\\Z')
    .replace(/'/g, "\\'");
  return `'${str}'`;
}

class LoginRateLimiter {
  constructor(options = {}) {
    this.windowMs = Number(options.windowMs) || 5 * 60 * 1000;
    this.lockoutMs = Number(options.lockoutMs) || 10 * 60 * 1000;
    this.maxFailuresPerLogin = Number(options.maxFailuresPerLogin) || 8;
    this.maxFailuresPerIp = Number(options.maxFailuresPerIp) || 25;
    this.records = new Map();
  }

  _getKey(ip, login) {
    const cleanIp = String(ip || 'unknown').trim().toLowerCase();
    const cleanLogin = String(login || '').trim().toLowerCase();
    return cleanLogin ? `login:${cleanIp}:${cleanLogin}` : `ip:${cleanIp}`;
  }

  _pruneIfNeeded(nowMs) {
    if (this.records.size < 2000) return;
    for (const [k, rec] of this.records.entries()) {
      const oldestValid = nowMs - Math.max(this.windowMs, this.lockoutMs);
      if ((rec.blockedUntil || 0) < nowMs && (rec.lastAttemptAt || 0) < oldestValid) {
        this.records.delete(k);
      }
    }
  }

  _checkKey(key, maxFailures, nowMs) {
    const rec = this.records.get(key);
    if (!rec) return { allowed: true, retryAfterSec: 0, remaining: maxFailures };
    if (rec.blockedUntil && rec.blockedUntil > nowMs) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((rec.blockedUntil - nowMs) / 1000)),
        remaining: 0,
      };
    }
    const recent = (rec.failures || []).filter((ts) => nowMs - ts <= this.windowMs);
    rec.failures = recent;
    return {
      allowed: true,
      retryAfterSec: 0,
      remaining: Math.max(0, maxFailures - recent.length),
    };
  }

  check(ip, login = '', nowMs = Date.now()) {
    const ipRes = this._checkKey(this._getKey(ip, ''), this.maxFailuresPerIp, nowMs);
    if (!ipRes.allowed) return ipRes;
    if (login) {
      const loginRes = this._checkKey(this._getKey(ip, login), this.maxFailuresPerLogin, nowMs);
      if (!loginRes.allowed) return loginRes;
      return {
        allowed: true,
        retryAfterSec: 0,
        remaining: Math.min(ipRes.remaining, loginRes.remaining),
      };
    }
    return ipRes;
  }

  _recordKeyFailure(key, maxFailures, nowMs) {
    const existing = this.records.get(key) || { failures: [], blockedUntil: 0, lastAttemptAt: 0 };
    const recent = existing.failures.filter((ts) => nowMs - ts <= this.windowMs);
    recent.push(nowMs);
    const blockedUntil = recent.length >= maxFailures ? nowMs + this.lockoutMs : existing.blockedUntil;
    this.records.set(key, {
      failures: recent,
      blockedUntil,
      lastAttemptAt: nowMs,
    });
  }

  recordFailure(ip, login = '', nowMs = Date.now()) {
    this._pruneIfNeeded(nowMs);
    this._recordKeyFailure(this._getKey(ip, ''), this.maxFailuresPerIp, nowMs);
    if (login) {
      this._recordKeyFailure(this._getKey(ip, login), this.maxFailuresPerLogin, nowMs);
    }
  }

  recordSuccess(ip, login = '') {
    if (login) {
      this.records.delete(this._getKey(ip, login));
    }
  }
}

function isPrivateOrLocalOrigin(originStr) {
  const s = String(originStr || '').trim().toLowerCase();
  if (!s || s === 'null' || s.startsWith('file://') || s.startsWith('app://')) return true;
  try {
    const u = new URL(s);
    const host = (u.hostname || '').toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]' ||
      host.endsWith('.local') ||
      host.endsWith('.run.app')
    ) {
      return true;
    }
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    const m172 = host.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Resolves Access-Control-Allow-Origin using explicit allowlist (ARMA_ALLOWED_ORIGINS)
 * or safe local/LAN/Electron origin matching. Public embeddable widgets can pass allowPublic=true.
 */
function resolveCorsOrigin(reqOrigin, configuredOriginsRaw = process.env.ARMA_ALLOWED_ORIGINS || '', allowPublic = false) {
  if (allowPublic) return '*';
  const origin = String(reqOrigin || '').trim();
  const explicitList = String(configuredOriginsRaw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (explicitList.includes('*')) return origin || '*';
  if (explicitList.length > 0) {
    if (!origin) return explicitList[0];
    const matched = explicitList.find((allowed) => allowed.toLowerCase() === origin.toLowerCase());
    return matched || 'null';
  }

  if (!origin || origin === 'null' || origin.startsWith('file://')) {
    return origin === 'null' ? 'null' : '*';
  }
  if (isPrivateOrLocalOrigin(origin)) {
    return origin;
  }
  return 'null';
}

function atomicWriteFileSync(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  if (dir && !fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const encoding = typeof options === 'string' ? options : options.encoding || 'utf8';
  const mode = typeof options === 'object' && options && options.mode ? options.mode : undefined;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, mode !== undefined ? { encoding, mode } : encoding);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

let cachedPkgVersion = null;
function getAppPackageVersion(fallback = '0.4.5') {
  if (cachedPkgVersion) return cachedPkgVersion;
  const candidates = [
    path.join(__dirname, '..', '..', 'package.json'),
    path.join(process.cwd(), 'package.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
          cachedPkgVersion = parsed.version.trim();
          return cachedPkgVersion;
        }
      }
    } catch {}
  }
  cachedPkgVersion = fallback;
  return cachedPkgVersion;
}

function normalizeCleanIp(rawIp) {
  let s = String(rawIp || '').trim();
  if (!s) return '';
  s = s.replace(/^::ffff:/i, '');
  if (s.startsWith('[') && s.includes(']')) {
    return s.slice(1, s.indexOf(']')).trim();
  }
  // IPv4 with port (e.g. 192.168.1.5:54321)
  if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(s)) {
    return s.split(':')[0].trim();
  }
  return s;
}

function isLoopbackIp(ip) {
  const clean = normalizeCleanIp(ip).toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === 'localhost' || clean.startsWith('127.');
}

function isPrivateLanIp(ip) {
  const clean = normalizeCleanIp(ip).toLowerCase();
  if (isLoopbackIp(clean)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  const m172 = clean.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80:')) return true;
  return false;
}

/**
 * Checks whether the direct TCP peer IP is allowed to supply X-Forwarded-* headers.
 * Prevents external clients from spoofing X-Forwarded-For to bypass LoginRateLimiter.
 */
function isTrustedProxyIp(remoteAddr, trustProxyConfig = process.env.ARMA_TRUST_PROXY) {
  const rawCfg =
    trustProxyConfig === undefined || trustProxyConfig === null || String(trustProxyConfig).trim() === ''
      ? 'loopback,private'
      : String(trustProxyConfig).trim().toLowerCase();

  if (rawCfg === 'false' || rawCfg === '0' || rawCfg === 'off' || rawCfg === 'none') {
    return false;
  }
  if (rawCfg === 'true' || rawCfg === '1' || rawCfg === '*') {
    return true;
  }
  const cleanRemote = normalizeCleanIp(remoteAddr).toLowerCase();
  if (!cleanRemote) return false;

  const tokens = rawCfg
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  for (const token of tokens) {
    if (token === 'loopback' && isLoopbackIp(cleanRemote)) return true;
    if ((token === 'private' || token === 'uniquelocal' || token === 'linklocal' || token === 'lan') && isPrivateLanIp(cleanRemote)) {
      return true;
    }
    if (normalizeCleanIp(token).toLowerCase() === cleanRemote) return true;
  }
  return false;
}

/**
 * Safely resolves the real client IP for rate-limiting, audit logs, and auth checks.
 * Honors X-Forwarded-For / X-Real-IP ONLY when the socket peer matches ARMA_TRUST_PROXY.
 */
function resolveTrustedClientIp(req, trustProxyConfig = process.env.ARMA_TRUST_PROXY) {
  const socketIp = normalizeCleanIp(
    (req && req.socket && req.socket.remoteAddress) ||
      (req && req.connection && req.connection.remoteAddress) ||
      ''
  );
  if (req && req.headers && isTrustedProxyIp(socketIp, trustProxyConfig)) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      const first = normalizeCleanIp(String(xff).split(',')[0]);
      if (first) return first;
    }
    const realIp = normalizeCleanIp(req.headers['x-real-ip'] || '');
    if (realIp) return realIp;
  }
  return socketIp || '127.0.0.1';
}

/**
 * Resolves the public origin (https://... or http://...) for reverse-proxy deployments.
 */
function resolveRequestPublicBaseUrl(req, fallbackUrl = '', trustProxyConfig = process.env.ARMA_TRUST_PROXY) {
  const socketIp = normalizeCleanIp(
    (req && req.socket && req.socket.remoteAddress) ||
      (req && req.connection && req.connection.remoteAddress) ||
      ''
  );
  const trustedProxy = isTrustedProxyIp(socketIp, trustProxyConfig);
  const headers = (req && req.headers) || {};
  const forwardedProto = trustedProxy
    ? String(headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
    : '';
  const proto =
    forwardedProto === 'https' || forwardedProto === 'http'
      ? forwardedProto
      : req && req.socket && req.socket.encrypted
      ? 'https'
      : 'http';
  const host = String(
    (trustedProxy && headers['x-forwarded-host'] ? String(headers['x-forwarded-host']).split(',')[0].trim() : '') ||
      headers.host ||
      ''
  ).trim();
  if (host) {
    return `${proto}://${host}`;
  }
  return fallbackUrl;
}

function isMaskedSecretPlaceholder(value) {
  const s = String(value ?? '').trim();
  if (!s) return true;
  if (/^[*•●▪■]+$/.test(s)) return true;
  if (s.startsWith('ENCv2:') || s.startsWith('ENCv1:')) return true;
  const lower = s.toLowerCase();
  return lower === '***' || lower === '[hidden]' || lower === '<hidden>' || lower === 'redacted';
}

function redactArmaCfgSecrets(cfgText) {
  if (typeof cfgText !== 'string' || !cfgText) return '';
  let text = cfgText;
  // Arma server.cfg quoted assignments: password = "..."; passwordAdmin = "..."; serverCommandPassword = "...";
  text = text.replace(
    /^(\s*(?:password|passwordAdmin|serverCommandPassword|RConPassword|RConPort|RConIP)\s*=\s*)(["'])(?:\\.|[^"'\\\r\n])*(\2)(\s*;?)/gim,
    '$1$2***$3$4'
  );
  // Unquoted key = value assignments
  text = text.replace(
    /^(\s*(?:password|passwordAdmin|serverCommandPassword|RConPassword|RConPort|RConIP)\s*=\s*)([^\s;"'\r\n]+)(\s*;?)/gim,
    '$1***$3'
  );
  // BattlEye BEServer.cfg space-separated directives: RConPassword xxx / RConPort 2306 / RConIP 127.0.0.1
  text = text.replace(
    /^(\s*(?:RConPassword|RConPort|RConIP)\s+)([^\r\n]+)/gim,
    '$1***'
  );
  return text;
}

function sanitizeNodeConfigForClient(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  let clone;
  try {
    clone = JSON.parse(JSON.stringify(cfg));
  } catch {
    clone = { ...cfg };
  }

  const hasRconPort =
    Number(clone.rconPort || 0) > 0 ||
    Boolean(clone.hasRconPort) ||
    Number(clone.detailedSettings?.rconPort || 0) > 0;
  const hasRconPassword =
    !isMaskedSecretPlaceholder(clone.rconPassword) ||
    Boolean(clone.hasRconPassword) ||
    !isMaskedSecretPlaceholder(clone.detailedSettings?.rconPassword);

  clone.rconPort = 0;
  clone.rconPassword = '';
  clone.hasRconPort = hasRconPort;
  clone.hasRconPassword = hasRconPassword;

  if ('steamLogin' in clone || 'steamPassword' in clone || 'hasSteamCredentials' in clone) {
    const hasSteam =
      Boolean(clone.hasSteamCredentials) ||
      !isMaskedSecretPlaceholder(clone.steamLogin) ||
      !isMaskedSecretPlaceholder(clone.steamPassword);
    clone.steamLogin = '';
    clone.steamPassword = '';
    clone.hasSteamCredentials = hasSteam;
  }

  if ('steamBranchPassword' in clone || 'hasSteamBranchPassword' in clone) {
    const hasBranchPass =
      Boolean(clone.hasSteamBranchPassword) || !isMaskedSecretPlaceholder(clone.steamBranchPassword);
    clone.steamBranchPassword = '';
    clone.hasSteamBranchPassword = hasBranchPass;
  }

  if ('discordWebhookUrl' in clone || 'hasDiscordWebhookUrl' in clone) {
    const hasWebhook =
      Boolean(clone.hasDiscordWebhookUrl) || !isMaskedSecretPlaceholder(clone.discordWebhookUrl);
    clone.discordWebhookUrl = '';
    clone.hasDiscordWebhookUrl = hasWebhook;
  }

  if (clone.discordWebhook && typeof clone.discordWebhook === 'object') {
    const hasWebhook =
      Boolean(clone.discordWebhook.hasWebhookUrl) ||
      !isMaskedSecretPlaceholder(clone.discordWebhook.webhookUrl);
    clone.discordWebhook.webhookUrl = '';
    clone.discordWebhook.hasWebhookUrl = hasWebhook;
  }

  for (const [field, flag] of [
    ['serverPassword', 'hasServerPassword'],
    ['adminPassword', 'hasAdminPassword'],
    ['serverCommandPassword', 'hasServerCommandPassword'],
  ]) {
    if (field in clone || flag in clone) {
      clone[flag] = Boolean(clone[flag]) || !isMaskedSecretPlaceholder(clone[field]);
      clone[field] = '';
    }
  }

  if (clone.detailedSettings && typeof clone.detailedSettings === 'object') {
    const ds = clone.detailedSettings;
    if ('rconPort' in ds || 'hasRconPort' in ds) {
      ds.hasRconPort = Boolean(ds.hasRconPort) || Number(ds.rconPort || 0) > 0 || hasRconPort;
      ds.rconPort = 0;
    }
    for (const [field, flag] of [
      ['rconPassword', 'hasRconPassword'],
      ['serverPassword', 'hasServerPassword'],
      ['adminPassword', 'hasAdminPassword'],
      ['serverCommandPassword', 'hasServerCommandPassword'],
    ]) {
      if (field in ds || flag in ds) {
        ds[flag] = Boolean(ds[flag]) || !isMaskedSecretPlaceholder(ds[field]);
        ds[field] = '';
      }
    }
  }

  if (typeof clone.serverCfgText === 'string') {
    clone.serverCfgText = redactArmaCfgSecrets(clone.serverCfgText);
  }
  if (typeof clone.beServerCfgText === 'string') {
    clone.beServerCfgText = redactArmaCfgSecrets(clone.beServerCfgText);
  }
  if (typeof clone.beserverCfgText === 'string') {
    clone.beserverCfgText = redactArmaCfgSecrets(clone.beserverCfgText);
  }
  if (clone.rawOverrides && typeof clone.rawOverrides === 'object') {
    if (typeof clone.rawOverrides.serverCfgText === 'string') {
      clone.rawOverrides.serverCfgText = redactArmaCfgSecrets(clone.rawOverrides.serverCfgText);
    }
    if (typeof clone.rawOverrides.beServerCfgText === 'string') {
      clone.rawOverrides.beServerCfgText = redactArmaCfgSecrets(clone.rawOverrides.beServerCfgText);
    }
  }

  return clone;
}

function sanitizeServerForClient(srv) {
  if (!srv || typeof srv !== 'object') return srv;
  const clone = { ...srv };

  const hasRconPort =
    Number(clone.rconPort || clone.rcon_port || 0) > 0 ||
    Boolean(clone.hasRconPort || clone.encryptedRconPort || clone.encrypted_rcon_port) ||
    Boolean(clone.nodeConfig && (Number(clone.nodeConfig.rconPort || 0) > 0 || clone.nodeConfig.hasRconPort));

  const hasRconPassword =
    !isMaskedSecretPlaceholder(clone.rconPassword) ||
    !isMaskedSecretPlaceholder(clone.rcon_password) ||
    Boolean(clone.hasRconPassword || clone.encryptedRconPassword || clone.encrypted_rcon_password) ||
    Boolean(
      clone.nodeConfig &&
        (!isMaskedSecretPlaceholder(clone.nodeConfig.rconPassword) || clone.nodeConfig.hasRconPassword)
    );

  clone.rconPort = 0;
  clone.rconPassword = '';
  clone.hasRconPort = hasRconPort;
  clone.hasRconPassword = hasRconPassword;

  delete clone.rcon_port;
  delete clone.rcon_password;
  delete clone.encryptedIp;
  delete clone.encryptedPort;
  delete clone.encryptedRconPort;
  delete clone.encryptedRconPassword;
  delete clone.encrypted_ip;
  delete clone.encrypted_port;
  delete clone.encrypted_rcon_port;
  delete clone.encrypted_rcon_password;

  if (clone.nodeConfig && typeof clone.nodeConfig === 'object') {
    clone.nodeConfig = sanitizeNodeConfigForClient(clone.nodeConfig);
  }
  if (typeof clone.node_config_json === 'string' && clone.node_config_json.trim()) {
    try {
      const parsed = JSON.parse(clone.node_config_json);
      clone.node_config_json = JSON.stringify(sanitizeNodeConfigForClient(parsed));
    } catch {
      clone.node_config_json = '';
    }
  }

  return clone;
}

function sanitizeBackupDbForClient(node) {
  if (!node || typeof node !== 'object') return node;
  const clone = { ...node };
  const hasUser = Boolean(clone.hasUser || clone.encryptedUser || !isMaskedSecretPlaceholder(clone.user));
  const hasPassword = Boolean(
    clone.hasPassword || clone.encryptedPassword || !isMaskedSecretPlaceholder(clone.password)
  );
  clone.user = '';
  clone.password = '';
  clone.hasUser = hasUser;
  clone.hasPassword = hasPassword;
  delete clone.encryptedUser;
  delete clone.encryptedPassword;
  return clone;
}

function sanitizeTs3BlockForClient(ts3) {
  if (!ts3 || typeof ts3 !== 'object') return ts3;
  const next = { ...ts3 };
  const hasUsername = Boolean(next.hasUsername || !isMaskedSecretPlaceholder(next.username));
  const hasPassword = Boolean(next.hasPassword || !isMaskedSecretPlaceholder(next.password));
  next.username = '';
  next.password = '';
  next.hasUsername = hasUsername;
  next.hasPassword = hasPassword;
  next.hasCredentials = Boolean(next.hasCredentials || hasUsername || hasPassword);
  return next;
}

function sanitizeModerationConfigForClient(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  let clone;
  try {
    clone = JSON.parse(JSON.stringify(cfg));
  } catch {
    clone = { ...cfg };
  }
  if (clone.ts3 && typeof clone.ts3 === 'object') {
    clone.ts3 = sanitizeTs3BlockForClient(clone.ts3);
  }
  if (clone.global && typeof clone.global === 'object' && clone.global.ts3) {
    clone.global.ts3 = sanitizeTs3BlockForClient(clone.global.ts3);
  }
  if (clone.perServerOverrides && typeof clone.perServerOverrides === 'object') {
    for (const sid of Object.keys(clone.perServerOverrides)) {
      const ov = clone.perServerOverrides[sid];
      if (ov && typeof ov === 'object' && ov.ts3) {
        ov.ts3 = sanitizeTs3BlockForClient(ov.ts3);
      }
    }
  }
  return clone;
}

const DEFAULT_CHAT_VISIBILITY_FILTER_RULES = [
  {
    id: 'default-cfg-rcon-password',
    pattern: 'Config entry: RConPassword',
    matchType: 'contains',
    enabled: true,
    note: 'Системный вывод RConPassword из конфигурации сервера',
    isDefault: true,
  },
  {
    id: 'default-cfg-rcon-port',
    pattern: 'Config entry: RConPort',
    matchType: 'contains',
    enabled: true,
    note: 'Системный вывод RConPort из конфигурации сервера',
    isDefault: true,
  },
  {
    id: 'default-cfg-rcon-ip',
    pattern: 'Config entry: RConIP',
    matchType: 'contains',
    enabled: true,
    note: 'Системный вывод RConIP из конфигурации сервера',
    isDefault: true,
  },
  {
    id: 'default-rcon-password-token',
    pattern: 'RConPassword',
    matchType: 'contains',
    enabled: true,
    note: 'Любые сообщения, содержащие RConPassword',
    isDefault: true,
  },
  {
    id: 'default-rcon-admin-connect',
    pattern: 'RCon admin #',
    matchType: 'contains',
    enabled: true,
    note: 'Технические уведомления подключения RCON-администраторов',
    isDefault: true,
  },
  {
    id: 'default-rcon-error',
    pattern: 'Ошибка RCON:',
    matchType: 'contains',
    enabled: true,
    note: 'Системные ошибки RCON с IP/портами',
    isDefault: true,
  },
  {
    id: 'default-rcon-timeout',
    pattern: 'Таймаут RCON:',
    matchType: 'contains',
    enabled: true,
    note: 'Таймауты RCON-подключения',
    isDefault: true,
  },
  {
    id: 'default-password-admin',
    pattern: 'passwordAdmin',
    matchType: 'contains',
    enabled: true,
    note: 'Упоминания passwordAdmin из конфигов сервера',
    isDefault: true,
  },
  {
    id: 'default-server-command-password',
    pattern: 'serverCommandPassword',
    matchType: 'contains',
    enabled: true,
    note: 'Упоминания serverCommandPassword из конфигов сервера',
    isDefault: true,
  },
];

function normalizeChatVisibilityFilterConfig(raw) {
  const nowIso = new Date().toISOString();
  const buildDefault = () => ({
    enabled: true,
    rules: DEFAULT_CHAT_VISIBILITY_FILTER_RULES.map((r) => ({
      ...r,
      createdAt: nowIso,
    })),
    updatedAt: nowIso,
    updatedBy: 'system',
  });

  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.rules)) {
    return buildDefault();
  }

  const seenIds = new Set();
  const normalizedRules = [];
  for (let i = 0; i < raw.rules.length; i++) {
    const r = raw.rules[i];
    if (!r || typeof r !== 'object') continue;
    const pattern = String(r.pattern ?? '').trim().slice(0, 300);
    if (!pattern) continue;
    const rawType = String(r.matchType || 'contains').toLowerCase();
    const matchType = rawType === 'exact' || rawType === 'regex' ? rawType : 'contains';
    let id = String(r.id || '').trim() || `rule-${i + 1}-${crypto.randomBytes(3).toString('hex')}`;
    if (seenIds.has(id)) {
      id = `${id}-${crypto.randomBytes(2).toString('hex')}`;
    }
    seenIds.add(id);
    normalizedRules.push({
      id,
      pattern,
      matchType,
      enabled: r.enabled !== false,
      note: String(r.note ?? '').trim().slice(0, 240),
      isDefault: Boolean(r.isDefault),
      createdAt: String(r.createdAt || nowIso),
    });
  }

  return {
    enabled: raw.enabled !== false,
    rules: normalizedRules,
    updatedAt: String(raw.updatedAt || nowIso),
    updatedBy: String(raw.updatedBy || 'system'),
  };
}

function doesChatMessageMatchVisibilityFilter(msg, cfg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.masterOnly === true) return true;
  if (!cfg || cfg.enabled === false || !Array.isArray(cfg.rules) || cfg.rules.length === 0) {
    return false;
  }

  const messageText = String(msg.message ?? '');
  const senderText = String(msg.senderName ?? '');
  const combinedLower = `${senderText} ${messageText}`.toLowerCase();
  const msgLower = messageText.toLowerCase();
  const msgTrimLower = msgLower.trim();
  const senderTrimLower = senderText.toLowerCase().trim();

  for (const rule of cfg.rules) {
    if (!rule || rule.enabled === false) continue;
    const pattern = String(rule.pattern ?? '').trim();
    if (!pattern || pattern.length > 300) continue;

    if (rule.matchType === 'exact') {
      const pLower = pattern.toLowerCase();
      if (msgTrimLower === pLower || senderTrimLower === pLower) {
        return true;
      }
    } else if (rule.matchType === 'regex') {
      try {
        const re = new RegExp(pattern, 'i');
        if (re.test(messageText) || re.test(senderText)) {
          return true;
        }
      } catch {
        // Ignore invalid user regex safely
      }
    } else {
      const pLower = pattern.toLowerCase();
      if (msgLower.includes(pLower) || combinedLower.includes(pLower)) {
        return true;
      }
    }
  }

  return false;
}

function filterChatLogsForViewer(logs, cfg, viewerIsMaster = false) {
  if (!Array.isArray(logs)) return [];
  if (viewerIsMaster === true) return logs;
  return logs.filter((msg) => !doesChatMessageMatchVisibilityFilter(msg, cfg));
}

module.exports = {
  SCRYPT_PREFIX,
  isScryptHash,
  hashPasswordScrypt,
  verifyPasswordAgainstStored,
  ensurePasswordHashedScrypt,
  escapeSqlStringLiteral,
  LoginRateLimiter,
  isPrivateOrLocalOrigin,
  resolveCorsOrigin,
  atomicWriteFileSync,
  getAppPackageVersion,
  normalizeCleanIp,
  isLoopbackIp,
  isPrivateLanIp,
  isTrustedProxyIp,
  resolveTrustedClientIp,
  resolveRequestPublicBaseUrl,
  isMaskedSecretPlaceholder,
  redactArmaCfgSecrets,
  sanitizeNodeConfigForClient,
  sanitizeServerForClient,
  sanitizeBackupDbForClient,
  sanitizeModerationConfigForClient,
  DEFAULT_CHAT_VISIBILITY_FILTER_RULES,
  normalizeChatVisibilityFilterConfig,
  doesChatMessageMatchVisibilityFilter,
  filterChatLogsForViewer,
};
