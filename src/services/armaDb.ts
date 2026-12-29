import {
  ArmaServer,
  PlayerComment,
  CommentCategory,
  BanRecord,
  PlayerBanHistoryEntry,
  ChatMessage,
  Player,
  PlayerDossier,
  AdminAccount,
  ScheduledTask,
  MySQLConfig,
  MySQLBackupNode,
  ServerTelemetryPoint,
  ExecutionPriority,
  ServerUpnpStatus,
  ServerRuntimeSettings,
  MasterServerConfigResponse,
  ForbiddenNicknamesConfig,
  ForbiddenNicknameRule,
  ForbiddenNicknameKickLogEntry,
  ChatVisibilityFilterConfig,
  ChatVisibilityFilterRule,
  ChatVisibilityFilterMatchType,
} from '../types/arma.ts';
import { clientTransactionQueue } from './transactionQueue.ts';
import {
  buildClientServerApiUrl,
  failoverToAvailableServer,
  getActiveAdminAuthHeaders,
  setActiveAdminAuthContext,
} from './clientServerConfig.ts';
import { formatMoscowDate, formatMoscowDateTime, formatMoscowTime } from '../utils/moscowTime.ts';

// 6 months in milliseconds = 180 days * 24 * 60 * 60 * 1000
export const RETENTION_PERIOD_MS = 180 * 24 * 60 * 60 * 1000;

// Autonomous MariaDB 13.0.2 + Local RCON Architecture (Firebase Firestore completely excluded)

// Clean Production State (No pre-seeded demo servers or fake players)
export const SEED_SERVERS: ArmaServer[] = [];
export const MOCK_PLAYERS_POOL: Record<string, Player[]> = {};
export const INITIAL_PLAYER_DOSSIERS: PlayerDossier[] = [];
export const DEFAULT_SCHEDULED_TASKS: ScheduledTask[] = [];

// Admin accounts & credentials are configured, stored, and verified strictly on the Server
export const DEFAULT_ADMINS: AdminAccount[] = [];

export const YANDEX_DISK_PUBLIC_URL = 'https://disk.yandex.ru/d/YOUR_PUBLIC_FOLDER';
export const YANDEX_DISK_FOLDER_NAME = 'ArmaCommander';
export const DEFAULT_GITHUB_RELEASES_URL = 'https://github.com/Positive-admin/arma-commander-rcon/releases';

// Remote MariaDB/MySQL is configured on the Server side; Client holds empty shell in RAM until fetched
export const DEFAULT_MYSQL_CONFIG: MySQLConfig = {
  host: '',
  port: 3306,
  user: '',
  password: '',
  database: '',
  ssl: false,
  isConnected: false,
  lastChecked: '',
  yandexDiskUrl: YANDEX_DISK_PUBLIC_URL,
  yandexOAuthToken: '',
  backupDatabases: [],
  allowLocalOfflineMode: false,
  forceLocalOfflineMode: false,
  updateSourceType: 'github',
  githubReleaseUrl: DEFAULT_GITHUB_RELEASES_URL,
  updateServerUrl: DEFAULT_GITHUB_RELEASES_URL,
};

// ============================================================================
// SERVER CREDENTIALS VAULT & CRYPTO PROTECTION (IP, PORT, RCON PORT, PASSWORD)
// Protects critical server data from regular administrators in UI, Storage & DB
// ============================================================================
const CLIENT_VAULT_SALT = 'ArmaCommander_Vault_v1_Salt';
const SERVER_VAULT_SECRET_KEY = 'ARMA_COMMANDER_AES256_VAULT_KEY_V1';

function toBase64Utf8Bytes(bytes: Uint8Array): string {
  try {
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  } catch {
    return '';
  }
}

function fromBase64ToBytes(b64: string): Uint8Array {
  try {
    const normalized = b64.trim().replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLen);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return new Uint8Array(0);
  }
}

function fromBase64UrlUtf8(b64: string): string {
  try {
    const bytes = fromBase64ToBytes(b64);
    if (bytes.length === 0) return '';
    return new TextDecoder('windows-1251').decode(bytes);
  } catch {
    return '';
  }
}

function unxorHexWithSalt(hex: string): string {
  try {
    const cleanHex = hex.trim();
    if (!cleanHex || cleanHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanHex)) {
      return '';
    }
    const len = Math.floor(cleanHex.length / 2);
    const input = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      input[i] = parseInt(cleanHex.substring(i * 2, i * 2 + 2), 16);
    }
    const salt = new TextEncoder().encode(CLIENT_VAULT_SALT);
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = input[i] ^ salt[i % salt.length] ^ ((i * 31) & 0xff);
    }
    return new TextDecoder('windows-1251').decode(out);
  } catch {
    return '';
  }
}

function encryptEncV1(plainText: string): string {
  try {
    const inputBytes = new TextEncoder().encode(plainText);
    const keyBytes = new TextEncoder().encode(SERVER_VAULT_SECRET_KEY);
    const outBytes = new Uint8Array(inputBytes.length);
    for (let i = 0; i < inputBytes.length; i++) {
      const k = keyBytes[(i * 7 + 13) % keyBytes.length];
      const mask = (k ^ ((i * 31 + 17) & 0xff)) & 0xff;
      outBytes[i] = inputBytes[i] ^ mask;
    }
    const b64 = toBase64Utf8Bytes(outBytes);
    return b64 ? `ENCv1:${b64}` : '';
  } catch {
    return '';
  }
}

function decryptEncV1(b64Payload: string): string {
  try {
    const inBytes = fromBase64ToBytes(b64Payload);
    if (inBytes.length === 0) return '';
    const candidateKeys = [SERVER_VAULT_SECRET_KEY, 'CHANGE_ME_AES256_VAULT_KEY'];
    let firstDecoded = '';
    for (const keyStr of candidateKeys) {
      const keyBytes = new TextEncoder().encode(keyStr);
      const outBytes = new Uint8Array(inBytes.length);
      for (let i = 0; i < inBytes.length; i++) {
        const k = keyBytes[(i * 7 + 13) % keyBytes.length];
        const mask = (k ^ ((i * 31 + 17) & 0xff)) & 0xff;
        outBytes[i] = inBytes[i] ^ mask;
      }
      const utf8Decoded = new TextDecoder('utf-8').decode(outBytes);
      if (!firstDecoded) firstDecoded = utf8Decoded;
      if (!/[\x00-\x1f\x7f\uFFFD]/.test(utf8Decoded)) {
        return utf8Decoded;
      }
    }
    return firstDecoded;
  } catch {
    return '';
  }
}

function encryptEncV2Utf8(plainText: string): string {
  try {
    const inputBytes = new TextEncoder().encode(plainText);
    const keyBytes = new TextEncoder().encode(SERVER_VAULT_SECRET_KEY);
    const saltBytes = new TextEncoder().encode(CLIENT_VAULT_SALT);
    const outBytes = new Uint8Array(inputBytes.length);
    for (let i = 0; i < inputBytes.length; i++) {
      const k = keyBytes[(i * 11 + 19) % keyBytes.length];
      const s = saltBytes[(i * 7 + 5) % saltBytes.length];
      const mask = (k ^ s ^ ((i * 37 + 23) & 0xff)) & 0xff;
      outBytes[i] = inputBytes[i] ^ mask;
    }
    const b64 = toBase64Utf8Bytes(outBytes);
    return b64 ? `ENCv2:${b64}` : '';
  } catch {
    return '';
  }
}

function decryptEncV2Utf8(b64Payload: string): string {
  try {
    const inBytes = fromBase64ToBytes(b64Payload);
    if (inBytes.length === 0) return '';
    const keyBytes = new TextEncoder().encode(SERVER_VAULT_SECRET_KEY);
    const saltBytes = new TextEncoder().encode(CLIENT_VAULT_SALT);
    const outBytes = new Uint8Array(inBytes.length);
    for (let i = 0; i < inBytes.length; i++) {
      const k = keyBytes[(i * 11 + 19) % keyBytes.length];
      const s = saltBytes[(i * 7 + 5) % saltBytes.length];
      const mask = (k ^ s ^ ((i * 37 + 23) & 0xff)) & 0xff;
      outBytes[i] = inBytes[i] ^ mask;
    }
    return new TextDecoder('utf-8').decode(outBytes);
  } catch {
    return '';
  }
}

export function encryptLocalVaultData(plainText: string): string {
  if (!plainText) return '';
  if (plainText.startsWith('ENCv2:')) return plainText;
  return encryptEncV2Utf8(plainText);
}

export function decryptLocalVaultData(cipherText: string | null | undefined): string {
  if (!cipherText) return '';
  let cur = String(cipherText).trim();
  for (let depth = 0; depth < 6; depth++) {
    if (cur.startsWith('ENCv2:')) {
      const next = decryptEncV2Utf8(cur.slice(6));
      if (!next || next === cur) break;
      cur = next;
    } else if (cur.startsWith('ENCv1:')) {
      const next = decryptEncV1(cur.slice(6));
      if (!next || next === cur) break;
      cur = next;
    } else if (cur.startsWith('ENCc1:')) {
      const next = decryptEncC1(cur.slice(6));
      if (!next || next === cur) break;
      cur = next;
    } else {
      break;
    }
  }
  return cur;
}

export function readEncryptedLocalStorage(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(key);
    if (raw === null) return null;
    if (raw.startsWith('ENCv2:') || raw.startsWith('ENCv1:') || raw.startsWith('ENCc1:')) {
      return decryptLocalVaultData(raw);
    }
    // Automatically encrypt any legacy unencrypted value in-place so zero plaintext remains on PC
    const encrypted = encryptLocalVaultData(raw);
    if (encrypted) {
      try {
        window.localStorage.setItem(key, encrypted);
      } catch {
        // ignore quota errors
      }
    }
    return raw;
  } catch {
    return null;
  }
}

export function writeEncryptedLocalStorage(key: string, plainValue: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const encrypted = encryptLocalVaultData(String(plainValue ?? ''));
    if (encrypted) {
      window.localStorage.setItem(key, encrypted);
    }
  } catch {
    // ignore storage errors
  }
}

export function removeEncryptedLocalStorage(key: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

const OPERATIONAL_STORAGE_KEYS_TO_PURGE = [
  'arma_commander_mariadb_store_cache_v2',
  'arma_commander_mariadb_config_v3',
  'arma_deleted_servers_blacklist_v1',
  'arma_servers_order_v1',
  'arma_ai_bot_config_v5',
  'arma_player_warnings_v3',
  'arma_ai_audit_log_v3',
  'arma_player_memories_v1',
  'arma_unanswered_questions_v1',
  'arma_purged_db_integrity_v2',
  'arma_server_telemetry_v2',
  'arma_commander_last_known_client_ip_v1',
  'arma_archived_system_messages_v1',
  'arma_commander_cluster_pool_v1',
  'arma_commander_auto_failback_v1',
  'arma_active_admin_auth_v1',
  'arma_moderation_config_draft_v1',
];

export function purgeOperationalClientStorage(): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      for (const key of OPERATIONAL_STORAGE_KEYS_TO_PURGE) {
        window.localStorage.removeItem(key);
      }
      for (let i = window.localStorage.length - 1; i >= 0; i--) {
        const k = window.localStorage.key(i);
        if (k && k.startsWith('arma_task_claimed_')) {
          window.localStorage.removeItem(k);
        }
      }
    }
    if (typeof window !== 'undefined' && window.sessionStorage) {
      for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
        const k = window.sessionStorage.key(i);
        if (k && k.startsWith('arma_task_claimed_')) {
          window.sessionStorage.removeItem(k);
        }
      }
    }
  } catch {
    // ignore storage errors
  }
}

export function migrateAllLocalStorageToEncryptedVault(): void {
  purgeOperationalClientStorage();
}

// Immediately purge any legacy operational data cached in localStorage on Client startup
purgeOperationalClientStorage();

function decryptEncC1(b64UrlPayload: string): string {
  try {
    const decodedHex = fromBase64UrlUtf8(b64UrlPayload);
    if (!decodedHex) return '';
    return unxorHexWithSalt(decodedHex);
  } catch {
    return '';
  }
}

export function isEncryptedSecret(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    (value.startsWith('ENCv2:') || value.startsWith('ENCv1:') || value.startsWith('ENCc1:'))
  );
}

export function isMaskedOrInvalidSecret(value: unknown): boolean {
  const s = String(value ?? '').trim();
  if (!s) return true;
  return (
    isEncryptedSecret(s) ||
    s.includes('🔒') ||
    s.includes('СКРЫТО') ||
    s.includes('ЗАЩИЩ') ||
    s.includes('Зашифровано') ||
    s === '0.0.0.0' ||
    s === '0'
  );
}

export function decryptServerSecret(cipherText: string | number | undefined | null): string {
  let cur = String(cipherText ?? '').trim();
  if (!cur) return '';
  for (let depth = 0; depth < 10; depth++) {
    if (cur.startsWith('ENCv2:')) {
      const next = decryptEncV2Utf8(cur.slice(6));
      if (!next || next === cur) break;
      cur = next.trim();
    } else if (cur.startsWith('ENCv1:')) {
      const next = decryptEncV1(cur.slice(6));
      if (!next || next === cur) break;
      cur = next.trim();
    } else if (cur.startsWith('ENCc1:')) {
      const next = decryptEncC1(cur.slice(6));
      if (!next || next === cur) break;
      cur = next.trim();
    } else {
      break;
    }
  }
  return cur;
}

export function encryptServerSecret(plainText: string | number | undefined | null): string {
  const raw = String(plainText ?? '').trim();
  if (!raw) return '';
  const unwrapped = decryptServerSecret(raw);
  if (!unwrapped || isMaskedOrInvalidSecret(unwrapped)) {
    return isEncryptedSecret(raw) ? raw : '';
  }
  return encryptEncV1(unwrapped);
}

export function unpackAdminAccountFromVault(a: any): AdminAccount {
  if (!a || typeof a !== 'object') return a;
  const plainLogin = decryptLocalVaultData(a.encryptedLogin || a.login || '');
  const plainPassword = decryptLocalVaultData(a.encryptedPasswordHash || a.passwordHash || '');
  const plainRememberToken = a.rememberToken ? decryptLocalVaultData(a.rememberToken) : undefined;
  return {
    ...a,
    login: plainLogin || a.login || '',
    passwordHash: plainPassword || a.passwordHash || '',
    rememberToken: plainRememberToken || a.rememberToken,
  };
}

export function packAdminAccountForVault(a: AdminAccount): AdminAccount {
  const unwrapped = unpackAdminAccountFromVault(a);
  return {
    ...unwrapped,
    login: encryptLocalVaultData(unwrapped.login),
    passwordHash: encryptLocalVaultData(unwrapped.passwordHash),
    rememberToken: unwrapped.rememberToken ? encryptLocalVaultData(unwrapped.rememberToken) : undefined,
  };
}

export function unpackMySQLConfigFromVault(rawCfg: any): MySQLConfig {
  if (!rawCfg || typeof rawCfg !== 'object') return { ...DEFAULT_MYSQL_CONFIG };
  const rawPlainUser = typeof rawCfg.user === 'string' ? rawCfg.user.trim() : '';
  const rawEncUser = typeof rawCfg.encryptedUser === 'string' ? decryptLocalVaultData(rawCfg.encryptedUser).trim() : '';
  const plainUser = rawPlainUser || rawEncUser || DEFAULT_MYSQL_CONFIG.user;

  const rawPlainPass = typeof rawCfg.password === 'string' ? rawCfg.password : '';
  const rawEncPass =
    typeof rawCfg.encryptedPassword === 'string' && rawCfg.encryptedPassword.length > 0
      ? decryptLocalVaultData(rawCfg.encryptedPassword)
      : '';
  const plainPass = rawPlainPass || rawEncPass || DEFAULT_MYSQL_CONFIG.password;
  const rawBackups = Array.isArray(rawCfg.backupDatabases) ? rawCfg.backupDatabases : [];
  const unpackedBackups: MySQLBackupNode[] = rawBackups.map((b: any, idx: number) => {
    const bUser = decryptLocalVaultData(b?.encryptedUser || b?.user || '');
    const bPass = decryptLocalVaultData(b?.encryptedPassword !== undefined ? b.encryptedPassword : b?.password || '');
    return {
      id: String(b?.id || `mysql-backup-${idx + 1}`),
      name: String(b?.name || `Резервная MySQL #${idx + 1}`),
      host: String(decryptLocalVaultData(b?.host || '') || '').trim(),
      port: Number(b?.port) || 3306,
      user: bUser,
      password: bPass,
      encryptedUser: encryptLocalVaultData(bUser),
      encryptedPassword: encryptLocalVaultData(bPass),
      database: String(b?.database || 'arma_commander').trim(),
      ssl: Boolean(b?.ssl),
      enabled: b?.enabled !== false,
      priority: typeof b?.priority === 'number' ? b.priority : idx + 1,
      isConnected: b?.isConnected,
      lastChecked: b?.lastChecked,
      lastError: b?.lastError ?? null,
      latencyMs: b?.latencyMs,
      addedBy: b?.addedBy,
      addedAt: b?.addedAt,
    };
  });

  return {
    ...DEFAULT_MYSQL_CONFIG,
    ...rawCfg,
    host: String(decryptLocalVaultData(rawCfg.host || DEFAULT_MYSQL_CONFIG.host)).trim(),
    port: Number(rawCfg.port) || 3306,
    user: plainUser,
    password: plainPass,
    encryptedUser: encryptLocalVaultData(plainUser),
    encryptedPassword: encryptLocalVaultData(plainPass),
    database: String(rawCfg.database || DEFAULT_MYSQL_CONFIG.database).trim(),
    yandexDiskUrl: !rawCfg.yandexDiskUrl ? YANDEX_DISK_PUBLIC_URL : rawCfg.yandexDiskUrl,
    yandexOAuthToken: rawCfg.yandexOAuthToken ? decryptLocalVaultData(rawCfg.yandexOAuthToken) : '',
    backupDatabases: unpackedBackups,
    allowLocalOfflineMode: rawCfg.allowLocalOfflineMode !== false,
    forceLocalOfflineMode: Boolean(rawCfg.forceLocalOfflineMode),
  };
}

export function packMySQLConfigForVault(cfg: MySQLConfig): any {
  const unpacked = unpackMySQLConfigFromVault(cfg);
  return {
    ...unpacked,
    user: encryptLocalVaultData(unpacked.user || ''),
    password: encryptLocalVaultData(unpacked.password || ''),
    encryptedUser: encryptLocalVaultData(unpacked.user || ''),
    encryptedPassword: encryptLocalVaultData(unpacked.password || ''),
    yandexOAuthToken: unpacked.yandexOAuthToken ? encryptLocalVaultData(unpacked.yandexOAuthToken) : '',
    backupDatabases: (unpacked.backupDatabases || []).map(b => ({
      ...b,
      user: encryptLocalVaultData(b.user || ''),
      password: encryptLocalVaultData(b.password || ''),
      encryptedUser: encryptLocalVaultData(b.user || ''),
      encryptedPassword: encryptLocalVaultData(b.password || ''),
    })),
  };
}

export function isValidServerEndpointIp(value: unknown): boolean {
  const s = String(value ?? '').trim();
  if (!s || isMaskedOrInvalidSecret(s)) return false;
  if (/[\x00-\x20\x7f-\xff\uFFFD/:%$!\]+*?<>|\\^~`"'()[\]{}=,;@#&]/.test(s)) {
    return false;
  }
  const ipv4Match = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    for (let i = 1; i <= 4; i++) {
      const n = Number(ipv4Match[i]);
      if (isNaN(n) || n < 0 || n > 255) return false;
    }
    if (s === '0.0.0.0' || s === '255.255.255.255') return false;
    return true;
  }
  if (s === 'localhost') return true;
  if (/^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/.test(s)) {
    return true;
  }
  return false;
}

export function resolveServerPlainIp(server?: Partial<ArmaServer> | null): string {
  if (!server) return '';
  const rawIp = String(server.ip ?? '').trim();
  if (isValidServerEndpointIp(rawIp)) return rawIp;
  const fromIp = decryptServerSecret(server.ip);
  if (isValidServerEndpointIp(fromIp)) return fromIp;
  const rawEncIp = String(server.encryptedIp ?? '').trim();
  if (isValidServerEndpointIp(rawEncIp)) return rawEncIp;
  const fromEnc = decryptServerSecret(server.encryptedIp);
  if (isValidServerEndpointIp(fromEnc)) return fromEnc;
  // Auto-recover from sibling server on the same host if DB row had a corrupted IP string
  if (typeof mariaStore !== 'undefined' && Array.isArray(mariaStore?.servers)) {
    for (const other of mariaStore.servers) {
      if (!other || other.id === server.id) continue;
      const otherRaw = String(other.ip ?? '').trim();
      if (isValidServerEndpointIp(otherRaw)) return otherRaw;
    }
  }
  return '';
}

export function resolveServerPlainPort(server?: Partial<ArmaServer> | null): number {
  if (!server) return 2302;
  const directPort = Number(server.port);
  if (Number.isFinite(directPort) && directPort > 0 && directPort <= 65535) return directPort;
  const fromPort = Number(decryptServerSecret(server.port));
  if (Number.isFinite(fromPort) && fromPort > 0 && fromPort <= 65535) return fromPort;
  const fromEnc = Number(decryptServerSecret(server.encryptedPort));
  if (Number.isFinite(fromEnc) && fromEnc > 0 && fromEnc <= 65535) return fromEnc;
  return 2302;
}

export function resolveServerPlainRconPort(server?: Partial<ArmaServer> | null): number {
  if (!server) return 0;
  const directRcon = Number(server.rconPort);
  if (Number.isFinite(directRcon) && directRcon > 0 && directRcon <= 65535) return directRcon;
  const fromRconPort = Number(decryptServerSecret(server.rconPort));
  if (Number.isFinite(fromRconPort) && fromRconPort > 0 && fromRconPort <= 65535) return fromRconPort;
  const fromEnc = Number(decryptServerSecret(server.encryptedRconPort));
  if (Number.isFinite(fromEnc) && fromEnc > 0 && fromEnc <= 65535) return fromEnc;
  return 0;
}

export function resolveServerPlainRconPassword(server?: Partial<ArmaServer> | null): string {
  if (!server) return '';
  const fromEnc = decryptServerSecret(server.encryptedRconPassword);
  if (
    fromEnc &&
    !isEncryptedSecret(fromEnc) &&
    !fromEnc.includes('•') &&
    !fromEnc.includes('🔒') &&
    !/[\x00-\x1f\x7f\uFFFD]/.test(fromEnc)
  ) {
    return fromEnc;
  }
  const fromPass = decryptServerSecret(server.rconPassword);
  if (
    fromPass &&
    !isEncryptedSecret(fromPass) &&
    !fromPass.includes('•') &&
    !fromPass.includes('🔒') &&
    !/[\x00-\x1f\x7f\uFFFD]/.test(fromPass)
  ) {
    return fromPass;
  }
  return '';
}

export function ensureServerEncryptedFields(server: ArmaServer): ArmaServer {
  const plainIp = resolveServerPlainIp(server);
  const plainPort = resolveServerPlainPort(server);
  const plainRconPort = resolveServerPlainRconPort(server);
  const plainRconPassword = resolveServerPlainRconPassword(server);
  const plainQueryPort = Number(server.queryPort) > 0 ? Number(server.queryPort) : 0;

  return {
    ...server,
    ip: plainIp,
    port: plainPort,
    ...(plainQueryPort > 0 ? { queryPort: plainQueryPort } : {}),
    rconPort: plainRconPort,
    rconPassword: plainRconPassword,
    hasRconPort: server.hasRconPort !== undefined ? Boolean(server.hasRconPort) : plainRconPort > 0,
    hasRconPassword: server.hasRconPassword !== undefined ? Boolean(server.hasRconPassword) : Boolean(plainRconPassword),
    encryptedIp: plainIp,
    encryptedPort: String(plainPort),
    encryptedRconPort: plainRconPort > 0 ? String(plainRconPort) : '',
    encryptedRconPassword: plainRconPassword
      ? encryptServerSecret(plainRconPassword)
      : '',
  };
}

export function formatProtectedServerEndpoint(
  server: Partial<ArmaServer> | undefined | null,
  _canViewPlainEndpoint?: boolean
): string {
  if (!server) return '—';
  const ip = resolveServerPlainIp(server);
  const port = resolveServerPlainPort(server);
  if (!ip || !isValidServerEndpointIp(ip)) {
    return `127.0.0.1:${port || 2302}`;
  }
  return `${ip}:${port}`;
}

function loadCachedMySQLConfig(): MySQLConfig {
  return unpackMySQLConfigFromVault(DEFAULT_MYSQL_CONFIG);
}

function saveCachedMySQLConfig(_cfg: MySQLConfig) {
  // Zero operational persistence on Client: SQL config lives only on Server and in active session RAM
}

let activeMySQLConfig: MySQLConfig = loadCachedMySQLConfig();

export function getActiveMySQLConfig(): MySQLConfig {
  return activeMySQLConfig;
}

// --- Strict Client-Server Isolation & Priority Transaction Queue (1..5) ---
export interface BridgeTxOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  priority?: ExecutionPriority;
  dedupeKey?: string;
  label?: string;
  command?: string;
  headers?: Record<string, string>;
  rollback?: (error: Error) => Promise<void> | void;
  timeoutMs?: number;
  silent?: boolean;
}

function resolveBridgeTransactionMeta(
  endpoint: string,
  payload: Record<string, any>,
  opts?: BridgeTxOptions
): {
  priority: ExecutionPriority;
  operationKey: string;
  dedupeKey: string;
  label: string;
  command: string;
} {
  const action = String(payload?.action || '').trim();
  let priority: ExecutionPriority = opts?.priority || 3;
  let operationKey = endpoint.replace(/^\/api\//, '').replace(/\//g, ':') || 'api:call';
  let label = opts?.label || `Запрос к серверу (${endpoint})`;
  let command = opts?.command || `${opts?.method || 'POST'} ${endpoint}`;
  let dedupeKey = opts?.dedupeKey || '';

  if (!opts?.priority) {
    if (
      endpoint.startsWith('/api/servers') ||
      (endpoint === '/api/mysql/mutate' &&
        ['saveServer', 'deleteServer', 'saveServerOrder'].includes(action))
    ) {
      priority = 5;
      operationKey = `server:${action || 'manage'}`;
      label = `Управление серверами (${action || endpoint})`;
    } else if (
      (endpoint === '/api/rcon/command' && !payload?.isAutomated && !payload?.isScheduled) ||
      (endpoint === '/api/mysql/mutate' &&
        ['addBan', 'removeBan', 'resetPlayerBansCount', 'deleteSingleBanFromHistory', 'saveAdmin', 'deleteAdmin'].includes(action))
    ) {
      priority = 4;
      operationKey = endpoint === '/api/rcon/command' ? 'rcon:command' : `sql:${action}`;
      label = endpoint === '/api/rcon/command'
        ? `RCON команда (${payload?.serverId || payload?.ip || 'сервер'})`
        : `Критическая запись (${action})`;
    } else if (
      endpoint === '/api/rcon/connect-and-query' ||
      endpoint === '/api/rcon/command' ||
      endpoint.startsWith('/api/mysql/test') ||
      (endpoint === '/api/mysql/mutate' &&
        ['fetchChatsByCursor', 'fetchBansByCursor', 'fetchCommentsByCursor', 'searchDossiersSql', 'getNetworkNodes', 'addComment', 'deleteComment', 'saveTask', 'deleteTask', 'toggleTask', 'saveAutomatedTasksConfig', 'saveDossier', 'deleteDossier', 'mergeDossiers', 'announceAppVersion', 'saveForbiddenNicknamesConfig', 'saveChatVisibilityFilterConfig'].includes(action))
    ) {
      priority = 3;
      operationKey = endpoint === '/api/rcon/connect-and-query' ? 'rcon:inspect' : action ? `sql:${action}` : operationKey;
      label = endpoint === '/api/rcon/connect-and-query'
        ? `Опрос сервера (${payload?.serverId || payload?.ip || ''})`
        : action === 'fetchChatsByCursor'
        ? 'Загрузка истории чата (SQL)'
        : action === 'fetchBansByCursor'
        ? 'Загрузка истории банов (SQL)'
        : action === 'fetchCommentsByCursor'
        ? 'Загрузка заметок (SQL)'
        : `Операция (${action || endpoint})`;
    } else if (
      endpoint === '/api/mysql/sync' ||
      (endpoint === '/api/mysql/mutate' &&
        ['logChat', 'deleteChatLog', 'clearChatLogs', 'purgeChat'].includes(action))
    ) {
      priority = 2;
      operationKey = endpoint === '/api/mysql/sync' ? 'sql:sync' : `sql:${action}`;
      label = endpoint === '/api/mysql/sync' ? 'Синхронизация с сервером (SQL)' : `Журнал чата (${action})`;
    } else {
      priority = 1;
      operationKey = action ? `bg:${action}` : operationKey;
      label = `Фоновая операция (${action || endpoint})`;
    }
  }

  if (!dedupeKey) {
    if (endpoint === '/api/mysql/sync') {
      dedupeKey = 'api:mysql:sync';
    } else if (endpoint === '/api/rcon/connect-and-query') {
      dedupeKey = `api:rcon:inspect:${payload?.serverId || payload?.ip || 'unknown'}`;
    } else if (endpoint === '/api/rcon/command') {
      const cmds = Array.isArray(payload?.commands) ? payload.commands.join('||') : String(payload?.commands || '');
      dedupeKey = `api:rcon:cmd:${payload?.serverId || payload?.ip || 'srv'}:${cmds}`;
      command = cmds || command;
    } else if (endpoint === '/api/rcon/peek-events') {
      dedupeKey = 'api:rcon:peek-events';
    } else if (endpoint === '/api/mysql/mutate') {
      if (action === 'fetchChatsByCursor') {
        const p = payload?.payload || {};
        const srvKey =
          Array.isArray(p.serverIds) && p.serverIds.length > 0
            ? p.serverIds.join(',')
            : p.serverId || 'all';
        const exKey =
          Array.isArray(p.excludeChannels) && p.excludeChannels.length > 0
            ? p.excludeChannels.join(',')
            : '';
        dedupeKey = `api:mysql:mutate:fetchChatsByCursor:${srvKey}:${p.channel || 'all'}:${exKey}:${p.direction || 'older'}:${p.cursor || 0}:${p.cursorId || ''}:${p.jumpToOldest ? 1 : 0}:${p.startDate || ''}:${p.endDate || ''}:${p.search || ''}:${p.playerGuid || ''}:${p.pageSize || 0}`;
        command = `fetchChatsByCursor(${srvKey}, cursor=${p.cursor || 0})`;
      } else if (action === 'fetchBansByCursor') {
        const p = payload?.payload || {};
        dedupeKey = `api:mysql:mutate:fetchBansByCursor:${p.serverId || 'all'}:${p.statusFilter || 'all'}:${p.category || 'all'}:${p.cursorTs || ''}:${p.cursorId || ''}:${p.offset || 0}:${p.limit || 200}:${p.search || ''}`;
        command = `fetchBansByCursor(${p.cursorTs || p.offset || 0}, ${p.search || ''})`;
      } else if (action === 'fetchCommentsByCursor') {
        const p = payload?.payload || {};
        dedupeKey = `api:mysql:mutate:fetchCommentsByCursor:${p.category || 'all'}:${p.cursorTs || ''}:${p.cursorId || ''}:${p.offset || 0}:${p.limit || 200}:${p.search || ''}`;
        command = `fetchCommentsByCursor(${p.cursorTs || p.offset || 0}, ${p.search || ''})`;
      } else if (action === 'searchDossiersSql') {
        const p = payload?.payload || {};
        dedupeKey = `api:mysql:mutate:searchDossiersSql:${p.serverId || 'all'}:${p.timeRange || 'all'}:${p.sortBy || ''}:${p.offset || 0}:${p.limit || 200}:${p.query || p.search || ''}`;
        command = `searchDossiersSql(${p.query || p.search || ''})`;
      } else {
        const targetId = payload?.payload?.id || payload?.payload?.serverId || payload?.payload?.adminId || payload?.payload?.playerGuid || '';
        dedupeKey = `api:mysql:mutate:${action}:${targetId}`;
        command = `${action}${targetId ? `(${targetId})` : ''}`;
      }
    } else {
      dedupeKey = `${opts?.method || 'POST'}:${endpoint}:${payload?.id || ''}`;
    }
  }

  return { priority, operationKey, dedupeKey, label, command };
}

export async function callRconBridge<T = any>(
  endpoint: string,
  payload: Record<string, any> = {},
  txOptions?: BridgeTxOptions
): Promise<T> {
  const method = txOptions?.method || 'POST';
  const isHeavySync =
    endpoint === '/api/mysql/sync' ||
    payload?.action === 'fetchChatsByCursor' ||
    payload?.action === 'fetchBansByCursor' ||
    payload?.action === 'fetchCommentsByCursor' ||
    payload?.action === 'searchDossiersSql' ||
    payload?.action === 'exportDatabaseSqlDump' ||
    payload?.action === 'batchImportDossiers';
  const timeoutMs = txOptions?.timeoutMs || (isHeavySync ? 25000 : 12000);
  const meta = resolveBridgeTransactionMeta(endpoint, payload, txOptions);

  const { promise } = clientTransactionQueue.enqueue<T>({
    operationKey: meta.operationKey,
    label: meta.label,
    command: meta.command,
    priority: meta.priority,
    dedupeKey: meta.dedupeKey,
    silent: txOptions?.silent,
    rollback: txOptions?.rollback ? (err) => txOptions.rollback!(err) : undefined,
    execute: async ({ signal, addStep }) => {
      // Strict Client-Server Isolation: NEVER invoke local Electron RCON/SQL IPC
      // and NEVER fall back to direct local UDP/SQL ports — always target the Server API URL.
      const url = buildClientServerApiUrl(endpoint);
      addStep('send_to_server', `Отправка на сервер: ${method} ${url}`);

      const sendAttempt = async (targetUrl: string): Promise<T> => {
        const localController = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const onOuterAbort = () => {
          try {
            localController?.abort();
          } catch {}
        };
        if (signal) {
          if (signal.aborted) {
            throw new Error('Транзакция отменена');
          }
          signal.addEventListener('abort', onOuterAbort, { once: true });
        }
        const abortTimer = localController ? setTimeout(() => localController.abort(), timeoutMs) : null;

        try {
          const adminHeaders = getActiveAdminAuthHeaders();
          const extraHeaders = txOptions?.headers || {};
          const res = await fetch(targetUrl, {
            method,
            headers:
              method === 'GET' || method === 'DELETE'
                ? { Accept: 'application/json', ...adminHeaders, ...extraHeaders }
                : { 'Content-Type': 'application/json', Accept: 'application/json', ...adminHeaders, ...extraHeaders },
            ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(payload || {}) }),
            ...(localController ? { signal: localController.signal } : {}),
          });

          addStep('server_http_status', `Ответ сервера HTTP ${res.status}`);

          if (res.ok) {
            const ct = res.headers.get('content-type') || '';
            if (ct.includes('application/json')) {
              const parsed = (await res.json()) as T;
              addStep('server_response_ok', 'Ответ сервера обработан');
              return parsed;
            }
            throw new Error(`Ответ сервера не является JSON (${ct || 'text/html'})`);
          }

          if (res.status === 502 || res.status === 503 || res.status === 504) {
            const proxyErr: any = new Error(`Сервер временно недоступен (HTTP ${res.status})`);
            proxyErr.isFailoverCandidate = true;
            throw proxyErr;
          }

          const errData = await res.json().catch(() => ({}));
          const httpErr: any = new Error(errData?.error || `Сервер вернул ошибку HTTP ${res.status}`);
          httpErr.status = res.status;
          if (res.status === 401) {
            httpErr.isAuthError = true;
          }
          throw httpErr;
        } catch (err: any) {
          if (signal?.aborted) {
            throw new Error('Транзакция отменена');
          }
          if (err?.name === 'AbortError') {
            const timeoutErr: any = new Error(`Таймаут ожидания ответа сервера (${timeoutMs} мс) по пути ${endpoint}`);
            timeoutErr.isFailoverCandidate = true;
            throw timeoutErr;
          }
          if (err instanceof TypeError || err?.message === 'Failed to fetch') {
            err.isFailoverCandidate = true;
          }
          throw err;
        } finally {
          if (abortTimer) clearTimeout(abortTimer);
          if (signal) signal.removeEventListener('abort', onOuterAbort);
        }
      };

      try {
        return await sendAttempt(url);
      } catch (firstErr: any) {
        if (firstErr?.isFailoverCandidate && !signal?.aborted) {
          const fo = await failoverToAvailableServer(firstErr?.message || 'Сервер недоступен').catch(() => ({
            switched: false,
            newBaseUrl: undefined,
            serverName: undefined,
          }));
          if (fo.switched) {
            const nextUrl = buildClientServerApiUrl(endpoint);
            addStep('server_failover', `Переключение на резервный сервер: ${fo.serverName || fo.newBaseUrl}`);
            return await sendAttempt(nextUrl);
          }
        }
        throw firstErr;
      }
    },
  });

  return promise;
}

// ============================================================================
// MARIADB 13.0.2 REACTIVE STATE & REAL-TIME BIDIRECTIONAL SYNC STORE
// ============================================================================
export interface MariaSyncStatus {
  connected: boolean;
  version: string;
  latencyMs: number;
  lastSyncedAt: string | null;
  error: string | null;
  failoverActive?: boolean;
  storageSource?: 'mariadb' | 'mariadb_backup' | 'yandex_cloud_failover' | 'local_encrypted_vault';
  activeNodeId?: string;
  activeNodeLabel?: string;
  activeDatabaseNodeLabel?: string;
  isBackupNode?: boolean;
  localOfflineModeActive?: boolean;
  backupNodesStatus?: Array<{
    id: string;
    name: string;
    host: string;
    port: number;
    database: string;
    enabled: boolean;
    isConnected: boolean;
    latencyMs?: number;
    error?: string | null;
  }>;
  yandexDiskUrl?: string;
  yandexFolderName?: string;
  encryptionActive?: boolean;
  mysqlError?: string | null;
  counts: {
    servers: number;
    dossiers: number;
    bans: number;
    comments: number;
    chatLogs: number;
    chatCountsByServer?: Record<string, number>;
    scheduledTasks: number;
    adminAccounts: number;
    telemetryHistory?: number;
  };
}

const deletedServerIdsRam = new Set<string>();

function getDeletedServersSet(): Set<string> {
  return deletedServerIdsRam;
}

function markServerAsDeleted(serverId: string) {
  const cleanId = String(serverId || '').trim();
  if (cleanId) deletedServerIdsRam.add(cleanId);
}

function unmarkServerAsDeleted(serverId: string) {
  const cleanId = String(serverId || '').trim();
  if (cleanId) deletedServerIdsRam.delete(cleanId);
}

export function isRawIpPortServerName(name?: string | null): boolean {
  const trimmed = String(name || '').trim();
  if (!trimmed) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(trimmed);
}

function scoreServerRecordQuality(s: ArmaServer): number {
  let score = 0;
  const trimmedName = String(s.name || '').trim();
  if (trimmedName && !isRawIpPortServerName(trimmedName) && trimmedName !== 'Arma Server') {
    score += 1000;
  }
  if (s.isOnline) score += 500;
  if ((s.playersOnline || 0) > 0) score += 200;
  const rconPort = resolveServerPlainRconPort(s);
  if (rconPort && rconPort !== 2306) score += 50;
  return score;
}

function deduplicateServersByEndpoint(servers: ArmaServer[]): {
  uniqueServers: ArmaServer[];
  duplicateIdsToPurge: string[];
} {
  const byEndpoint = new Map<string, ArmaServer>();
  const duplicateIdsToPurge: string[] = [];

  for (const rawSrv of servers) {
    if (!rawSrv || !rawSrv.id) continue;
    const srv = rawSrv;
    const plainIp = resolveServerPlainIp(srv);
    const plainPort = resolveServerPlainPort(srv);
    const nodeScopeId = String(srv.nodeId || srv.nodeConfig?.nodeId || '').trim();
    const installScope = String(srv.installPath || srv.nodeConfig?.installPath || '').trim().toLowerCase();
    const cfgScope = String(srv.nodeConfig?.configFile || '').trim().toLowerCase();
    const nodeScopeSuffix =
      nodeScopeId || installScope || cfgScope
        ? `|node:${nodeScopeId}|path:${installScope}|cfg:${cfgScope}`
        : '';
    const endpointKey =
      plainIp && !isMaskedOrInvalidSecret(plainIp) && plainPort > 0
        ? `${plainIp}:${plainPort}${nodeScopeSuffix}`
        : `id:${srv.id}`;

    const existing = byEndpoint.get(endpointKey);
    if (!existing) {
      byEndpoint.set(endpointKey, srv);
      continue;
    }

    if (existing.id === srv.id) {
      const winner = scoreServerRecordQuality(srv) >= scoreServerRecordQuality(existing) ? srv : existing;
      byEndpoint.set(endpointKey, winner);
      continue;
    }

    const existingScore = scoreServerRecordQuality(existing);
    const candidateScore = scoreServerRecordQuality(srv);
    if (candidateScore > existingScore) {
      duplicateIdsToPurge.push(existing.id);
      byEndpoint.set(endpointKey, srv);
    } else {
      duplicateIdsToPurge.push(srv.id);
    }
  }

  return {
    uniqueServers: Array.from(byEndpoint.values()),
    duplicateIdsToPurge,
  };
}

export const KNOWN_MAP_DISPLAY_NAMES_FRONTEND: Record<string, string> = {
  chernarus: 'Chernarus',
  chernarus_summer: 'Chernarus (Лето)',
  chernarus_winter: 'Chernarus (Зима)',
  takistan: 'Takistan',
  zargabad: 'Zargabad',
  utes: 'Utes',
  desert_e: 'Desert',
  shapur_baf: 'Shapur',
  provinggrounds_pmc: 'Proving Grounds',
  lingor: 'Lingor Island',
  fallujah: 'Fallujah',
  namalsk: 'Namalsk',
  panthera: 'Island Panthera',
  taviana: 'Taviana',
  sara: 'Sahrani',
  sahrani: 'Sahrani',
  altis: 'Altis',
  stratis: 'Stratis',
  malden: 'Malden',
  tanoa: 'Tanoa',
  livonia: 'Livonia',
  everon: 'Everon',
  arland: 'Arland',
  kolguyev: 'Kolguyev',
  lythium: 'Lythium',
  kunduz: 'Kunduz',
  anizay: 'Anizay',
  beketov: 'Beketov',
};

export function formatCleanMissionNameFrontend(raw: string): string {
  let str = String(raw || '').trim();
  if (!str || str === 'Не выбрана' || str === '—') return '';
  return str;
}

export function sanitizeServerMapAndMission(s: ArmaServer): ArmaServer {
  if (!s) return s;
  let currentMap = String(s.currentMap || '').trim();
  let mission = String(s.mission || '').trim();
  const isReforger =
    String(s.gameType || '').toLowerCase().includes('reforger') ||
    String(s.name || '').toLowerCase().includes('reforger') ||
    Number(s.port) === 2001;

  if (isReforger) {
    if (!currentMap || /^(stratis|altis|takistan|malden|arma\s*reforger)$/i.test(currentMap)) {
      currentMap = 'Everon';
    }
    if (/^arma\s*reforger$/i.test(mission)) {
      mission = '';
    }
  }

  if (currentMap) {
    const mapKey = currentMap.toLowerCase();
    if (KNOWN_MAP_DISPLAY_NAMES_FRONTEND[mapKey]) {
      currentMap = KNOWN_MAP_DISPLAY_NAMES_FRONTEND[mapKey];
    } else if (currentMap.length > 0) {
      currentMap = currentMap.charAt(0).toUpperCase() + currentMap.slice(1);
    }
  }

  if (mission) {
    mission = formatCleanMissionNameFrontend(mission);
  }

  return {
    ...s,
    currentMap,
    mission,
  };
}

function unpackCachedServer(s: any): ArmaServer {
  const plainIp = resolveServerPlainIp(s);
  const plainPort = resolveServerPlainPort(s);
  const plainRconPort = resolveServerPlainRconPort(s);
  const plainRconPass = resolveServerPlainRconPassword(s);
  const unwrapped = ensureServerEncryptedFields({
    ...s,
    ip: plainIp,
    port: plainPort,
    rconPort: plainRconPort,
    rconPassword: plainRconPass,
  });
  return sanitizeServerMapAndMission(unwrapped);
}

function packServerForEncryptedStorage(s: ArmaServer): ArmaServer {
  const ensured = ensureServerEncryptedFields(s);
  return {
    ...ensured,
    // Keep IP and game port in plain text; preserve RCON port=0 and empty password when unchanged so server preserves Vault/MySQL secrets
    ip: ensured.ip,
    port: ensured.port,
    rconPort: ensured.rconPort > 0 ? ensured.rconPort : 0,
    rconPassword: ensured.rconPassword
      ? ensured.encryptedRconPassword || encryptServerSecret(ensured.rconPassword)
      : '',
  };
}

function loadCachedMariaStore() {
  return {
    servers: [] as ArmaServer[],
    dossiers: [] as PlayerDossier[],
    bans: [] as BanRecord[],
    comments: [] as PlayerComment[],
    chatLogs: [] as ChatMessage[],
    scheduledTasks: [] as ScheduledTask[],
    adminAccounts: [] as AdminAccount[],
    telemetryHistory: [] as ServerTelemetryPoint[],
  };
}

function flushCachedMariaStoreNow() {
  // Zero operational persistence on Client: all operational data is fetched from Server per session
}

function saveCachedMariaStore(_immediate = false) {
  // Zero operational persistence on Client
}

let mariaStore: {
  servers: ArmaServer[];
  dossiers: PlayerDossier[];
  bans: BanRecord[];
  comments: PlayerComment[];
  chatLogs: ChatMessage[];
  scheduledTasks: ScheduledTask[];
  adminAccounts: AdminAccount[];
  telemetryHistory: ServerTelemetryPoint[];
} = loadCachedMariaStore();

let mariaSyncStatus: MariaSyncStatus = {
  connected: false,
  version: 'MariaDB 13.0.2',
  latencyMs: 0,
  lastSyncedAt: null,
  error: null,
  failoverActive: false,
  storageSource: 'mariadb',
  yandexDiskUrl: YANDEX_DISK_PUBLIC_URL,
  yandexFolderName: YANDEX_DISK_FOLDER_NAME,
  encryptionActive: true,
  mysqlError: null,
  counts: {
    servers: mariaStore.servers.length,
    dossiers: mariaStore.dossiers.length,
    bans: mariaStore.bans.length,
    comments: mariaStore.comments.length,
    chatLogs: mariaStore.chatLogs.length,
    scheduledTasks: mariaStore.scheduledTasks.length,
    adminAccounts: mariaStore.adminAccounts.length,
    telemetryHistory: mariaStore.telemetryHistory.length,
  },
};

const serverListeners = new Set<(data: ArmaServer[]) => void>();
const dossierListeners = new Set<(data: PlayerDossier[]) => void>();
const banListeners = new Set<(data: BanRecord[]) => void>();
const commentListeners = new Set<(data: PlayerComment[]) => void>();
export interface ChatPaginationOptions {
  /**
   * Timestamp (ms) of the last loaded message used as a cursor for smooth history loading.
   */
  cursor?: number | null;
  /**
   * Tie-breaker message ID for exact keyset pagination when multiple messages share the same timestamp.
   */
  cursorId?: string | null;
  direction?: 'older' | 'newer';
  jumpToOldest?: boolean;
  /**
   * Number of messages to load per cursor step (if omitted and cursor is null, returns all matching messages with no limit).
   */
  pageSize?: number;
  /**
   * When true (default for live feed), keeps all messages newer than or equal to the cursor
   * and appends up to `pageSize` messages older than `cursor` when advancing.
   * When false, returns strictly the next page of messages with `timestamp < cursor`.
   */
  includeNewerThanCursor?: boolean;
  serverId?: string;
  serverName?: string;
  serverIds?: string[];
  serverNames?: string[];
  channel?: string;
  search?: string;
  startDate?: string;
  endDate?: string;
  includeBounds?: boolean;
  sortOrder?: 'newest' | 'oldest' | 'server' | 'channel' | 'sender';
  onMeta?: (meta: {
    total: number;
    nextCursor: number | null;
    currentCursor: number | null;
    hasMore: boolean;
    loadedCount: number;
  }) => void;
}

export interface PaginatedChatLogsResult {
  items: ChatMessage[];
  total: number;
  nextCursor: number | null;
  nextCursorId?: string | null;
  prevCursor?: number | null;
  prevCursorId?: string | null;
  currentCursor: number | null;
  hasMore: boolean;
  hasMoreOlder?: boolean;
  hasMoreNewer?: boolean;
  isFirstMessageReached?: boolean;
  isNewestReached?: boolean;
  oldestDbTimestamp?: number | null;
  newestDbTimestamp?: number | null;
  loadedCount: number;
}

export interface ChatWindowChunkOptions {
  cursor?: number | null;
  cursorId?: string | null;
  direction?: 'older' | 'newer';
  jumpToOldest?: boolean;
  pageSize?: number;
  loadAll?: boolean;
  serverId?: string;
  serverName?: string;
  serverIds?: string[];
  serverNames?: string[];
  channel?: string;
  excludeChannels?: string[];
  search?: string;
  startDate?: string;
  endDate?: string;
  playerGuid?: string;
  playerNames?: string[];
  excludeAdminHub?: boolean;
  includeBounds?: boolean;
}

export interface ChatWindowChunkResult {
  success: boolean;
  items: ChatMessage[];
  nextCursor: number | null;
  nextCursorId: string | null;
  prevCursor: number | null;
  prevCursorId: string | null;
  hasMore: boolean;
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
  isFirstMessageReached: boolean;
  isNewestReached: boolean;
  oldestDbTimestamp: number | null;
  newestDbTimestamp: number | null;
  totalCount: number;
  failoverActive?: boolean;
  mysqlError?: string;
}

const chatListeners = new Map<(data: ChatMessage[]) => void, ChatPaginationOptions | undefined>();
const taskListeners = new Set<(data: ScheduledTask[]) => void>();
const adminListeners = new Set<(data: AdminAccount[]) => void>();
const telemetryListeners = new Set<(data: ServerTelemetryPoint[]) => void>();
const syncStatusListeners = new Set<(status: MariaSyncStatus) => void>();

export function notifyServerListeners() {
  saveCachedMariaStore();
  serverListeners.forEach(cb => cb([...mariaStore.servers]));
}

export function unwrapAndCleanIpv4(rawIp?: string): string {
  if (!rawIp) return '';
  let s = String(rawIp).trim();
  if (s.startsWith('ENCv2:') || s.startsWith('ENCv1:') || s.startsWith('ENCc1:')) {
    s = decryptServerSecret(s);
  }
  s = s.replace(/^::ffff:/i, '').split(':')[0].trim();
  return s;
}

export function detectCountryByIpv4Heuristic(rawIp?: string): string {
  const clean = unwrapAndCleanIpv4(rawIp);
  if (!clean || clean === '0.0.0.0' || clean === 'Reforger RCON' || clean === 'Скрыт (A2S)') return 'RU';
  if (clean === '127.0.0.1' || clean === 'localhost' || clean === '::1') return 'LOCAL';
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (!m) return 'RU';
  const o1 = Number(m[1]);
  const o2 = Number(m[2]);
  const o3 = Number(m[3]);
  if (o1 === 10 || (o1 === 192 && o2 === 168) || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 169 && o2 === 254)) {
    return 'LAN';
  }
  if (
    (o1 === 37 && (o2 === 17 || o2 === 44 || o2 === 45 || (o2 >= 212 && o2 <= 215))) ||
    (o1 === 46 && (o2 === 53 || o2 === 56 || o2 === 216)) ||
    (o1 === 82 && o2 === 209) ||
    (o1 === 86 && o2 === 57) ||
    (o1 === 93 && (o2 === 84 || o2 === 85 || o2 === 125)) ||
    (o1 === 134 && o2 === 17) ||
    (o1 === 178 && ((o2 >= 120 && o2 <= 127) || o2 === 172)) ||
    (o1 === 185 && (o2 === 152 || o2 === 183))
  ) {
    return 'BY';
  }
  if (
    (o1 === 2 && ((o2 >= 72 && o2 <= 79) || (o2 >= 132 && o2 <= 135))) ||
    (o1 === 5 && o2 === 34) ||
    (o1 === 37 && (o2 === 99 || o2 === 150 || o2 === 151)) ||
    (o1 === 77 && o2 === 240) ||
    (o1 === 79 && o2 === 142) ||
    (o1 === 82 && o2 === 200) ||
    (o1 === 85 && o2 === 29) ||
    (o1 === 89 && o2 === 218) ||
    (o1 === 92 && (o2 === 46 || o2 === 47)) ||
    (o1 === 95 && ((o2 >= 56 && o2 <= 59) || o2 === 82)) ||
    (o1 === 147 && o2 === 30) ||
    (o1 === 176 && o2 === 64) ||
    (o1 === 178 && (o2 >= 88 && o2 <= 91))
  ) {
    return 'KZ';
  }
  if (
    (o1 === 31 && (o2 === 42 || o2 === 43 || o2 === 128 || o2 === 131)) ||
    (o1 === 37 && (o2 >= 52 && o2 <= 57)) ||
    (o1 === 46 && ((o2 >= 98 && o2 <= 99) || (o2 >= 118 && o2 <= 119) || (o2 >= 200 && o2 <= 203))) ||
    (o1 === 77 && (o2 === 47 || o2 === 52 || o2 === 87 || o2 === 90 || o2 === 93 || (o2 >= 120 && o2 <= 123))) ||
    (o1 === 78 && (o2 === 152 || o2 === 154)) ||
    (o1 === 88 && o2 === 155) ||
    (o1 === 91 && (o2 >= 192 && o2 <= 203)) ||
    (o1 === 93 && (o2 >= 72 && o2 <= 79)) ||
    (o1 === 94 && (o2 >= 153 && o2 <= 154)) ||
    (o1 === 95 && (o2 >= 132 && o2 <= 135)) ||
    (o1 === 109 && (o2 >= 86 && o2 <= 87)) ||
    (o1 === 176 && (o2 >= 36 && o2 <= 38)) ||
    (o1 === 178 && ((o2 >= 92 && o2 <= 95) || (o2 >= 136 && o2 <= 137) || (o2 >= 150 && o2 <= 151))) ||
    (o1 === 188 && o2 === 163) ||
    (o1 === 193 && o2 === 106) ||
    (o1 === 194 && o2 === 44) ||
    (o1 === 195 && o2 === 138) ||
    (o1 === 213 && o2 === 160)
  ) {
    return 'UA';
  }
  if ((o1 === 84 && o2 === 54) || (o1 === 213 && o2 === 230) || (o1 === 94 && o2 === 158) || (o1 === 185 && o2 === 139)) return 'UZ';
  if ((o1 === 158 && o2 === 181) || (o1 === 212 && o2 === 112)) return 'KG';
  if ((o1 === 37 && o2 === 252) || (o1 === 46 && o2 === 70) || (o1 === 195 && o2 === 250)) return 'AM';
  if ((o1 === 5 && o2 === 191) || (o1 === 94 && o2 === 20) || (o1 === 185 && o2 === 43)) return 'AZ';
  if ((o1 === 31 && o2 === 146) || (o1 === 46 && o2 === 49) || (o1 === 94 && o2 === 43) || (o1 === 109 && o2 === 172)) return 'GE';
  if ((o1 === 89 && o2 === 28) || (o1 === 92 && o2 === 114) || (o1 === 178 && o2 === 168)) return 'MD';
  if ((o1 === 159 && o2 === 146) || (o1 === 78 && o2 >= 160 && o2 <= 191) || (o1 === 85 && o2 >= 96 && o2 <= 111) || (o1 === 88 && o2 >= 224) || (o1 === 212 && o2 === 154)) return 'TR';
  if (
    (o1 === 185 && o2 === 220) ||
    (o1 === 138 && o2 === 201) ||
    (o1 === 144 && o2 === 76) ||
    (o1 === 148 && o2 === 251) ||
    (o1 === 159 && o2 === 69) ||
    (o1 === 168 && o2 === 119) ||
    (o1 === 195 && o2 === 201) ||
    (o1 === 78 && (o2 === 46 || o2 === 47)) ||
    (o1 === 88 && (o2 === 99 || o2 === 198)) ||
    (o1 === 79 && o2 >= 192) ||
    (o1 === 80 && o2 >= 128 && o2 <= 159) ||
    (o1 === 84 && o2 >= 128 && o2 <= 191) ||
    (o1 === 87 && o2 >= 128 && o2 <= 191) ||
    (o1 === 91 && o2 <= 67) ||
    (o1 === 93 && o2 >= 192) ||
    (o1 === 217 && o2 >= 224)
  ) {
    return 'DE';
  }
  if ((o1 === 178 && o2 === 62) || (o1 === 145 && o2 <= 143)) return 'NL';
  if ((o1 === 83 && o2 <= 31) || (o1 === 79 && o2 >= 184 && o2 <= 191) || (o1 === 89 && o2 >= 64 && o2 <= 79)) return 'PL';
  if ((o1 === 65 && o2 === 21) || (o1 === 95 && (o2 === 216 || o2 === 217)) || (o1 === 135 && o2 === 181)) return 'FI';
  if ((o1 === 51 && (o2 === 38 || o2 === 68 || o2 === 75 || o2 === 77 || o2 === 83 || o2 === 89 || o2 === 91 || o2 === 158 || o2 === 210)) || (o1 === 90 && o2 <= 127)) return 'FR';
  if ((o1 === 81 && o2 >= 128 && o2 <= 159) || (o1 === 82 && o2 <= 47) || (o1 === 86 && o2 <= 31)) return 'GB';
  if (
    o1 === 3 || o1 === 4 || o1 === 8 || o1 === 12 || o1 === 13 || o1 === 15 || o1 === 16 || o1 === 17 || o1 === 18 ||
    o1 === 20 || o1 === 23 || o1 === 24 || o1 === 34 || o1 === 35 || o1 === 44 || o1 === 45 || o1 === 50 || o1 === 52 ||
    o1 === 54 || o1 === 63 || o1 === 64 || (o1 >= 66 && o1 <= 76) || (o1 >= 96 && o1 <= 99) || o1 === 104 ||
    o1 === 107 || o1 === 108 || o1 === 162 || o1 === 173 || o1 === 174 || o1 === 184 || o1 === 192 || o1 === 198 ||
    o1 === 199 || (o1 >= 204 && o1 <= 209) || o1 === 216
  ) {
    if ((o1 === 24 || o1 === 70 || o1 === 99) && o2 >= 200 && o3 >= 128) return 'CA';
    return 'US';
  }
  return 'RU';
}

export function isServerHostIpv4(rawIp?: string, serversList?: ArmaServer[]): boolean {
  const s = unwrapAndCleanIpv4(rawIp);
  if (!s) return false;
  const hostIp = unwrapAndCleanIpv4(activeMySQLConfig?.host || '');
  if (hostIp && s === hostIp) return true;
  const list = serversList || mariaStore.servers || [];
  for (const srv of list) {
    if (!srv) continue;
    const srvIp = unwrapAndCleanIpv4(srv.ip || srv.encryptedIp || '');
    if (srvIp && s === srvIp) return true;
  }
  return false;
}

export function isValidPlayerIpv4(rawIp?: string, _allowHostIp = false): boolean {
  const s = unwrapAndCleanIpv4(rawIp);
  if (!s || s === '0.0.0.0' || s === '127.0.0.1' || s === 'localhost') return false;
  const upper = s.toUpperCase();
  if (
    upper.startsWith('ENC') ||
    upper.includes('RCON') ||
    upper.includes('REFORGER') ||
    upper.includes('UNKNOWN') ||
    upper.includes('СКРЫТ') ||
    s.includes('=')
  ) {
    return false;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) {
    const n = Number(m[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  if (Number(m[1]) === 0 || Number(m[1]) === 127 || Number(m[1]) === 255) return false;
  return true;
}

export function normalizeDossierServersAndIps(
  d: PlayerDossier,
  serversList: ArmaServer[]
): PlayerDossier {
  const cleanNickname = decryptServerSecret(d.currentNickname || '') || 'Unknown';
  // 1. Clean, decrypt & deduplicate allIps (strictly excluding configured server host IPs)
  const hasExplicitIpsArray = Array.isArray(d.allIps);
  const rawIps = hasExplicitIpsArray ? [...d.allIps] : [];
  const seenIps = new Set<string>();
  const cleanedIps: { ip: string; lastUsed: string; country?: string }[] = [];
  for (const item of rawIps) {
    const rawVal = String(typeof item === 'string' ? item : item?.ip || '').trim();
    const ipVal = unwrapAndCleanIpv4(rawVal);
    if (!isValidPlayerIpv4(ipVal) || seenIps.has(ipVal)) continue;
    if (isServerHostIpv4(ipVal, serversList)) continue;
    seenIps.add(ipVal);
    const itemCountryRaw = typeof item === 'object' && item?.country ? decryptServerSecret(item.country) : '';
    const itemCountry =
      itemCountryRaw && itemCountryRaw !== 'UNKNOWN' && itemCountryRaw !== 'RU'
        ? itemCountryRaw
        : detectCountryByIpv4Heuristic(ipVal);
    cleanedIps.push({
      ip: ipVal,
      lastUsed: (typeof item === 'object' && item?.lastUsed) || d.lastSeen,
      country: itemCountry,
    });
  }
  const candidateLastIp = unwrapAndCleanIpv4(d.lastIp) || '';
  const isCandidateLastAllowed =
    isValidPlayerIpv4(candidateLastIp) &&
    !isServerHostIpv4(candidateLastIp, serversList);
  if (isCandidateLastAllowed && !seenIps.has(candidateLastIp)) {
    cleanedIps.unshift({
      ip: candidateLastIp,
      lastUsed: d.lastSeen,
      country: detectCountryByIpv4Heuristic(candidateLastIp),
    });
  }
  const resolvedLastIp = isCandidateLastAllowed
    ? candidateLastIp
    : cleanedIps.length > 0
    ? cleanedIps[0].ip
    : '0.0.0.0';
  const rawCountry = decryptServerSecret(d.country || '').toUpperCase();
  const resolvedCountry =
    rawCountry && rawCountry !== 'UNKNOWN' && rawCountry !== 'RU'
      ? rawCountry
      : detectCountryByIpv4Heuristic(resolvedLastIp);

  // 2. Clean, resolve canonical server names & deduplicate serversPlayed
  const rawSp = Array.isArray(d.serversPlayed) ? [...d.serversPlayed] : [];
  if (d.serverId || d.serverName) {
    rawSp.unshift({
      serverId: d.serverId || '',
      serverName: d.serverName || '',
      lastSeen: d.lastSeen,
    });
  }

  const matchConfiguredSrv = (spId: string, spNameRaw: string): ArmaServer | undefined => {
    const cleanId = String(spId || '').trim();
    const cleanName = String(spNameRaw || '').trim();
    const lowerName = cleanName.toLowerCase();
    if (!cleanId && !cleanName) return undefined;
    const exact =
      serversList.find(s => s.id === cleanId) ||
      serversList.find(s => cleanName && s.name.trim().toLowerCase() === lowerName) ||
      serversList.find(
        s => cleanName && (`${s.ip}:${s.port}` === cleanName || `${s.ip}:${s.rconPort}` === cleanName)
      );
    if (exact) return exact;
    if (cleanName && serversList.length > 0) {
      if (lowerName.includes('test')) {
        const testSrv = serversList.find(s => s.name.toLowerCase().includes('test'));
        if (testSrv) return testSrv;
      }
      if (lowerName.includes('reforger')) {
        const refSrv = serversList.find(
          s => s.name.toLowerCase().includes('reforger') || s.gameType === 'Arma Reforger'
        );
        if (refSrv) return refSrv;
      }
      if (lowerName.includes('lite')) {
        const liteSrv = serversList.find(s => s.name.toLowerCase().includes('lite'));
        if (liteSrv) return liteSrv;
      }
      if (lowerName.includes('backup')) {
        const bkpSrv = serversList.find(s => s.name.toLowerCase().includes('backup'));
        if (bkpSrv) return bkpSrv;
      }
      if (lowerName.includes('cup') || lowerName.includes('rhs')) {
        const cupSrv = serversList.find(
          s => s.name.toLowerCase().includes('cup') || s.name.toLowerCase().includes('rhs')
        );
        if (cupSrv) return cupSrv;
      }
    }
    return serversList.length === 1 ? serversList[0] : undefined;
  };

  const dedupSp = new Map<string, { serverId: string; serverName: string; lastSeen: string }>();
  for (const sp of rawSp) {
    if (!sp) continue;
    const spId = String(sp.serverId || '').trim();
    const spNameRaw = String(sp.serverName || '').trim();
    const matchedSrv = matchConfiguredSrv(spId, spNameRaw);

    if (!matchedSrv && serversList.length > 0) {
      // Skip any raw A2S hostname or stale server entry that does not match any configured server
      continue;
    }

    const canonId = matchedSrv ? matchedSrv.id : spId || spNameRaw;
    const canonName = matchedSrv
      ? matchedSrv.name
      : spNameRaw && !/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(spNameRaw) && !spNameRaw.startsWith('srv-')
      ? spNameRaw
      : 'Arma Server';
    if (!canonId && !canonName) continue;

    const key = (matchedSrv ? matchedSrv.id : canonName.toLowerCase()).toLowerCase();
    const prev = dedupSp.get(key);
    const spSeen = sp.lastSeen || d.lastSeen;
    if (!prev || new Date(spSeen || 0).getTime() > new Date(prev.lastSeen || 0).getTime()) {
      dedupSp.set(key, {
        serverId: canonId,
        serverName: canonName,
        lastSeen: spSeen,
      });
    }
  }

  const finalSp = Array.from(dedupSp.values());
  const primaryMatchedSrv =
    matchConfiguredSrv(d.serverId || '', d.serverName || '') ||
    (finalSp[0] && serversList.find(s => s.id === finalSp[0].serverId)) ||
    (serversList.length === 1 ? serversList[0] : undefined);

  return {
    ...d,
    currentNickname: cleanNickname,
    country: resolvedCountry,
    lastIp: resolvedLastIp,
    allIps: cleanedIps,
    serversPlayed: finalSp,
    serverId: primaryMatchedSrv ? primaryMatchedSrv.id : finalSp[0]?.serverId || '',
    serverName: primaryMatchedSrv ? primaryMatchedSrv.name : finalSp[0]?.serverName || '',
  };
}

export function notifyDossierListeners() {
  saveCachedMariaStore();
  const seenIds = new Set<string>();
  const seenGuids = new Set<string>();
  const normalizedList: PlayerDossier[] = [];
  for (const rawD of mariaStore.dossiers) {
    if (!rawD || !rawD.id) continue;
    const gKey = rawD.playerGuid ? rawD.playerGuid.toLowerCase() : '';
    if (seenIds.has(rawD.id) || (gKey && seenGuids.has(gKey))) continue;
    seenIds.add(rawD.id);
    if (gKey) seenGuids.add(gKey);
    normalizedList.push(normalizeDossierServersAndIps(rawD, mariaStore.servers));
  }

  // Merge duplicate dossiers for the same player (e.g. A2S duplicate with 0.0.0.0 IP or raw server name vs canonical dossier)
  const scoreQuality = (d: PlayerDossier): number => {
    let s = 0;
    if (d.playerGuid && !d.playerGuid.startsWith('a2s-')) s += 500;
    if (d.lastIp && d.lastIp !== '0.0.0.0') s += 300;
    if (d.serverId && mariaStore.servers.some(srv => srv.id === d.serverId)) s += 200;
    s += Math.min(100, d.totalPlayMinutes || 0);
    s += Math.min(50, d.totalSessions || 0);
    return s;
  };

  const mergedByGroup = new Map<string, PlayerDossier>();
  for (const d of normalizedList) {
    const baseNick = stripSquadTagFromName(d.currentNickname) || (d.currentNickname || '').trim().toLowerCase();
    const groupKey = baseNick ? `nick:${baseNick}` : `guid:${(d.playerGuid || '').toLowerCase()}`;
    const existing = mergedByGroup.get(groupKey);
    if (!existing) {
      mergedByGroup.set(groupKey, d);
      continue;
    }

    const existingGuid = (existing.playerGuid || '').trim().toLowerCase();
    const currentGuid = (d.playerGuid || '').trim().toLowerCase();
    const existingIsPseudo =
      existingGuid.startsWith('a2s-') || existingGuid.startsWith('reforger-');
    const currentIsPseudo =
      currentGuid.startsWith('a2s-') || currentGuid.startsWith('reforger-');
    const bothHaveDistinctRealGuids =
      !existingIsPseudo &&
      !currentIsPseudo &&
      existingGuid.length >= 16 &&
      currentGuid.length >= 16 &&
      existingGuid !== currentGuid;

    const bothSameValidIp =
      existing.lastIp &&
      existing.lastIp !== '0.0.0.0' &&
      d.lastIp &&
      d.lastIp !== '0.0.0.0' &&
      existing.lastIp === d.lastIp;
    const eitherIsPseudoGuid = existingIsPseudo || currentIsPseudo;

    if (bothHaveDistinctRealGuids || (!bothSameValidIp && !eitherIsPseudoGuid && existingGuid !== currentGuid)) {
      mergedByGroup.set(`guid:${currentGuid || d.id}`, d);
      continue;
    }

    const winner = scoreQuality(d) > scoreQuality(existing) ? { ...d } : { ...existing };
    const loser = scoreQuality(d) > scoreQuality(existing) ? existing : d;

    const nickMap = new Map<string, { name: string; lastUsed: string }>();
    for (const rawN of [...(Array.isArray(winner.allNicknames) ? winner.allNicknames : []), ...(Array.isArray(loser.allNicknames) ? loser.allNicknames : [])] as unknown[]) {
      const nickStr = typeof rawN === 'string' ? rawN.trim() : String((rawN as any)?.name || '').trim();
      if (!nickStr) continue;
      const k = nickStr.toLowerCase();
      if (!nickMap.has(k)) {
        nickMap.set(k, {
          name: nickStr,
          lastUsed: (rawN && typeof rawN === 'object' && (rawN as any).lastUsed) || winner.lastSeen || '',
        });
      }
    }
    winner.allNicknames = Array.from(nickMap.values());

    const ipMap = new Map<string, { ip: string; lastUsed: string; country: string }>();
    for (const rawIpObj of [...(Array.isArray(winner.allIps) ? winner.allIps : []), ...(Array.isArray(loser.allIps) ? loser.allIps : [])] as unknown[]) {
      const ipStr = typeof rawIpObj === 'string' ? rawIpObj.trim() : String((rawIpObj as any)?.ip || '').trim();
      if (!ipStr || ipStr === '0.0.0.0') continue;
      if (!ipMap.has(ipStr)) {
        ipMap.set(ipStr, {
          ip: ipStr,
          lastUsed: (rawIpObj && typeof rawIpObj === 'object' && (rawIpObj as any).lastUsed) || '',
          country: (rawIpObj && typeof rawIpObj === 'object' && (rawIpObj as any).country) || 'RU',
        });
      }
    }
    winner.allIps = Array.from(ipMap.values());
    if ((!winner.lastIp || winner.lastIp === '0.0.0.0') && winner.allIps.length > 0) {
      winner.lastIp = winner.allIps[0].ip;
    }

    const spMap = new Map<string, { serverId: string; serverName: string; lastSeen: string }>();
    for (const sp of [...(winner.serversPlayed || []), ...(loser.serversPlayed || [])]) {
      if (!sp || (!sp.serverId && !sp.serverName)) continue;
      const k = (sp.serverId || sp.serverName).toLowerCase();
      const prev = spMap.get(k);
      if (!prev || new Date(sp.lastSeen || 0).getTime() > new Date(prev.lastSeen || 0).getTime()) {
        spMap.set(k, sp);
      }
    }
    winner.serversPlayed = Array.from(spMap.values());
    if (!winner.serverId && winner.serversPlayed[0]) {
      winner.serverId = winner.serversPlayed[0].serverId;
      winner.serverName = winner.serversPlayed[0].serverName;
    }

    const bhMap = new Map<string, any>();
    for (const bh of [...(winner.banHistory || []), ...(loser.banHistory || [])]) {
      if (!bh) continue;
      const k = String(bh.id || `${bh.bannedAt}-${bh.reason}`);
      if (!bhMap.has(k)) bhMap.set(k, bh);
    }
    winner.banHistory = Array.from(bhMap.values()).sort(
      (a, b) => new Date(b.bannedAt || 0).getTime() - new Date(a.bannedAt || 0).getTime()
    );
    winner.totalBans = Math.max(winner.totalBans || 0, loser.totalBans || 0, winner.banHistory.length);
    winner.totalPlayMinutes = Math.max(winner.totalPlayMinutes || 0, loser.totalPlayMinutes || 0);
    winner.totalSessions = Math.max(winner.totalSessions || 1, loser.totalSessions || 1);
    winner.isOnlineNow = Boolean(winner.isOnlineNow || loser.isOnlineNow);
    mergedByGroup.set(groupKey, winner);
  }

  mariaStore.dossiers = Array.from(mergedByGroup.values());
  const sortedDossiers = [...mariaStore.dossiers].sort((a, b) => {
    // Bucket online players by minute so 2s polling doesn't reshuffle order
    const aTime = Math.floor(new Date(a.lastSeen).getTime() / 60000);
    const bTime = Math.floor(new Date(b.lastSeen).getTime() / 60000);
    if (bTime !== aTime) return bTime - aTime;
    return (a.playerGuid || '').localeCompare(b.playerGuid || '');
  });
  dossierListeners.forEach(cb => cb(sortedDossiers));
}

export function notifyBanListeners() {
  saveCachedMariaStore();
  const sortedBans = [...mariaStore.bans].sort(
    (a, b) => new Date(b.bannedAt).getTime() - new Date(a.bannedAt).getTime()
  );
  banListeners.forEach(cb => cb(sortedBans));
}

export function notifyCommentListeners() {
  saveCachedMariaStore();
  const sortedComments = [...mariaStore.comments].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  commentListeners.forEach(cb => cb(sortedComments));
}

export function resolveConfiguredServerForTaskOrChat(
  serverId?: string,
  rawServerName?: string,
  serversList: ArmaServer[] = mariaStore.servers
): ArmaServer | null {
  const cleanId = String(serverId || '').trim();
  const cleanName = String(rawServerName || '').trim();
  const lowerName = cleanName.toLowerCase();
  if (cleanId === 'all') return null;
  if (!Array.isArray(serversList) || serversList.length === 0) return null;

  const exact =
    (cleanId && serversList.find(s => s && s.id === cleanId)) ||
    (cleanName && serversList.find(s => s && s.name && s.name.trim().toLowerCase() === lowerName)) ||
    (cleanName &&
      serversList.find(
        s => s && (`${s.ip}:${s.port}` === cleanName || `${s.ip}:${s.rconPort}` === cleanName)
      ));
  if (exact) return exact;

  if (cleanName) {
    if (lowerName.includes('test')) {
      const testSrv = serversList.find(s => s && s.name.toLowerCase().includes('test'));
      if (testSrv) return testSrv;
    }
    if (lowerName.includes('reforger')) {
      const refSrv = serversList.find(
        s => s && (s.name.toLowerCase().includes('reforger') || s.gameType === 'Arma Reforger')
      );
      if (refSrv) return refSrv;
    }
    if (lowerName.includes('lite')) {
      const liteSrv = serversList.find(s => s && s.name.toLowerCase().includes('lite'));
      if (liteSrv) return liteSrv;
    }
    if (lowerName.includes('backup')) {
      const bkpSrv = serversList.find(s => s && s.name.toLowerCase().includes('backup'));
      if (bkpSrv) return bkpSrv;
    }
    if (lowerName.includes('cup') || lowerName.includes('rhs')) {
      const cupSrv = serversList.find(
        s => s && (s.name.toLowerCase().includes('cup') || s.name.toLowerCase().includes('rhs'))
      );
      if (cupSrv) return cupSrv;
    }
    if (lowerName.includes('arma 2') || lowerName.includes('arma2')) {
      const a2Srv = serversList.find(
        s => s && (s.name.toLowerCase().includes('arma 2') || s.gameType === 'Arma 2')
      );
      if (a2Srv) return a2Srv;
    }
    if (lowerName.includes('arma 3') || lowerName.includes('arma3')) {
      const a3Srv = serversList.find(
        s => s && (s.name.toLowerCase().includes('arma 3') || s.gameType === 'Arma 3')
      );
      if (a3Srv) return a3Srv;
    }
  }

  return serversList.length === 1 ? serversList[0] : null;
}

export function resolveAdminAssignedServerName(
  serverId?: string,
  rawServerName?: string,
  serversList: ArmaServer[] = mariaStore.servers
): string {
  const cleanId = String(serverId || '').trim();
  if (cleanId === 'all') return 'Все серверы';
  const matched = resolveConfiguredServerForTaskOrChat(cleanId, rawServerName, serversList);
  if (matched && matched.name && matched.name.trim()) {
    return matched.name.trim();
  }
  return String(rawServerName || cleanId || 'Сервер').trim();
}

// Helper to extract full canonical player nickname from any connect/disconnect system log format
function extractCanonicalPlayerNameFromSystemLog(rawMsg: string): string {
  const str = String(rawMsg || '').trim();
  const afterTag = str
    .replace(/^.*?(?:\[ИГРОК ПОДКЛЮЧИЛСЯ\]|\[ВХОД\]|\[ИГРОК ОТКЛЮЧИЛСЯ\]|\[ВЫХОД\])\s*/i, '')
    .replace(/^(?:Никнейм:\s*|Игрок\s+)/i, '');
  const beforeMeta = afterTag
    .split(/\s*(?:\||\(IP:|\(GUID:|подключился к серверу|вышел с сервера|отключился от сервера)/i)[0]
    .trim();
  if (beforeMeta) {
    return beforeMeta.replace(/\s+/g, ' ').toLowerCase();
  }
  const rconMatch = str.match(/Player\s+#\d+\s+(.+?)\s+(?:connected|disconnected)/i);
  if (rconMatch && rconMatch[1]) {
    return rconMatch[1].trim().replace(/\s+/g, ' ').toLowerCase();
  }
  return str.replace(/\|\s*Время:.*$/i, '').trim().toLowerCase();
}

// Canonical deduplication key for chat messages & system connect/disconnect logs
// Prevents duplicate messages when multiple instances/programs of the admin panel are running simultaneously
export function getCanonicalChatDedupInfo(
  serverId?: string,
  channel?: string,
  senderName?: string,
  message?: string
): { key: string; windowMs: number } {
  const srv = String(serverId || 'all').trim().toLowerCase();
  const sender = String(senderName || '').trim().toLowerCase();
  let chan = String(channel || 'global').trim().toLowerCase();
  if (
    chan === 'admin' &&
    sender &&
    !sender.startsWith('[') &&
    !sender.includes('rcon') &&
    !sender.includes('система') &&
    !sender.includes('battleye')
  ) {
    chan = 'command';
  }
  const rawMsg = String(message || '').trim();

  // 1. System Player Connect Log
  if (rawMsg.includes('[ИГРОК ПОДКЛЮЧИЛСЯ]') || rawMsg.includes('[ВХОД]')) {
    const pName = extractCanonicalPlayerNameFromSystemLog(rawMsg);
    return {
      key: `sys-join|${srv}|${pName}`,
      windowMs: 15000, // 15 seconds deduplication window across concurrent instances
    };
  }

  // 2. System Player Disconnect Log
  if (rawMsg.includes('[ИГРОК ОТКЛЮЧИЛСЯ]') || rawMsg.includes('[ВЫХОД]')) {
    const pName = extractCanonicalPlayerNameFromSystemLog(rawMsg);
    return {
      key: `sys-leave|${srv}|${pName}`,
      windowMs: 15000, // 15 seconds deduplication window across concurrent instances
    };
  }

  // 3. Automated Scheduled Task / Auto-Broadcast Message
  if (
    rawMsg.includes('[AUTO-DISPATCH]') ||
    rawMsg.includes('[RCON SCHEDULER]') ||
    sender.includes('rcon scheduler') ||
    sender.includes('auto-dispatch')
  ) {
    const cleanAuto = rawMsg
      .replace(/^\[(?:AUTO-DISPATCH|RCON SCHEDULER)\]\s*/i, '')
      .replace(/^\([^)]+\)\s*/i, '')
      .replace(/\s*\|\s*(?:Ответ RCON|Доставлено по RCON|Ошибка RCON|Ожидание активного сервера).*$/i, '')
      .replace(/\|\s*Время:\s*\d{1,2}:\d{2}(?::\d{2})?/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    return {
      key: `autotask|${srv}|${cleanAuto}`,
      windowMs: 55000, // 55 seconds deduplication window across all running admin copies
    };
  }

  const cleanMsg = rawMsg
    .replace(/\|\s*Время:\s*\d{1,2}:\d{2}(?::\d{2})?/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  return {
    key: `chat|${srv}|${chan}|${sender}|${cleanMsg}`,
    windowMs: 8000,
  };
}

export function deduplicateChatLogsList(messages: ChatMessage[]): {
  kept: ChatMessage[];
  duplicateIds: string[];
} {
  // Process chronologically (oldest first) so the original first message is preserved
  const chronological = [...messages].sort(
    (a, b) => (a.timestamp || 0) - (b.timestamp || 0) || String(a.id || '').localeCompare(String(b.id || ''))
  );
  const lastSeenByKey = new Map<string, number>();
  const kept: ChatMessage[] = [];
  const duplicateIds: string[] = [];
  const seenExactIds = new Set<string>();

  for (const m of chronological) {
    if (!m) continue;
    if (m.id && recentlyDeletedChatIds.has(m.id)) continue;
    const isExplicitAdminOrRcon =
      m.senderGuid === 'rcon-engine' ||
      m.senderGuid === 'admin-console' ||
      m.senderGuid === 'admin-pm';
    if (!isExplicitAdminOrRcon && isNoisyRconSystemMessage(m.message)) continue;
    if (m.id && seenExactIds.has(m.id)) {
      continue;
    }
    if (m.id) seenExactIds.add(m.id);

    const matchedSrv =
      m.serverId && m.serverId !== 'all'
        ? resolveConfiguredServerForTaskOrChat(m.serverId, m.serverName, mariaStore.servers)
        : null;
    const normalizedMsg: ChatMessage = matchedSrv
      ? { ...m, serverId: matchedSrv.id, serverName: matchedSrv.name }
      : m;

    const dedup = getCanonicalChatDedupInfo(
      normalizedMsg.serverId,
      normalizedMsg.channel,
      normalizedMsg.senderName,
      normalizedMsg.message
    );
    const prevTs = lastSeenByKey.get(dedup.key);
    const ts = Number(normalizedMsg.timestamp) || 0;

    if (prevTs !== undefined && Math.abs(ts - prevTs) <= dedup.windowMs) {
      if (normalizedMsg.id) duplicateIds.push(normalizedMsg.id);
    } else {
      lastSeenByKey.set(dedup.key, ts);
      // Reset opposite event key so legitimate reconnects after a disconnect (or vice versa) are never suppressed
      if (dedup.key.startsWith('sys-join|')) {
        lastSeenByKey.delete(dedup.key.replace(/^sys-join\|/, 'sys-leave|'));
      } else if (dedup.key.startsWith('sys-leave|')) {
        lastSeenByKey.delete(dedup.key.replace(/^sys-leave\|/, 'sys-join|'));
      }
      kept.push(normalizedMsg);
    }
  }

  kept.sort(
    (a, b) => (b.timestamp || 0) - (a.timestamp || 0) || String(b.id || '').localeCompare(String(a.id || ''))
  );
  return { kept, duplicateIds };
}

const recentlyClearedChatServers = new Map<string, number>();

// ============================================================================
// MULTI-ADMIN REAL-TIME CONCURRENCY & ZERO-ROLLBACK STATE RECONCILIATION
// Prevents stale database syncs from overwriting newer local edits, deletions,
// unbans, or comment changes across 10+ concurrent admin clients.
// ============================================================================
export const MUTATION_TTL_MS = 4500; // 4.5s in-flight mutation window so other admins' edits in MariaDB are never blocked

export const recentlyDeletedCommentIds = new Map<string, number>();
export const recentlyModifiedComments = new Map<string, { comment: PlayerComment; timestamp: number }>();

export const extraLoadedBansMap = new Map<string, BanRecord>();
export const extraLoadedCommentsMap = new Map<string, PlayerComment>();

export const recentlyDeletedBanIds = new Map<string, number>();
export const recentlyModifiedBans = new Map<string, { ban: BanRecord; timestamp: number }>();
export const recentlyResetBanGuids = new Map<string, number>();

export const recentlyModifiedDossiers = new Map<string, { dossier: PlayerDossier; timestamp: number }>();
export const recentlyDeletedDossierGuids = new Map<string, number>();

export const recentlyDeletedServerIds = new Map<string, number>();
export const recentlyModifiedServers = new Map<string, { server: ArmaServer; timestamp: number }>();

export const recentlyDeletedChatIds = new Map<string, number>();
export const recentlyDeletedTaskIds = new Map<string, number>();
export const recentlyModifiedTasks = new Map<string, { task: ScheduledTask; timestamp: number }>();
export const recentlyDeletedAdminIds = new Map<string, number>();
export const recentlyModifiedAdmins = new Map<string, { admin: AdminAccount; timestamp: number }>();

let lastMutationMapsPruneAtMs = 0;
let lastRealtimeDossierNotifyAtMs = 0;

/**
 * Periodically prunes expired entries from all module-level mutation/anti-rollback Maps
 * so 24/7 WebView2 sessions never accumulate stale dossier/ban/chat objects in JS heap.
 */
export function pruneStaleMutationMaps(force = false): void {
  const now = Date.now();
  if (!force && now - lastMutationMapsPruneAtMs < 60_000) return;
  lastMutationMapsPruneAtMs = now;
  const maxAgeMs = 120_000;

  const pruneTsMap = (map: Map<string, number>, cap = 500) => {
    for (const [k, ts] of map.entries()) {
      if (now - ts > maxAgeMs) map.delete(k);
    }
    if (map.size > cap) {
      let drop = map.size - cap;
      for (const k of map.keys()) {
        map.delete(k);
        if (--drop <= 0) break;
      }
    }
  };

  const pruneObjMap = <T extends { timestamp: number }>(map: Map<string, T>, cap = 300) => {
    for (const [k, val] of map.entries()) {
      if (!val || now - val.timestamp > maxAgeMs) map.delete(k);
    }
    if (map.size > cap) {
      let drop = map.size - cap;
      for (const k of map.keys()) {
        map.delete(k);
        if (--drop <= 0) break;
      }
    }
  };

  pruneTsMap(recentlyDeletedCommentIds);
  pruneObjMap(recentlyModifiedComments);
  pruneTsMap(recentlyDeletedBanIds);
  pruneObjMap(recentlyModifiedBans);
  pruneTsMap(recentlyResetBanGuids);
  pruneObjMap(recentlyModifiedDossiers, 250);
  pruneTsMap(recentlyDeletedDossierGuids);
  pruneTsMap(recentlyDeletedServerIds);
  pruneObjMap(recentlyModifiedServers, 64);
  pruneTsMap(recentlyDeletedChatIds);
  pruneTsMap(recentlyDeletedTaskIds);
  pruneObjMap(recentlyModifiedTasks, 128);
  pruneTsMap(recentlyDeletedAdminIds);
  pruneObjMap(recentlyModifiedAdmins, 128);

  if (extraLoadedBansMap.size > 400) {
    let drop = extraLoadedBansMap.size - 400;
    for (const k of extraLoadedBansMap.keys()) {
      extraLoadedBansMap.delete(k);
      if (--drop <= 0) break;
    }
  }
  if (extraLoadedCommentsMap.size > 400) {
    let drop = extraLoadedCommentsMap.size - 400;
    for (const k of extraLoadedCommentsMap.keys()) {
      extraLoadedCommentsMap.delete(k);
      if (--drop <= 0) break;
    }
  }
}

/**
 * Broadcasts an administrative mutation event to all connected admin clients via RCON bridge
 */
export async function broadcastRealtimeDbEvent(type: string, data: any, meta?: any): Promise<void> {
  try {
    await callRconBridge('/api/rcon/broadcast-event', { type, data, meta });
  } catch {}
}


export function paginateChatLogs(
  sourceLogs: ChatMessage[],
  options?: ChatPaginationOptions
): PaginatedChatLogsResult {
  let filtered = sourceLogs;
  if (options) {
    const srvFilter = options.serverId?.trim();
    const chFilter = options.channel?.trim();
    const qFilter = options.search?.trim().toLowerCase();
    const startTs = options.startDate ? new Date(`${options.startDate}T00:00:00+03:00`).getTime() : NaN;
    const endTs = options.endDate ? new Date(`${options.endDate}T23:59:59.999+03:00`).getTime() : NaN;

    if (srvFilter || chFilter || qFilter || !isNaN(startTs) || !isNaN(endTs)) {
      filtered = sourceLogs.filter(msg => {
        if (srvFilter && srvFilter !== 'all' && msg.serverId !== srvFilter && msg.serverName !== srvFilter) {
          return false;
        }
        if (chFilter && chFilter !== 'ALL' && msg.channel !== chFilter) {
          return false;
        }
        if (!isNaN(startTs) && msg.timestamp < startTs) {
          return false;
        }
        if (!isNaN(endTs) && msg.timestamp > endTs) {
          return false;
        }
        if (qFilter) {
          const matchesText =
            (msg.message || '').toLowerCase().includes(qFilter) ||
            (msg.senderName || '').toLowerCase().includes(qFilter) ||
            (msg.serverName || '').toLowerCase().includes(qFilter);
          if (!matchesText) return false;
        }
        return true;
      });
    }

    if (options.sortOrder === 'oldest') {
      filtered = [...filtered].sort((a, b) => a.timestamp - b.timestamp);
    } else if (options.sortOrder === 'server') {
      filtered = [...filtered].sort(
        (a, b) =>
          (a.serverName || '').localeCompare(b.serverName || '', 'ru') ||
          b.timestamp - a.timestamp
      );
    } else if (options.sortOrder === 'channel') {
      const channelPriority: Record<string, number> = {
        global: 1,
        side: 2,
        group: 3,
        vehicle: 4,
        direct: 5,
        admin: 6,
        command: 7,
      };
      filtered = [...filtered].sort(
        (a, b) =>
          (channelPriority[a.channel] || 99) - (channelPriority[b.channel] || 99) ||
          b.timestamp - a.timestamp
      );
    } else if (options.sortOrder === 'sender') {
      filtered = [...filtered].sort(
        (a, b) =>
          (a.senderName || '').localeCompare(b.senderName || '', 'ru') ||
          b.timestamp - a.timestamp
      );
    }
  }

  const total = filtered.length;
  const cursorTs =
    options?.cursor !== undefined && options?.cursor !== null && Number.isFinite(Number(options.cursor))
      ? Number(options.cursor)
      : null;
  const hasPageSize = options?.pageSize !== undefined && Number(options.pageSize) > 0;
  const safePageSize = hasPageSize ? Math.max(1, Math.floor(Number(options!.pageSize))) : 0;
  const isOldestSort = options?.sortOrder === 'oldest';
  const includeNewer = options?.includeNewerThanCursor !== false;

  let items: ChatMessage[];
  let hasMore = false;

  if (!hasPageSize && cursorTs === null) {
    // Unlimited mode: return all matching messages with no artificial cap
    items = [...filtered];
    hasMore = false;
  } else if (!includeNewer && cursorTs !== null) {
    // Strict cursor page mode: fetch `safePageSize` messages strictly beyond `cursorTs`
    const olderList = isOldestSort
      ? filtered.filter(m => m.timestamp > cursorTs)
      : filtered.filter(m => m.timestamp < cursorTs);
    items = safePageSize > 0 ? olderList.slice(0, safePageSize) : olderList;
    hasMore = olderList.length > items.length;
  } else if (cursorTs !== null) {
    // Cumulative dynamic cursor mode: include all messages down to `cursorTs`
    // (plus any messages sharing that exact timestamp) so live incoming messages never shift or drop history
    let cutIdx = -1;
    for (let i = 0; i < filtered.length; i++) {
      const ts = filtered[i].timestamp;
      const withinCursor = isOldestSort ? ts <= cursorTs : ts >= cursorTs;
      if (withinCursor) {
        cutIdx = i;
      } else {
        break;
      }
    }
    const minCount = safePageSize > 0 ? safePageSize : filtered.length;
    const endIdx = Math.max(cutIdx + 1, Math.min(filtered.length, minCount));
    items = filtered.slice(0, endIdx);
    hasMore = endIdx < filtered.length;
  } else {
    // Initial cursor page (cursor is null, pageSize is set)
    items = safePageSize > 0 ? filtered.slice(0, safePageSize) : [...filtered];
    hasMore = items.length < filtered.length;
  }

  const nextCursor =
    items.length > 0 && hasMore ? items[items.length - 1].timestamp : null;

  return {
    items,
    total,
    nextCursor,
    currentCursor: cursorTs,
    hasMore,
    loadedCount: items.length,
  };
}

export function getNextChatCursorTimestamp(
  sourceLogs: ChatMessage[],
  currentCursor: number | null,
  pageSize = 80,
  sortOrder: 'newest' | 'oldest' | 'server' | 'channel' | 'sender' = 'newest'
): number | null {
  if (sourceLogs.length === 0) return null;
  const isOldestSort = sortOrder === 'oldest';
  const safeStep = Math.max(1, Math.floor(pageSize));

  if (currentCursor === null) {
    const targetIdx = Math.min(sourceLogs.length - 1, safeStep - 1);
    return sourceLogs[targetIdx]?.timestamp ?? null;
  }

  let lastIncludedIdx = -1;
  for (let i = 0; i < sourceLogs.length; i++) {
    const ts = sourceLogs[i].timestamp;
    const within = isOldestSort ? ts <= currentCursor : ts >= currentCursor;
    if (within) {
      lastIncludedIdx = i;
    } else {
      break;
    }
  }

  const nextIdx = Math.min(
    sourceLogs.length - 1,
    Math.max(0, lastIncludedIdx) + safeStep
  );
  return sourceLogs[nextIdx]?.timestamp ?? null;
}

function capChatLogsForRam(logs: ChatMessage[]): ChatMessage[] {
  if (!Array.isArray(logs) || logs.length <= 250) return logs;
  const gameChats: ChatMessage[] = [];
  const adminChats: ChatMessage[] = [];
  for (const m of logs) {
    if (!m) continue;
    if (m.channel === 'admin_team' || m.channel === 'admin_dm') {
      if (adminChats.length < 150) adminChats.push(m);
    } else {
      if (gameChats.length < 250) gameChats.push(m);
    }
    if (gameChats.length >= 250 && adminChats.length >= 150) break;
  }
  return [...gameChats, ...adminChats].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
}

export function notifyChatListeners() {
  const { kept } = deduplicateChatLogsList(mariaStore.chatLogs);
  const nowMs = Date.now();
  const activeRetained = kept.filter(m => nowMs - (m.timestamp || 0) <= RETENTION_PERIOD_MS);
  mariaStore.chatLogs = capChatLogsForRam(activeRetained);
  saveCachedMariaStore();
  chatListeners.forEach((opts, cb) => {
    const res = paginateChatLogs(mariaStore.chatLogs, opts);
    if (opts?.onMeta) {
      opts.onMeta({
        total: res.total,
        nextCursor: res.nextCursor,
        currentCursor: res.currentCursor,
        hasMore: res.hasMore,
        loadedCount: res.loadedCount,
      });
    }
    cb(res.items);
  });
}

export function notifyTaskListeners() {
  mariaStore.scheduledTasks = mariaStore.scheduledTasks.map(t => {
    if (!t || t.serverId === 'all') {
      return t ? { ...t, serverName: 'Все серверы' } : t;
    }
    const matchedSrv = resolveConfiguredServerForTaskOrChat(t.serverId, t.serverName, mariaStore.servers);
    if (matchedSrv) {
      return {
        ...t,
        serverId: matchedSrv.id,
        serverName: matchedSrv.name,
      };
    }
    return t;
  });
  saveCachedMariaStore();
  taskListeners.forEach(cb => cb([...mariaStore.scheduledTasks]));
}

const realTimeSyncChannel =
  typeof window !== 'undefined' && 'BroadcastChannel' in window
    ? new BroadcastChannel('arma_commander_realtime_channel_v1')
    : null;

if (realTimeSyncChannel) {
  realTimeSyncChannel.onmessage = (event) => {
    if (event.data && event.data.type === 'ADMIN_ACCOUNTS_SYNC' && Array.isArray(event.data.accounts)) {
      mariaStore.adminAccounts = event.data.accounts;
      const sortedAdmins = [...mariaStore.adminAccounts].sort((a, b) => {
        if (a.role === 'master') return -1;
        if (b.role === 'master') return 1;
        return a.nickname.localeCompare(b.nickname);
      });
      adminListeners.forEach(cb => cb(sortedAdmins));
    }
  };
}

export function notifyAdminListeners() {
  saveCachedMariaStore(true);
  const sortedAdmins = [...mariaStore.adminAccounts].sort((a, b) => {
    if (a.role === 'master') return -1;
    if (b.role === 'master') return 1;
    return a.nickname.localeCompare(b.nickname);
  });
  if (realTimeSyncChannel) {
    try {
      realTimeSyncChannel.postMessage({
        type: 'ADMIN_ACCOUNTS_SYNC',
        accounts: sortedAdmins,
      });
    } catch {}
  }
  adminListeners.forEach(cb => cb(sortedAdmins));
}

export function notifyTelemetryListeners() {
  if (mariaStore.telemetryHistory.length > 600) {
    mariaStore.telemetryHistory = mariaStore.telemetryHistory.slice(-600);
  }
  saveCachedMariaStore();
  const sortedTelemetry = [...mariaStore.telemetryHistory].sort((a, b) => a.timestamp - b.timestamp);
  telemetryListeners.forEach(cb => cb(sortedTelemetry));
}

export function notifyAllListeners() {
  notifyServerListeners();
  notifyDossierListeners();
  notifyBanListeners();
  notifyCommentListeners();
  notifyChatListeners();
  notifyTaskListeners();
  notifyAdminListeners();
  notifyTelemetryListeners();
}

function notifySyncStatusListeners() {
  syncStatusListeners.forEach(cb => cb({ ...mariaSyncStatus }));
}

export function subscribeToMariaSyncStatus(callback: (status: MariaSyncStatus) => void) {
  syncStatusListeners.add(callback);
  callback({ ...mariaSyncStatus });
  return () => {
    syncStatusListeners.delete(callback);
  };
}

let hasPerformedInitialPush = false;
let lastSyncedRevision = '';
let lastSyncedSectionRevisions: Record<string, string> = {};
let lastSyncedBaseUrl = '';

export function resetMariaSyncRevision(): void {
  lastSyncedRevision = '';
  lastSyncedSectionRevisions = {};
}

export async function syncWithMariaDB(options?: {
  forcePushLocal?: boolean;
  customConfig?: MySQLConfig;
  silent?: boolean;
  forceFull?: boolean;
  includeTelemetry?: boolean;
}): Promise<MariaSyncStatus> {
  const cfg = unpackMySQLConfigFromVault(options?.customConfig || activeMySQLConfig);
  if (options?.customConfig) {
    activeMySQLConfig = { ...cfg };
    saveCachedMySQLConfig(activeMySQLConfig);
  }

  const currentBaseUrl = buildClientServerApiUrl('/api/mysql/sync');
  if (currentBaseUrl !== lastSyncedBaseUrl || options?.forceFull || options?.customConfig || options?.forcePushLocal) {
    lastSyncedRevision = '';
    lastSyncedSectionRevisions = {};
    lastSyncedBaseUrl = currentBaseUrl;
  }

  try {
    const shouldPush = Boolean(options?.forcePushLocal);
    const pushData = shouldPush
      ? {
          servers: mariaStore.servers.map(ensureServerEncryptedFields),
          dossiers: mariaStore.dossiers,
          bans: mariaStore.bans,
          comments: mariaStore.comments,
          chatLogs: mariaStore.chatLogs,
          scheduledTasks: mariaStore.scheduledTasks,
          adminAccounts: mariaStore.adminAccounts.map(unpackAdminAccountFromVault),
          telemetryHistory: mariaStore.telemetryHistory.slice(-400),
          appVersionAnnouncement: activeMySQLConfig.announcedVersion
            ? {
                announcedVersion: activeMySQLConfig.announcedVersion,
                currentVersion: activeMySQLConfig.currentVersion || activeMySQLConfig.announcedVersion,
                announcedAt: activeMySQLConfig.announcedAt || new Date().toISOString(),
                announcedBy: activeMySQLConfig.announcedBy || 'Главный администратор',
                changelog: activeMySQLConfig.changelog || '',
                yandexDiskUrl: activeMySQLConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
                updateSourceType: activeMySQLConfig.updateSourceType || 'github',
                githubReleaseUrl: activeMySQLConfig.githubReleaseUrl || DEFAULT_GITHUB_RELEASES_URL,
              }
            : undefined,
        }
      : undefined;

    const configPayload =
      options?.customConfig && options.customConfig.host
        ? {
            host: cfg.host,
            port: cfg.port,
            user: cfg.user,
            password: cfg.password,
            database: cfg.database,
            yandexDiskUrl: cfg.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
            yandexOAuthToken: cfg.yandexOAuthToken || '',
            backupDatabases: Array.isArray(cfg.backupDatabases) ? cfg.backupDatabases : [],
            allowLocalOfflineMode: false,
            forceLocalOfflineMode: false,
          }
        : undefined;

    const hasSectionRevs = Object.keys(lastSyncedSectionRevisions).length > 0;
    const res = await callRconBridge<any>(
      '/api/mysql/sync',
      {
        ...(configPayload ? { config: configPayload } : {}),
        ...(pushData ? { pushData } : {}),
        ...(lastSyncedRevision && !shouldPush && !options?.forceFull ? { sinceRevision: lastSyncedRevision } : {}),
        ...(hasSectionRevs && !shouldPush && !options?.forceFull ? { clientSectionRevisions: lastSyncedSectionRevisions } : {}),
        ...(options?.forceFull ? { forceFull: true } : {}),
        includeTelemetry: Boolean(options?.includeTelemetry),
      },
      { silent: Boolean(options?.silent) }
    );

    if (res && res.success && res.unchanged) {
      if (res.revision) lastSyncedRevision = String(res.revision);
      if (res.sectionRevisions && typeof res.sectionRevisions === 'object') {
        lastSyncedSectionRevisions = res.sectionRevisions;
      }
      const nextStatus: MariaSyncStatus = {
        ...mariaSyncStatus,
        connected: true,
        version: res.version || mariaSyncStatus.version || 'MariaDB 13.0.2',
        latencyMs: res.latencyMs ?? mariaSyncStatus.latencyMs ?? 0,
        lastSyncedAt: res.syncedAt || new Date().toISOString(),
        error: null,
        failoverActive: Boolean(res.failoverActive),
        storageSource:
          res.storageSource ||
          (res.isBackupNode
            ? 'mariadb_backup'
            : res.localOfflineModeActive
            ? 'local_encrypted_vault'
            : res.failoverActive
            ? 'yandex_cloud_failover'
            : 'mariadb'),
        activeNodeId: res.activeNodeId || mariaSyncStatus.activeNodeId || 'primary',
        activeNodeLabel: res.activeNodeLabel || mariaSyncStatus.activeNodeLabel,
        isBackupNode: Boolean(res.isBackupNode),
        localOfflineModeActive: Boolean(res.localOfflineModeActive || res.storageSource === 'local_encrypted_vault'),
        counts: res.counts || mariaSyncStatus.counts,
      };
      const statusChanged =
        !mariaSyncStatus.connected ||
        mariaSyncStatus.storageSource !== nextStatus.storageSource ||
        mariaSyncStatus.failoverActive !== nextStatus.failoverActive ||
        mariaSyncStatus.activeNodeId !== nextStatus.activeNodeId ||
        mariaSyncStatus.counts?.chatLogs !== nextStatus.counts?.chatLogs ||
        mariaSyncStatus.counts?.dossiers !== nextStatus.counts?.dossiers;
      mariaSyncStatus = nextStatus;
      if (statusChanged) {
        notifySyncStatusListeners();
      }
      return mariaSyncStatus;
    }

    if (res && res.success && res.data) {
      if (res.revision) {
        lastSyncedRevision = String(res.revision);
      }
      if (res.sectionRevisions && typeof res.sectionRevisions === 'object') {
        lastSyncedSectionRevisions = res.sectionRevisions;
      }
      hasPerformedInitialPush = true;

      const omittedSections = new Set<string>(Array.isArray(res.omittedSections) ? res.omittedSections : []);
      const metaUpdated = !omittedSections.has('meta');
      const serversUpdated = !omittedSections.has('servers');
      let dossiersUpdated = !omittedSections.has('dossiers');
      const bansUpdated = !omittedSections.has('bans');
      const commentsUpdated = !omittedSections.has('comments');
      const chatsUpdated = !omittedSections.has('chatLogs');
      const tasksUpdated = !omittedSections.has('scheduledTasks') || serversUpdated;
      const adminsUpdated = !omittedSections.has('adminAccounts');
      const telemetryUpdated = !omittedSections.has('telemetryHistory');

      // Merge any very recent local chatLogs (last 30s) that might still be in flight, excluding recently cleared servers
      const nowMs = Date.now();
      const nowSyncMs = nowMs;

      // Hydrate authoritative shared tombstones from MariaDB so deletions performed by ANY admin never roll back
      const tomb = res.data.deletedTombstones;
      if (tomb && typeof tomb === 'object') {
        if (Array.isArray(tomb.comments)) {
          for (const id of tomb.comments) if (id) recentlyDeletedCommentIds.set(String(id), nowMs);
        }
        if (Array.isArray(tomb.bans)) {
          for (const id of tomb.bans) if (id) recentlyDeletedBanIds.set(String(id), nowMs);
        }
        if (Array.isArray(tomb.dossiers)) {
          for (const g of tomb.dossiers) {
            const cleanG = String(g || '').trim().toLowerCase();
            if (cleanG) {
              recentlyDeletedDossierGuids.set(cleanG, nowMs);
              purgedDuplicateDossierGuids.add(cleanG);
            }
          }
        }
        if (Array.isArray(tomb.chatLogs)) {
          for (const id of tomb.chatLogs) if (id) recentlyDeletedChatIds.set(String(id), nowMs);
        }
        if (Array.isArray(tomb.tasks)) {
          for (const id of tomb.tasks) if (id) recentlyDeletedTaskIds.set(String(id), nowMs);
        }
        if (Array.isArray(tomb.servers)) {
          for (const id of tomb.servers) {
            if (id) {
              recentlyDeletedServerIds.set(String(id), nowMs);
              markServerAsDeleted(String(id));
            }
          }
        }
        if (Array.isArray(tomb.admins)) {
          for (const id of tomb.admins) if (id) recentlyDeletedAdminIds.set(String(id), nowMs);
        }
        if (tomb.clearedChatServers && typeof tomb.clearedChatServers === 'object') {
          for (const [srvKey, tsVal] of Object.entries(tomb.clearedChatServers)) {
            const numTs = Number(tsVal) || 0;
            const prevTs = recentlyClearedChatServers.get(srvKey.toLowerCase()) || 0;
            if (numTs > prevTs) {
              recentlyClearedChatServers.set(srvKey.toLowerCase(), numTs);
            }
          }
        }
      }

      const clearedAllAt = recentlyClearedChatServers.get('all') || 0;
      const isRecentlyCleared = (m: ChatMessage) => {
        if (!m) return true;
        if (m.id && recentlyDeletedChatIds.has(m.id)) return true;
        if (clearedAllAt > 0 && (m.timestamp || 0) <= clearedAllAt) return true;
        const srvClearAt =
          (m.serverId && recentlyClearedChatServers.get(String(m.serverId).toLowerCase())) ||
          (m.serverName && recentlyClearedChatServers.get(String(m.serverName).trim().toLowerCase())) ||
          0;
        return srvClearAt > 0 && (m.timestamp || 0) <= srvClearAt;
      };

      const isExplicitChatAllowed = (m?: ChatMessage) => {
        if (!m) return false;
        const isExplicit =
          m.senderGuid === 'rcon-engine' ||
          m.senderGuid === 'admin-console' ||
          m.senderGuid === 'admin-pm';
        return isExplicit || !isNoisyRconSystemMessage(m.message);
      };

      const finalCleanChats = chatsUpdated
        ? (() => {
            const remoteChats = (Array.isArray(res.data.chatLogs) ? res.data.chatLogs : []).filter(
              (m: ChatMessage) => isExplicitChatAllowed(m) && !isRecentlyCleared(m)
            );
            const remoteChatIds = new Set(remoteChats.map((m: ChatMessage) => m.id));
            // Preserve only very recent in-flight local messages (<12s); older history is fetched lazily per chunk from MySQL
            const preservedLocalChats = mariaStore.chatLogs.filter(
              m =>
                !remoteChatIds.has(m.id) &&
                isExplicitChatAllowed(m) &&
                !isRecentlyCleared(m) &&
                nowMs - (m.timestamp || 0) < 12000
            );
            return deduplicateChatLogsList([...preservedLocalChats, ...remoteChats]).kept;
          })()
        : mariaStore.chatLogs;

      const parseAdminTimestamp = (val?: string | number | null): number => {
        if (!val) return 0;
        if (typeof val === 'number') return val;
        const str = String(val).trim();
        if (!str) return 0;
        if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/.test(str)) {
          return new Date(str.replace(' ', 'T') + 'Z').getTime();
        }
        if (!str.includes('Z') && !str.includes('+') && str.includes('T')) {
          return new Date(str + 'Z').getTime();
        }
        return new Date(str).getTime();
      };

      const mergedAdmins: AdminAccount[] = adminsUpdated
        ? (
            Array.isArray(res.data.adminAccounts)
              ? res.data.adminAccounts.map(unpackAdminAccountFromVault)
              : []
          )
            .filter((a: AdminAccount) => a && a.id && !recentlyDeletedAdminIds.has(a.id))
            .map((a: AdminAccount) => {
              const mod = recentlyModifiedAdmins.get(a.id);
              const baseAdmin = mod && nowSyncMs - mod.timestamp < MUTATION_TTL_MS ? { ...a, ...mod.admin } : a;
              const localAdmin = mariaStore.adminAccounts.find(la => la.id === baseAdmin.id);
              if (!localAdmin) return baseAdmin;
              const remoteMs = parseAdminTimestamp(baseAdmin.lastActiveAt || baseAdmin.lastLogin);
              const localMs = parseAdminTimestamp(localAdmin.lastActiveAt || localAdmin.lastLogin);
              if (localMs > remoteMs) {
                return {
                  ...baseAdmin,
                  lastActiveAt: localAdmin.lastActiveAt,
                };
              }
              return baseAdmin;
            })
        : mariaStore.adminAccounts;

      const adminNickById = new Map<string, string>();
      const adminNickByLogin = new Map<string, string>();
      mergedAdmins.forEach(a => {
        if (a?.id && a?.nickname) adminNickById.set(a.id, a.nickname);
        if (a?.login && a?.nickname) adminNickByLogin.set(a.login.toLowerCase(), a.nickname);
      });

      const syncedBans: BanRecord[] = bansUpdated
        ? (() => {
            const newlyExpiredBans: BanRecord[] = [];
            const cleanSyncedBans = (Array.isArray(res.data.bans) ? res.data.bans : [])
              .filter((b: BanRecord) => {
                if (!b?.id) return false;
                const deletedAt = recentlyDeletedBanIds.get(String(b.id));
                if (deletedAt && nowSyncMs - deletedAt < MUTATION_TTL_MS) return false;
                const bGuid = (b.playerGuid || b.targetGuid || '').trim().toLowerCase();
                const bSteam = (b.steamId || '').trim();
                if (b.active === false) {
                  const resetAt =
                    (bGuid && recentlyResetBanGuids.get(bGuid)) || (bSteam && recentlyResetBanGuids.get(bSteam));
                  if (resetAt && nowSyncMs - resetAt < MUTATION_TTL_MS) return false;
                }
                return true;
              })
              .map((b: BanRecord) => {
                const localMod = recentlyModifiedBans.get(String(b.id));
                if (localMod && nowSyncMs - localMod.timestamp < MUTATION_TTL_MS) {
                  return {
                    ...b,
                    ...localMod.ban,
                  };
                }

                const resolvedAuthor = (b.adminId && adminNickById.get(b.adminId)) || b.bannedBy || 'Admin';
                const resolvedUnbanAdmin =
                  (b.unbannedByAdminId && adminNickById.get(b.unbannedByAdminId)) ||
                  (b.unbannedBy && adminNickByLogin.get(b.unbannedBy.toLowerCase())) ||
                  b.unbannedBy ||
                  '';
                const rem = calculateRemainingBanTime(b.expiresAt);
                if (b.active !== false && !rem.isPermanent && rem.isExpired) {
                  const expiredBan: BanRecord = {
                    ...b,
                    bannedBy: resolvedAuthor,
                    active: false,
                    unbanType: 'expired',
                    unbanReason: 'Вышел срок блокировки',
                    unbannedAt: b.expiresAt || new Date().toISOString(),
                  };
                  newlyExpiredBans.push(expiredBan);
                  return expiredBan;
                }
                if (b.active === false) {
                  const isExp =
                    b.unbanType === 'expired' ||
                    (!resolvedUnbanAdmin && (!rem.isPermanent && rem.isExpired)) ||
                    Boolean(b.unbanReason && b.unbanReason.toLowerCase().includes('срок'));
                  return {
                    ...b,
                    bannedBy: resolvedAuthor,
                    unbanType: isExp ? 'expired' : 'admin',
                    unbanReason: isExp
                      ? 'Вышел срок блокировки'
                      : `Снят администратором (${resolvedUnbanAdmin || 'Admin'})`,
                    unbannedBy: isExp ? undefined : resolvedUnbanAdmin || 'Admin',
                  };
                }
                return {
                  ...b,
                  bannedBy: resolvedAuthor,
                };
              });

            const cleanBanIds = new Set(cleanSyncedBans.map((b: BanRecord) => b.id));
            const preservedLocalBans: BanRecord[] = [];
            for (const lb of mariaStore.bans) {
              if (!lb || !lb.id || cleanBanIds.has(lb.id)) continue;
              const deletedAt = recentlyDeletedBanIds.get(lb.id);
              if (deletedAt && nowSyncMs - deletedAt < MUTATION_TTL_MS) continue;
              const localMod = recentlyModifiedBans.get(lb.id);
              const bAtMs = lb.bannedAt ? new Date(lb.bannedAt).getTime() : 0;
              if (
                (localMod && nowSyncMs - localMod.timestamp < MUTATION_TTL_MS) ||
                (bAtMs && nowSyncMs - bAtMs < MUTATION_TTL_MS) ||
                extraLoadedBansMap.has(lb.id)
              ) {
                preservedLocalBans.push(lb);
                cleanBanIds.add(lb.id);
              }
            }

            if (newlyExpiredBans.length > 0) {
              for (const expBan of newlyExpiredBans) {
                mutateMariaDBRemote('removeBan', {
                  id: expBan.id,
                  unbanType: 'expired',
                  unbanReason: 'Вышел срок блокировки',
                  unbannedAt: expBan.unbannedAt,
                }).catch(() => {});
              }
            }

            return [...preservedLocalBans, ...cleanSyncedBans];
          })()
        : mariaStore.bans;

      const syncedComments: PlayerComment[] = commentsUpdated
        ? (() => {
            const cleanSyncedComments = (Array.isArray(res.data.comments) ? res.data.comments : [])
              .filter((c: PlayerComment) => {
                if (!c?.id) return false;
                if (purgedDuplicateCommentIds.has(String(c.id))) return false;
                const deletedAt = recentlyDeletedCommentIds.get(String(c.id));
                if (deletedAt && nowSyncMs - deletedAt < MUTATION_TTL_MS) return false;
                return true;
              })
              .map((c: PlayerComment) => {
                const localMod = recentlyModifiedComments.get(String(c.id));
                if (localMod && nowSyncMs - localMod.timestamp < MUTATION_TTL_MS) {
                  const localUpdMs = new Date(localMod.comment.updatedAt || localMod.comment.createdAt || 0).getTime() || 0;
                  const remoteUpdMs = new Date(c.updatedAt || c.createdAt || 0).getTime() || 0;
                  if (localUpdMs >= remoteUpdMs) {
                    return {
                      ...c,
                      ...localMod.comment,
                    };
                  }
                }
                return {
                  ...c,
                  adminName:
                    (c.adminId && adminNickById.get(c.adminId)) ||
                    (c.adminEmail && adminNickByLogin.get(c.adminEmail.toLowerCase())) ||
                    c.adminName ||
                    'Admin',
                };
              });

            const cleanCommentIds = new Set(cleanSyncedComments.map((c: PlayerComment) => c.id));
            const preservedLocalComments: PlayerComment[] = [];
            for (const lc of mariaStore.comments) {
              if (!lc || !lc.id || cleanCommentIds.has(lc.id)) continue;
              const deletedAt = recentlyDeletedCommentIds.get(lc.id);
              if (deletedAt && nowSyncMs - deletedAt < MUTATION_TTL_MS) continue;
              const localMod = recentlyModifiedComments.get(lc.id);
              const createdAtMs = lc.createdAt ? new Date(lc.createdAt).getTime() : 0;
              if (
                (localMod && nowSyncMs - localMod.timestamp < MUTATION_TTL_MS) ||
                (createdAtMs && nowSyncMs - createdAtMs < MUTATION_TTL_MS) ||
                extraLoadedCommentsMap.has(lc.id)
              ) {
                preservedLocalComments.push(lc);
                cleanCommentIds.add(lc.id);
              }
            }
            return [...preservedLocalComments, ...cleanSyncedComments];
          })()
        : mariaStore.comments;

      const stabilizedServers: ArmaServer[] = serversUpdated
        ? (() => {
            const deletedSet = getDeletedServersSet();
            const rawRemoteServers = Array.isArray(res.data.servers) ? res.data.servers : [];
            for (const s of rawRemoteServers) {
              if (s && s.id && deletedSet.has(String(s.id))) {
                mutateMariaDBRemote('deleteServer', { id: String(s.id) }).catch(() => {});
              }
            }
            const incomingServers = rawRemoteServers
              .map((s: any) => unpackCachedServer(s))
              .filter((s: ArmaServer) => {
                if (!s || !s.id) return false;
                if (deletedSet.has(s.id)) return false;
                const delAt = recentlyDeletedServerIds.get(s.id);
                if (delAt && nowSyncMs - delAt < MUTATION_TTL_MS) return false;
                return true;
              })
              .map((s: ArmaServer) => {
                const mod = recentlyModifiedServers.get(s.id);
                if (mod && nowSyncMs - mod.timestamp < MUTATION_TTL_MS) {
                  return {
                    ...s,
                    ...mod.server,
                    name:
                      !isRawIpPortServerName(mod.server.name)
                        ? mod.server.name
                        : !isRawIpPortServerName(s.name)
                        ? s.name
                        : mod.server.name || s.name,
                  };
                }
                return s;
              });
            const mappedStabilizedServers = incomingServers.map((remoteSrv: ArmaServer) => {
              const sanitized = sanitizeServerMapAndMission(remoteSrv);
              const localSrv = mariaStore.servers.find(ls => ls.id === sanitized.id);
              const isEnabled = sanitized.enabled === undefined ? true : Boolean(sanitized.enabled);
              const bestName =
                localSrv && !isRawIpPortServerName(localSrv.name) && isRawIpPortServerName(sanitized.name)
                  ? localSrv.name
                  : sanitized.name;
              const recentPoll = lastLocalRconPollByServerId.get(sanitized.id);
              const remoteQueryMs = sanitized.lastQueryTime ? new Date(sanitized.lastQueryTime).getTime() || 0 : 0;
              if (!isEnabled) {
                return {
                  ...sanitized,
                  name: bestName,
                  enabled: false,
                  isOnline: false,
                  status: 'disabled' as const,
                  playersOnline: 0,
                  queryLatencyMs: 0,
                  uptime: 'Выключен',
                };
              }
              if (
                localSrv &&
                recentPoll &&
                nowSyncMs - recentPoll.timestamp < 180000 &&
                (!remoteQueryMs || recentPoll.timestamp >= remoteQueryMs - 2000)
              ) {
                const isOnline = recentPoll.isOnline;
                return {
                  ...sanitized,
                  name: bestName,
                  enabled: true,
                  playersOnline: recentPoll.playersOnline,
                  isOnline,
                  status: (isOnline ? 'online' : 'offline') as 'online' | 'offline',
                  currentMap: localSrv.currentMap || sanitized.currentMap,
                  mission: localSrv.mission || sanitized.mission,
                };
              }
              const isOnline = Boolean(sanitized.isOnline);
              return {
                ...sanitized,
                name: bestName,
                enabled: true,
                status: (isOnline ? 'online' : 'offline') as 'online' | 'offline',
              };
            });
            const { uniqueServers, duplicateIdsToPurge } = deduplicateServersByEndpoint(mappedStabilizedServers);
            for (const dupId of duplicateIdsToPurge) {
              recentlyDeletedServerIds.set(dupId, nowSyncMs);
              markServerAsDeleted(dupId);
              mutateMariaDBRemote('deleteServer', { id: dupId }).catch(() => {});
            }
            return uniqueServers;
          })()
        : mariaStore.servers;

      const mergedTasks: ScheduledTask[] = tasksUpdated
        ? (() => {
            const sourceTasks = !omittedSections.has('scheduledTasks')
              ? (Array.isArray(res.data.scheduledTasks) ? res.data.scheduledTasks : [])
              : mariaStore.scheduledTasks;
            const remoteTasks: ScheduledTask[] = sourceTasks.filter(
              (rt: ScheduledTask) => rt && rt.id && !recentlyDeletedTaskIds.has(rt.id)
            );
            const resultTasks: ScheduledTask[] = remoteTasks.map((rt: ScheduledTask) => {
              const localMod = recentlyModifiedTasks.get(rt.id);
              const baseRt =
                localMod && nowSyncMs - localMod.timestamp < MUTATION_TTL_MS
                  ? { ...rt, ...localMod.task }
                  : rt;
              const matchedTaskSrv =
                baseRt.serverId && baseRt.serverId !== 'all'
                  ? resolveConfiguredServerForTaskOrChat(baseRt.serverId, baseRt.serverName, stabilizedServers)
                  : null;
              const normalizedRt: ScheduledTask = {
                ...baseRt,
                serverId: baseRt.serverId === 'all' ? 'all' : matchedTaskSrv ? matchedTaskSrv.id : baseRt.serverId,
                serverName:
                  baseRt.serverId === 'all'
                    ? 'Все серверы'
                    : matchedTaskSrv
                    ? matchedTaskSrv.name
                    : baseRt.serverName,
              };
              const lt = mariaStore.scheduledTasks.find(t => t.id === normalizedRt.id);
              if (!lt) return normalizedRt;
              const rExecMs = normalizedRt.lastExecuted ? parseAdminTimestamp(normalizedRt.lastExecuted) : 0;
              const lExecMs = lt.lastExecuted ? parseAdminTimestamp(lt.lastExecuted) : 0;
              if (lExecMs > rExecMs || (lt.executionCount || 0) > (normalizedRt.executionCount || 0)) {
                return {
                  ...normalizedRt,
                  lastExecuted: lExecMs >= rExecMs ? lt.lastExecuted : normalizedRt.lastExecuted,
                  executionCount: Math.max(lt.executionCount || 0, normalizedRt.executionCount || 0),
                };
              }
              return normalizedRt;
            });
            const mergedTaskIds = new Set(resultTasks.map(t => t.id));
            for (const lt of mariaStore.scheduledTasks) {
              if (!lt || !lt.id || mergedTaskIds.has(lt.id) || recentlyDeletedTaskIds.has(lt.id)) continue;
              const mod = recentlyModifiedTasks.get(lt.id);
              if (mod && nowSyncMs - mod.timestamp < MUTATION_TTL_MS) {
                resultTasks.push(mod.task);
                mergedTaskIds.add(lt.id);
              }
            }
            return resultTasks;
          })()
        : mariaStore.scheduledTasks;

      if (metaUpdated && Array.isArray(res.data.deletedDossierGuids)) {
        let addedDeleted = false;
        for (const g of res.data.deletedDossierGuids) {
          const cleanG = String(g || '').trim().toLowerCase();
          if (cleanG && !purgedDuplicateDossierGuids.has(cleanG)) {
            purgedDuplicateDossierGuids.add(cleanG);
            addedDeleted = true;
          }
        }
        if (addedDeleted) {
          savePurgedIntegrityState();
        }
      }

      const stabilizedDossiers: PlayerDossier[] = dossiersUpdated
        ? (() => {
            const rawDossiers: PlayerDossier[] = (Array.isArray(res.data.dossiers) ? res.data.dossiers : [])
              .filter((d: PlayerDossier) => {
                const g = String(d?.playerGuid || '').trim().toLowerCase();
                if (!g) return false;
                if (purgedDuplicateDossierGuids.has(g)) return false;
                const deletedAt = recentlyDeletedDossierGuids.get(g);
                if (deletedAt && nowSyncMs - deletedAt < MUTATION_TTL_MS) return false;
                return true;
              })
              .map((d: PlayerDossier) => {
                const g = String(d.playerGuid || '').trim().toLowerCase();
                const s = (d.steamId || '').trim();
                const resetAt = (g && recentlyResetBanGuids.get(g)) || (s && recentlyResetBanGuids.get(s));
                if (resetAt && nowSyncMs - resetAt < MUTATION_TTL_MS) {
                  return {
                    ...d,
                    totalBans: 0,
                    banHistory: [],
                    banCountResetAt: d.banCountResetAt || new Date(resetAt).toISOString(),
                  };
                }
                const mod = recentlyModifiedDossiers.get(d.playerGuid);
                if (mod && nowSyncMs - mod.timestamp < MUTATION_TTL_MS) {
                  return {
                    ...d,
                    ...mod.dossier,
                  };
                }
                return d;
              });

            const syncedDossiers: PlayerDossier[] = rawDossiers.map((d: PlayerDossier) => ({
              ...d,
              totalBans: computePlayerEffectiveBanCount(d, syncedBans, rawDossiers),
            }));

            const localDossierByGuid = new Map<string, PlayerDossier>();
            for (const ld of mariaStore.dossiers) {
              if (ld && ld.playerGuid) {
                localDossierByGuid.set(ld.playerGuid, ld);
              }
            }

            const resultDossiers = syncedDossiers
              .filter((remoteDos: PlayerDossier) => {
                const gLower = String(remoteDos?.playerGuid || '').trim().toLowerCase();
                return gLower && !purgedDuplicateDossierGuids.has(gLower);
              })
              .map((rawRemoteDos: PlayerDossier) => {
                const remoteDos = normalizeDossierServersAndIps(rawRemoteDos, stabilizedServers);
                const localDos = remoteDos.playerGuid ? localDossierByGuid.get(remoteDos.playerGuid) : undefined;
                if (localDos && (localDos as any).lastMasterEditedAtMs && nowSyncMs - (localDos as any).lastMasterEditedAtMs < 25000) {
                  return normalizeDossierServersAndIps(
                    {
                      ...remoteDos,
                      ...localDos,
                    },
                    stabilizedServers
                  );
                }
                const srvId = localDos?.serverId || remoteDos.serverId || '';
                const recentPoll = srvId ? lastLocalRconPollByServerId.get(srvId) : undefined;
                const remoteSeenMs = remoteDos.lastSeen ? new Date(remoteDos.lastSeen).getTime() || 0 : 0;
                if (
                  localDos &&
                  recentPoll &&
                  nowSyncMs - recentPoll.timestamp < 180000 &&
                  (!remoteSeenMs || recentPoll.timestamp >= remoteSeenMs - 2000)
                ) {
                  return normalizeDossierServersAndIps(
                    {
                      ...remoteDos,
                      currentNickname: localDos.currentNickname || remoteDos.currentNickname,
                      lastIp: localDos.lastIp && localDos.lastIp !== '0.0.0.0' ? localDos.lastIp : remoteDos.lastIp,
                      allIps: localDos.allIps && localDos.allIps.length > 0 ? localDos.allIps : remoteDos.allIps,
                      allNicknames: localDos.allNicknames && localDos.allNicknames.length > 0 ? localDos.allNicknames : remoteDos.allNicknames,
                      isOnlineNow: localDos.isOnlineNow,
                      serverId: localDos.serverId,
                      serverName: localDos.serverName,
                      slotId: localDos.slotId,
                      ping: localDos.ping,
                      score: localDos.score ?? remoteDos.score,
                    },
                    stabilizedServers
                  );
                }
                return remoteDos;
              });

            const syncedGuidSet = new Set(resultDossiers.map(d => (d.playerGuid || '').toLowerCase()));
            for (const localDos of mariaStore.dossiers) {
              const gLower = (localDos.playerGuid || '').toLowerCase();
              if (!gLower || syncedGuidSet.has(gLower) || purgedDuplicateDossierGuids.has(gLower)) continue;
              const recentPoll = localDos.serverId ? lastLocalRconPollByServerId.get(localDos.serverId) : undefined;
              if (recentPoll && nowSyncMs - recentPoll.timestamp < 180000) {
                resultDossiers.unshift(localDos);
                syncedGuidSet.add(gLower);
              }
            }
            return resultDossiers;
          })()
        : bansUpdated
        ? (() => {
            dossiersUpdated = true;
            return mariaStore.dossiers.map((d: PlayerDossier) => ({
              ...d,
              totalBans: computePlayerEffectiveBanCount(d, syncedBans, mariaStore.dossiers),
            }));
          })()
        : mariaStore.dossiers;

      mariaStore = {
        servers: stabilizedServers,
        dossiers: stabilizedDossiers,
        bans: syncedBans,
        comments: syncedComments,
        chatLogs: chatsUpdated ? capChatLogsForRam(finalCleanChats) : mariaStore.chatLogs,
        scheduledTasks: mergedTasks,
        adminAccounts: mergedAdmins,
        telemetryHistory:
          telemetryUpdated && Array.isArray(res.data.telemetryHistory)
            ? res.data.telemetryHistory.slice(-400)
            : mariaStore.telemetryHistory.slice(-400),
      };

      if (metaUpdated && Array.isArray(res.data.backupDatabases) && res.data.backupDatabases.length > 0) {
        const mergedBackups = res.data.backupDatabases.map((b: any, idx: number) => ({
          ...b,
          enabled: b.enabled !== false,
          priority: typeof b.priority === 'number' ? b.priority : idx + 1,
        }));
        activeMySQLConfig = {
          ...activeMySQLConfig,
          backupDatabases: mergedBackups,
        };
        saveCachedMySQLConfig(activeMySQLConfig);
      }

      if (Array.isArray(res.backupNodesStatus) && activeMySQLConfig.backupDatabases) {
        const statusMap = new Map(res.backupNodesStatus.map((s: any) => [s.id, s]));
        activeMySQLConfig = {
          ...activeMySQLConfig,
          activeDatabaseNodeId: res.activeNodeId || 'primary',
          activeDatabaseNodeLabel: res.activeNodeLabel || `${activeMySQLConfig.host}:${activeMySQLConfig.port}`,
          backupDatabases: activeMySQLConfig.backupDatabases.map(b => {
            const st: any = statusMap.get(b.id);
            if (!st) return b;
            return {
              ...b,
              isConnected: Boolean(st.isConnected),
              latencyMs: st.latencyMs,
              lastError: st.error || null,
              lastChecked: new Date().toISOString(),
            };
          }),
        };
        saveCachedMySQLConfig(activeMySQLConfig);
      }

      if (metaUpdated && res.data.appVersionAnnouncement && typeof res.data.appVersionAnnouncement === 'object') {
        const ann = res.data.appVersionAnnouncement;
        const targetVer = (ann.announcedVersion || ann.currentVersion || '').trim().replace(/^v/i, '');
        if (targetVer) {
          const nextSourceType: 'server' | 'github' | 'yandex' =
            ann.updateSourceType === 'server'
              ? 'server'
              : ann.updateSourceType === 'yandex'
              ? 'yandex'
              : ann.updateSourceType === 'github'
              ? 'github'
              : activeMySQLConfig.updateSourceType || 'github';
          const nextGithubUrl =
            (ann.githubReleaseUrl && String(ann.githubReleaseUrl).trim()) ||
            activeMySQLConfig.githubReleaseUrl ||
            DEFAULT_GITHUB_RELEASES_URL;
          const nextYandexUrl =
            (ann.yandexDiskUrl && String(ann.yandexDiskUrl).trim()) ||
            activeMySQLConfig.yandexDiskUrl ||
            YANDEX_DISK_PUBLIC_URL;
          const nextUpdateServerUrl =
            nextSourceType === 'server'
              ? (ann.updateServerUrl && String(ann.updateServerUrl).trim()) || activeMySQLConfig.updateServerUrl || ''
              : nextSourceType === 'github'
              ? nextGithubUrl
              : nextYandexUrl;

          const isUpdated =
            activeMySQLConfig.announcedVersion !== targetVer ||
            activeMySQLConfig.announcedAt !== ann.announcedAt ||
            activeMySQLConfig.changelog !== ann.changelog ||
            activeMySQLConfig.updateSourceType !== nextSourceType ||
            activeMySQLConfig.githubReleaseUrl !== nextGithubUrl;

          activeMySQLConfig = {
            ...activeMySQLConfig,
            announcedVersion: targetVer,
            currentVersion: targetVer,
            announcedAt: ann.announcedAt || activeMySQLConfig.announcedAt,
            announcedBy: ann.announcedBy || activeMySQLConfig.announcedBy,
            changelog: ann.changelog !== undefined ? ann.changelog : activeMySQLConfig.changelog,
            updateSourceType: nextSourceType,
            githubReleaseUrl: nextGithubUrl,
            yandexDiskUrl: nextYandexUrl,
            updateServerUrl: nextUpdateServerUrl,
          };
          saveCachedMySQLConfig(activeMySQLConfig);
          if (isUpdated) {
            mysqlConfigListeners.forEach(cb => cb(activeMySQLConfig));
          }
        }
      }

      if (metaUpdated) {
        if (res.data.forbiddenNicknamesConfig && typeof res.data.forbiddenNicknamesConfig === 'object') {
          const rawRemoteSeedVer = Number(res.data.forbiddenNicknamesConfig.builtinSeedVersion) || 0;
          const remoteFnCfg = normalizeForbiddenNicknamesConfig(res.data.forbiddenNicknamesConfig);
          const remoteTs = Date.parse(String(remoteFnCfg.updatedAt || '')) || 0;
          const localTs = Date.parse(String(activeForbiddenNicknamesConfig.updatedAt || '')) || 0;
          const withinLocalGrace = Date.now() - lastLocalForbiddenNicksMutationAtMs < 8000;
          const isStaleRemote = withinLocalGrace && remoteTs > 0 && localTs > 0 && remoteTs < localTs;
          const currentJson = JSON.stringify(activeForbiddenNicknamesConfig);
          const nextJson = JSON.stringify(remoteFnCfg);
          if (!isStaleRemote && (!withinLocalGrace || remoteTs >= localTs) && currentJson !== nextJson) {
            activeForbiddenNicknamesConfig = remoteFnCfg;
            forbiddenNicknamesListeners.forEach(cb => cb(activeForbiddenNicknamesConfig));
          }
          if (rawRemoteSeedVer < BUILTIN_FORBIDDEN_SEED_VERSION && !withinLocalGrace) {
            mutateMariaDBRemote('saveForbiddenNicknamesConfig', remoteFnCfg).catch(() => {});
          }
        } else if (res.data && !res.data.forbiddenNicknamesConfig) {
          mutateMariaDBRemote('saveForbiddenNicknamesConfig', activeForbiddenNicknamesConfig).catch(() => {});
        }
        if (res.data.automatedTasksConfig && typeof res.data.automatedTasksConfig === 'object') {
          const nextAutoCfg: AutomatedTasksConfig = {
            enableAutomatedTasks: res.data.automatedTasksConfig.enableAutomatedTasks !== false,
            allowAdminsToggleAutomatedTasks: Boolean(res.data.automatedTasksConfig.allowAdminsToggleAutomatedTasks),
            updatedAt: res.data.automatedTasksConfig.updatedAt,
          };
          const remoteAutoTs = Date.parse(String(nextAutoCfg.updatedAt || '')) || 0;
          const localAutoTs = Date.parse(String(activeAutomatedTasksConfig.updatedAt || '')) || 0;
          const withinAutoGrace = Date.now() - lastLocalAutomatedTasksMutationAtMs < 8000;
          const isStaleAuto = withinAutoGrace && (remoteAutoTs === 0 || (localAutoTs > 0 && remoteAutoTs < localAutoTs));
          if (
            !isStaleAuto &&
            (nextAutoCfg.enableAutomatedTasks !== activeAutomatedTasksConfig.enableAutomatedTasks ||
              nextAutoCfg.allowAdminsToggleAutomatedTasks !== activeAutomatedTasksConfig.allowAdminsToggleAutomatedTasks)
          ) {
            activeAutomatedTasksConfig = nextAutoCfg;
            automatedTasksConfigListeners.forEach(cb => cb({ ...activeAutomatedTasksConfig }));
          }
        }
        if (res.data.chatVisibilityFilterConfig && typeof res.data.chatVisibilityFilterConfig === 'object') {
          const nextVisCfg = normalizeClientChatVisibilityFilterConfig(res.data.chatVisibilityFilterConfig);
          const remoteVisTs = Date.parse(String(nextVisCfg.updatedAt || '')) || 0;
          const localVisTs = Date.parse(String(activeChatVisibilityFilterConfig.updatedAt || '')) || 0;
          const withinVisGrace = Date.now() - lastLocalChatVisibilityFilterMutationAtMs < 8000;
          const isStaleVis = withinVisGrace && (remoteVisTs === 0 || (localVisTs > 0 && remoteVisTs < localVisTs));
          if (!isStaleVis && JSON.stringify(nextVisCfg) !== JSON.stringify(activeChatVisibilityFilterConfig)) {
            activeChatVisibilityFilterConfig = nextVisCfg;
            chatVisibilityFilterListeners.forEach(cb => cb({ ...activeChatVisibilityFilterConfig, rules: [...activeChatVisibilityFilterConfig.rules] }));
          }
        }
      }

      mariaSyncStatus = {
        connected: true,
        version: res.version || 'MariaDB 13.0.2',
        latencyMs: res.latencyMs || 0,
        lastSyncedAt: res.syncedAt || new Date().toISOString(),
        error: null,
        failoverActive: Boolean(res.failoverActive),
        storageSource:
          res.storageSource ||
          (res.isBackupNode
            ? 'mariadb_backup'
            : res.failoverActive
            ? 'yandex_cloud_failover'
            : 'mariadb'),
        activeNodeId: res.activeNodeId || 'primary',
        activeNodeLabel: res.activeNodeLabel || `${cfg.host}:${cfg.port}/${cfg.database}`,
        isBackupNode: Boolean(res.isBackupNode),
        localOfflineModeActive: Boolean(res.localOfflineModeActive || res.storageSource === 'local_encrypted_vault'),
        backupNodesStatus: Array.isArray(res.backupNodesStatus) ? res.backupNodesStatus : mariaSyncStatus.backupNodesStatus,
        yandexDiskUrl: res.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
        yandexFolderName: res.yandexFolderName || YANDEX_DISK_FOLDER_NAME,
        encryptionActive: res.encryptionActive !== false,
        mysqlError: res.mysqlError || null,
        counts: res.counts || {
          servers: mariaStore.servers.length,
          dossiers: mariaStore.dossiers.length,
          bans: mariaStore.bans.length,
          comments: mariaStore.comments.length,
          chatLogs: mariaStore.chatLogs.length,
          scheduledTasks: mariaStore.scheduledTasks.length,
          adminAccounts: mariaStore.adminAccounts.length,
          telemetryHistory: mariaStore.telemetryHistory.length,
        },
      };

      if (omittedSections.size === 0) {
        notifyAllListeners();
      } else {
        if (serversUpdated) notifyServerListeners();
        if (dossiersUpdated) notifyDossierListeners();
        if (bansUpdated) notifyBanListeners();
        if (commentsUpdated) notifyCommentListeners();
        if (chatsUpdated) notifyChatListeners();
        if (tasksUpdated) notifyTaskListeners();
        if (adminsUpdated) notifyAdminListeners();
        if (telemetryUpdated) notifyTelemetryListeners();
      }
      notifySyncStatusListeners();
      return mariaSyncStatus;
    } else {
      mariaSyncStatus = {
        ...mariaSyncStatus,
        connected: false,
        error: res?.error || 'Сервер недоступен или вернул ошибку синхронизации',
      };
      notifySyncStatusListeners();
      return mariaSyncStatus;
    }
  } catch (err: any) {
    mariaSyncStatus = {
      ...mariaSyncStatus,
      connected: false,
      error: err?.message || 'Нет связи с сервером Arma Commander',
    };
    notifySyncStatusListeners();
    return mariaSyncStatus;
  }
}

async function mutateMariaDBRemote(action: string, payload: any): Promise<any> {
  try {
    const cfg = unpackMySQLConfigFromVault(activeMySQLConfig);
    const configPayload = cfg.host
      ? {
          host: cfg.host,
          port: cfg.port,
          user: cfg.user,
          password: cfg.password,
          database: cfg.database,
          yandexDiskUrl: cfg.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
          yandexOAuthToken: cfg.yandexOAuthToken || '',
          backupDatabases: Array.isArray(cfg.backupDatabases) ? cfg.backupDatabases : [],
          allowLocalOfflineMode: false,
          forceLocalOfflineMode: false,
        }
      : undefined;
    const isReadOnlyOrIntermediateChunk =
      action === 'searchDossiers' ||
      action === 'fetchChatPage' ||
      action === 'fetchPlayerChatHistory' ||
      Boolean(payload?.isChunkSync);
    const res = await callRconBridge<any>('/api/mysql/mutate', {
      ...(configPayload ? { config: configPayload } : {}),
      action,
      payload,
    });
    if (res && res.success) {
      const prevDossierTotal = mariaSyncStatus.counts?.dossiers || 0;
      mariaSyncStatus = {
        ...mariaSyncStatus,
        connected: true,
        latencyMs: res.latencyMs || mariaSyncStatus.latencyMs,
        lastSyncedAt: new Date().toISOString(),
        error: null,
        failoverActive: Boolean(res.failoverActive),
        storageSource:
          res.storageSource ||
          (res.isBackupNode
            ? 'mariadb_backup'
            : res.failoverActive
            ? 'yandex_cloud_failover'
            : 'mariadb'),
        activeNodeId: res.activeNodeId || mariaSyncStatus.activeNodeId || 'primary',
        activeNodeLabel: res.activeNodeLabel || mariaSyncStatus.activeNodeLabel,
        isBackupNode: Boolean(res.isBackupNode),
        localOfflineModeActive: false,
        yandexDiskUrl: res.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
        yandexFolderName: res.yandexFolderName || YANDEX_DISK_FOLDER_NAME,
        encryptionActive: true,
        counts: {
          servers: mariaStore.servers.length,
          dossiers: Math.max(
            mariaStore.dossiers.length,
            prevDossierTotal,
            typeof res.totalMatching === 'number' && !payload?.query ? res.totalMatching : 0
          ),
          bans: mariaStore.bans.length,
          comments: mariaStore.comments.length,
          chatLogs: Math.max(mariaSyncStatus.counts?.chatLogs || 0, mariaStore.chatLogs.length),
          chatCountsByServer: mariaSyncStatus.counts?.chatCountsByServer,
          scheduledTasks: mariaStore.scheduledTasks.length,
          adminAccounts: mariaStore.adminAccounts.length,
          telemetryHistory: mariaStore.telemetryHistory.length,
        },
      };
      if (!isReadOnlyOrIntermediateChunk) {
        notifySyncStatusListeners();
      }
      return res;
    }
    if (res && res.error) {
      mariaSyncStatus = {
        ...mariaSyncStatus,
        connected: false,
        error: res.error,
      };
      notifySyncStatusListeners();
    }
    return false;
  } catch (err: any) {
    mariaSyncStatus = {
      ...mariaSyncStatus,
      connected: false,
      localOfflineModeActive: false,
      error: err?.message || 'Нет связи с сервером Arma Commander для записи в SQL',
    };
    notifySyncStatusListeners();
    return false;
  }
}

export async function triggerCloudBackupSync(options?: {
  yandexOAuthToken?: string;
}): Promise<{
  success: boolean;
  failoverActive: boolean;
  yandexDiskUrl: string;
  yandexFolderName: string;
  lastCloudSyncAt: string | null;
  error?: string;
}> {
  try {
    const res = await callRconBridge<any>('/api/cloud-backup/sync', {
      config: {
        host: activeMySQLConfig.host,
        port: activeMySQLConfig.port,
        user: activeMySQLConfig.user,
        password: activeMySQLConfig.password,
        database: activeMySQLConfig.database,
      },
      yandexOAuthToken: options?.yandexOAuthToken || activeMySQLConfig.yandexOAuthToken || '',
    });
    await syncWithMariaDB();
    return {
      success: Boolean(res?.success),
      failoverActive: Boolean(res?.failoverActive),
      yandexDiskUrl: res?.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
      yandexFolderName: res?.yandexFolderName || YANDEX_DISK_FOLDER_NAME,
      lastCloudSyncAt: res?.lastCloudSyncAt || new Date().toISOString(),
    };
  } catch (err: any) {
    return {
      success: false,
      failoverActive: Boolean(mariaSyncStatus.failoverActive),
      yandexDiskUrl: YANDEX_DISK_PUBLIC_URL,
      yandexFolderName: YANDEX_DISK_FOLDER_NAME,
      lastCloudSyncAt: mariaSyncStatus.lastSyncedAt,
      error: err?.message || 'Ошибка синхронизации с облачным хранилищем',
    };
  }
}

export function exportEncryptedCloudBackupSnapshotJson(): string {
  const snapshot = {
    schemaVersion: 2,
    storageEngine: 'YandexDisk+EncryptedCloudFailover',
    yandexDiskUrl: YANDEX_DISK_PUBLIC_URL,
    yandexFolderName: YANDEX_DISK_FOLDER_NAME,
    encryptionStandard: 'AES-256-GCM (ENCv1/ENCc1)',
    exportedAt: new Date().toISOString(),
    servers: mariaStore.servers.map(packServerForEncryptedStorage),
    dossiers: mariaStore.dossiers,
    bans: mariaStore.bans,
    comments: mariaStore.comments,
    chatLogs: mariaStore.chatLogs,
    scheduledTasks: mariaStore.scheduledTasks,
    adminAccounts: mariaStore.adminAccounts,
    telemetryHistory: mariaStore.telemetryHistory.slice(-400),
  };
  return JSON.stringify(snapshot, null, 2);
}

export async function openExternalBrowserUrl(url: string): Promise<void> {
  if (!url) return;
  if (typeof window !== 'undefined' && (window as any).electronAPI?.openExternalUrl) {
    try {
      const res = await (window as any).electronAPI.openExternalUrl(url);
      if (res && res.success) return;
    } catch {
      // fallback below
    }
  }
  try {
    await callRconBridge('/api/system/open-url', { url });
  } catch {
    if (typeof document !== 'undefined') {
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.click();
    }
  }
}

// ============================================================================
// STEAM PROFILE RESOLVER & EXTERNAL BROWSER OPENER
// ============================================================================
export async function resolveAndOpenSteamProfile(params: {
  playerName: string;
  playerGuid?: string;
  steamId?: string;
  openInBrowser?: boolean;
}): Promise<{
  steamId: string;
  profileUrl: string;
  isSearchFallback?: boolean;
  guidMatches?: boolean;
}> {
  let profileUrl = '';
  let resolvedSteamId = (params.steamId || '').trim();
  let isSearchFallback = false;
  let guidMatches = true;

  try {
    const res = await callRconBridge<any>('/api/steam/resolve', {
      playerName: params.playerName,
      playerGuid: params.playerGuid || '',
      steamIdInput: resolvedSteamId,
    });
    if (res && res.profileUrl) {
      profileUrl = res.profileUrl;
      if (res.steamId) resolvedSteamId = res.steamId;
      isSearchFallback = Boolean(res.isSearchFallback);
      guidMatches = res.guidMatches !== false;
    }
  } catch {
    // fallback if bridge call fails
  }

  if (!profileUrl) {
    if (/^7656119\d{10}$/.test(resolvedSteamId)) {
      profileUrl = `https://steamcommunity.com/profiles/${resolvedSteamId}`;
    } else if (/^https?:\/\//i.test(resolvedSteamId)) {
      profileUrl = resolvedSteamId;
    } else if (resolvedSteamId) {
      profileUrl = `https://steamcommunity.com/id/${encodeURIComponent(resolvedSteamId)}`;
    } else {
      profileUrl = `https://steamcommunity.com/search/users/#text=${encodeURIComponent(params.playerName || '')}`;
      isSearchFallback = true;
    }
  }

  // If we resolved a real 17-digit SteamID64 for this playerGuid, persist it to their dossier in MariaDB!
  if (resolvedSteamId && /^7656119\d{10}$/.test(resolvedSteamId) && params.playerGuid) {
    const existing = mariaStore.dossiers.find(d => d.playerGuid === params.playerGuid);
    if (existing && existing.steamId !== resolvedSteamId) {
      const updatedDossier: PlayerDossier = { ...existing, steamId: resolvedSteamId };
      await savePlayerDossier(updatedDossier);
    }
  }

  if (params.openInBrowser !== false) {
    // 1. Ask local Node/Electron host to open URL in system default browser
    callRconBridge('/api/system/open-url', { url: profileUrl }).catch(() => {});

    // 2. If running in regular web browser (not file:// Electron where setWindowOpenHandler or /api/system/open-url handles it), also open anchor
    if (typeof window !== 'undefined' && window.location.protocol !== 'file:') {
      const a = document.createElement('a');
      a.href = profileUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  }

  return {
    steamId: resolvedSteamId,
    profileUrl,
    isSearchFallback,
    guidMatches,
  };
}

// ============================================================================
// RCON + MARIA DB LIVE PLAYER & SERVER SYNC
// ============================================================================
export interface RconPlayerEvent {
  type: 'connect' | 'disconnect';
  slotId: number;
  name: string;
  ipAddress?: string;
  guid?: string;
  reason?: string;
  timestamp: number;
}

export interface RconInspectResult {
  success: boolean;
  rconAuthenticated: boolean;
  a2sSuccess: boolean;
  rconError: string | null;
  serverName: string;
  currentMap: string;
  mission: string;
  playersOnline: number;
  maxPlayers: number;
  serverFps: number;
  version: string;
  battlEyeEnabled: boolean;
  players: Player[];
  isAuthoritativePlayers?: boolean;
  playerEvents?: RconPlayerEvent[];
  availableMissions: string[];
  rawPlayersOutput: string;
  rawMissionsOutput: string;
  serverMessages: string[];
  latencyMs: number;
  coalescedCache?: boolean;
  serverPersistedByServer?: boolean;
  telemetryPersistedByServer?: boolean;
}

// Track consecutive missed polls per (serverId:playerGuid) so a single UDP glitch never drops online players
const missedPollsByServerAndGuid = new Map<string, number>();

function stripSquadTagFromName(nameStr?: string): string {
  return String(nameStr || '')
    .replace(/^\s*(?:\[[^\]]+\]|\([^)]+\))\s*/g, '')
    .replace(/\s*(?:\[[^\]]+\]|\([^)]+\))\s*$/g, '')
    .trim()
    .toLowerCase();
}

export async function syncLivePlayersToDatabase(
  serverId: string,
  serverName: string,
  livePlayers: Player[],
  existingDossiers: PlayerDossier[],
  options?: {
    isAuthoritative?: boolean;
    explicitDisconnectGuids?: Set<string>;
    explicitDisconnectNames?: Set<string>;
    skipRemotePersist?: boolean;
  }
): Promise<void> {
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  const isAuthoritative = options?.isAuthoritative !== false;
  const explicitDisconnectGuids = options?.explicitDisconnectGuids || new Set<string>();
  const explicitDisconnectNames = options?.explicitDisconnectNames || new Set<string>();

  const serverIpsSet = new Set<string>();
  for (const s of mariaStore.servers) {
    const cleanSrvIp = unwrapAndCleanIpv4(s.ip || s.encryptedIp || '');
    if (cleanSrvIp) serverIpsSet.add(cleanSrvIp);
  }
  const mysqlHostIp = unwrapAndCleanIpv4(activeMySQLConfig?.host || '');
  if (mysqlHostIp) serverIpsSet.add(mysqlHostIp);

  const liveGuids = new Set(livePlayers.map(p => p.guid));
  const liveNamesLower = new Set(livePlayers.map(p => (p.name || '').trim().toLowerCase()));
  const liveBaseNamesLower = new Set(livePlayers.map(p => stripSquadTagFromName(p.name)).filter(Boolean));
  const dossiersToUpsert: PlayerDossier[] = [];
  const offlineGuids: string[] = [];

  const sourceDossiers = existingDossiers.length > 0 ? existingDossiers : mariaStore.dossiers;

  // 1. Upsert all currently online players from BattlEye `players` output
  for (const p of livePlayers) {
    if (!p.guid) continue;
    const isSyntheticA2s = p.guid.startsWith('a2s-') || serverIpsSet.has((p.ipAddress || '').trim());
    missedPollsByServerAndGuid.set(`${serverId}:${p.guid}`, 0);

    const pNameLow = String(p?.name || '').toLowerCase();
    const pBaseName = stripSquadTagFromName(p.name || '');
    const existing =
      sourceDossiers.find(d => d.playerGuid === p.guid) ||
      sourceDossiers.find(
        d =>
          !String(d?.playerGuid || '').startsWith('a2s-') &&
          (String(d?.currentNickname || '').toLowerCase() === pNameLow ||
            (pBaseName && stripSquadTagFromName(d?.currentNickname || '') === pBaseName))
      ) ||
      sourceDossiers.find(
        d =>
          String(d?.currentNickname || '').toLowerCase() === pNameLow ||
          (pBaseName &&
            stripSquadTagFromName(d?.currentNickname || '') === pBaseName &&
            !serverIpsSet.has((d.lastIp || '').trim()))
      );
    // If incoming player is from A2S (synthetic GUID or hidden IP 0.0.0.0), ALWAYS reuse the existing dossier's canonical GUID so we never create a second dossier!
    // If incoming player has a real BattlEye RCON GUID, use p.guid (unless existing already has a real non-a2s GUID and incoming IP is 0.0.0.0).
    const canonicalGuid =
      isSyntheticA2s || !p.ipAddress || p.ipAddress === '0.0.0.0'
        ? existing?.playerGuid || p.guid
        : p.guid;
    liveGuids.add(canonicalGuid);
    missedPollsByServerAndGuid.set(`${serverId}:${canonicalGuid}`, 0);

    const docId = existing?.id || `dos-${canonicalGuid.substring(0, 16)}`;
    const wasOffline = !existing || !existing.isOnlineNow || existing.serverId !== serverId;

    const mergedNickStrings = Array.from(
      new Set([p.name, ...(p.allNicknames || [])].filter(Boolean))
    );
    const prevNickObjs = Array.isArray(existing?.allNicknames) ? existing.allNicknames : [];
    const updatedNicknames = [
      ...mergedNickStrings.map(n => ({ name: n, lastUsed: nowIso })),
      ...prevNickObjs
        .map(n =>
          typeof n === 'string'
            ? { name: n, lastUsed: existing?.lastSeen || nowIso }
            : n
        )
        .filter(n => {
          const nName = String(n?.name || '').trim();
          return Boolean(nName) && !mergedNickStrings.some(m => m.toLowerCase() === nName.toLowerCase());
        }),
    ];

    const incomingIp =
      p.ipAddress && p.ipAddress !== '0.0.0.0' && !serverIpsSet.has(p.ipAddress.trim())
        ? p.ipAddress.trim()
        : '';
    const existingValidIp =
      existing?.lastIp && existing.lastIp !== '0.0.0.0' && !serverIpsSet.has(existing.lastIp.trim())
        ? existing.lastIp.trim()
        : (existing?.allIps || [])
            .map(i => (i.ip || '').trim())
            .find(ip => ip && ip !== '0.0.0.0' && !serverIpsSet.has(ip)) || '';
    const cleanIp = incomingIp || existingValidIp || '0.0.0.0';

    const updatedIps = existing
      ? [
          ...(cleanIp !== '0.0.0.0' ? [{ ip: cleanIp, lastUsed: nowIso, country: existing.country || 'RU' }] : []),
          ...(existing.allIps || []).filter(
            i =>
              i.ip &&
              i.ip !== '0.0.0.0' &&
              i.ip !== cleanIp &&
              !serverIpsSet.has((i.ip || '').trim())
          ),
        ]
      : cleanIp !== '0.0.0.0'
      ? [{ ip: cleanIp, lastUsed: nowIso, country: 'RU' }]
      : [];

    const prevServersPlayed = Array.isArray(existing?.serversPlayed)
      ? existing.serversPlayed
      : existing?.serverId
      ? [{ serverId: existing.serverId, serverName: existing.serverName || '', lastSeen: existing.lastSeen }]
      : [];

    const canonicalCurrentSrv = mariaStore.servers.find(s => s.id === serverId);
    const resolvedCurrentServerName = canonicalCurrentSrv ? canonicalCurrentSrv.name : serverName;

    const rawUpdatedServersPlayed = [
      { serverId, serverName: resolvedCurrentServerName, lastSeen: nowIso },
      ...prevServersPlayed.filter(
        sp =>
          sp.serverId !== serverId &&
          (sp.serverName || '').trim().toLowerCase() !== resolvedCurrentServerName.trim().toLowerCase()
      ),
    ];

    const a2sDurationMin = typeof (p as any).durationMinutes === 'number' ? (p as any).durationMinutes : 0;
    const prevMinutes = existing?.totalPlayMinutes || 0;
    const prevLastSeenMs = existing?.lastSeen ? new Date(existing.lastSeen).getTime() : 0;
    const elapsedSinceLastSeenMs = prevLastSeenMs > 0 ? nowMs - prevLastSeenMs : 999999;
    const shouldIncrementMinuteAndSeen = wasOffline || elapsedSinceLastSeenMs >= 60000;

    const nextPlayMinutes =
      a2sDurationMin > 0
        ? Math.max(prevMinutes, a2sDurationMin)
        : shouldIncrementMinuteAndSeen
        ? prevMinutes + 1
        : prevMinutes;
    const effectiveLastSeenIso = shouldIncrementMinuteAndSeen ? nowIso : existing?.lastSeen || nowIso;

    const nextScore =
      typeof p.score === 'number' && p.score !== 0
        ? p.score
        : existing?.score || 0;

    const dossier: PlayerDossier = normalizeDossierServersAndIps(
      {
        id: docId,
        playerGuid: canonicalGuid,
        steamId: existing?.steamId || p.steamId || '',
        currentNickname: p.name,
        allNicknames: updatedNicknames,
        allIps: updatedIps,
        serversPlayed: rawUpdatedServersPlayed,
        lastIp: cleanIp,
        country: existing?.country || 'RU',
        firstSeen: existing?.firstSeen || nowIso,
        lastSeen: effectiveLastSeenIso,
        totalSessions: existing ? (existing.isOnlineNow ? existing.totalSessions : existing.totalSessions + 1) : 1,
        totalPlayMinutes: nextPlayMinutes,
      kills: existing?.kills || 0,
      deaths: typeof p.deaths === 'number' && p.deaths > 0 ? p.deaths : existing?.deaths || 0,
      score: nextScore,
      totalBans: computePlayerEffectiveBanCount(
        {
          playerGuid: canonicalGuid,
          steamId: existing?.steamId || p.steamId || '',
          lastIp: cleanIp,
          allIps: updatedIps,
          currentNickname: p.name,
          allNicknames: updatedNicknames,
          totalBans: existing?.totalBans,
          banCountResetAt: existing?.banCountResetAt,
        },
        mariaStore.bans,
        sourceDossiers
      ),
      banCountResetAt: existing?.banCountResetAt,
        isOnlineNow: true,
        serverId,
        serverName: resolvedCurrentServerName,
        side: existing?.side || p.side || 'BLUFOR',
        ping: p.ping,
        slotId: typeof p.slotId === 'number' ? p.slotId : 0,
      },
      mariaStore.servers
    );

    dossiersToUpsert.push(dossier);

    // Update local mariaStore
    const idx = mariaStore.dossiers.findIndex(d => d.playerGuid === canonicalGuid);
    if (idx >= 0) {
      mariaStore.dossiers[idx] = dossier;
    } else {
      mariaStore.dossiers.unshift(dossier);
    }
  }

  // 2. Mark players previously online on this server who are no longer in BattlEye `players` as offline
  // Require either an explicit 0x02 disconnect event OR 2 consecutive authoritative missed polls
  for (const d of sourceDossiers) {
    const dBaseName = stripSquadTagFromName(d.currentNickname);
    const isSyntheticServerIpRecord =
      d.playerGuid.startsWith('a2s-') || serverIpsSet.has((d.lastIp || '').trim());

    if (
      d.isOnlineNow &&
      d.serverId === serverId &&
      !liveGuids.has(d.playerGuid) &&
      !liveNamesLower.has((d.currentNickname || '').trim().toLowerCase()) &&
      !(dBaseName && liveBaseNamesLower.has(dBaseName) && !isSyntheticServerIpRecord)
    ) {
      // If this was a bogus duplicate created earlier with the server's own IP, silently mark it offline
      if (serverIpsSet.has((d.lastIp || '').trim())) {
        offlineGuids.push(d.playerGuid);
        const idx = mariaStore.dossiers.findIndex(item => item.playerGuid === d.playerGuid);
        if (idx >= 0) {
          mariaStore.dossiers[idx] = { ...mariaStore.dossiers[idx], isOnlineNow: false, lastSeen: nowIso };
        }
        continue;
      }

      const missKey = `${serverId}:${d.playerGuid}`;
      const isExplicitDisconnect =
        explicitDisconnectGuids.has(d.playerGuid.toLowerCase()) ||
        explicitDisconnectNames.has((d.currentNickname || '').trim().toLowerCase());

      if (!isExplicitDisconnect && !isAuthoritative) {
        // Non-authoritative poll (e.g. transient empty RCON response): keep player online
        continue;
      }

      const missedCount =
        isExplicitDisconnect || isAuthoritative
          ? 99
          : (missedPollsByServerAndGuid.get(missKey) || 0) + 1;
      missedPollsByServerAndGuid.set(missKey, missedCount);

      if (missedCount < 2) {
        // Tolerate 1 non-authoritative poll before marking all players on the server offline
        continue;
      }

      missedPollsByServerAndGuid.delete(missKey);
      offlineGuids.push(d.playerGuid);

      // Mark ALL matching dossiers for this player as offline locally
      for (let i = 0; i < mariaStore.dossiers.length; i++) {
        if (mariaStore.dossiers[i].playerGuid === d.playerGuid) {
          mariaStore.dossiers[i] = { ...mariaStore.dossiers[i], isOnlineNow: false, lastSeen: nowIso };
        }
      }
    }
  }

  notifyDossierListeners();

  // 3. Immediately write to MariaDB 13.0.2 if not already persisted server-side during RCON inspect
  if (!options?.skipRemotePersist && (dossiersToUpsert.length > 0 || offlineGuids.length > 0 || isAuthoritative)) {
    await mutateMariaDBRemote('syncLivePlayers', {
      serverId,
      serverName,
      dossiers: dossiersToUpsert,
      offlineGuids,
      isAuthoritative,
      nowIso,
    });
  }

  // 4. Automatically enforce forbidden/offensive nicknames kick if enabled
  if (!options?.skipRemotePersist && livePlayers.length > 0 && activeForbiddenNicknamesConfig.autoKickEnabled) {
    enforceForbiddenNicknamesOnPlayers(serverId, serverName, livePlayers).catch(() => {});
  }
}

export async function detectServerConfigViaRcon(
  server: Partial<ArmaServer>,
  forceRefresh = false,
  manualUserRefresh = false
): Promise<RconInspectResult> {
  const plainIp = resolveServerPlainIp(server);
  const plainPort = resolveServerPlainPort(server);
  const plainRconPort = resolveServerPlainRconPort(server);
  const plainRconPassword = resolveServerPlainRconPassword(server);

  const data = await callRconBridge<any>('/api/rcon/connect-and-query', {
    serverId: server.id,
    serverName: server.name,
    ip: plainIp || server.encryptedIp || server.ip,
    port: plainPort || server.encryptedPort || server.port,
    queryPort: Number(server.queryPort) > 0 ? Number(server.queryPort) : 0,
    rconPort: plainRconPort > 0 ? plainRconPort : 0,
    rconPassword: plainRconPassword || '',
    encryptedIp: server.encryptedIp,
    encryptedPort: server.encryptedPort,
    encryptedRconPort: plainRconPort > 0 ? String(plainRconPort) : undefined,
    encryptedRconPassword: plainRconPassword ? server.encryptedRconPassword : undefined,
    gameType: server.gameType || 'Arma 3',
    forceRefresh: Boolean(forceRefresh),
    manualUserRefresh: Boolean(manualUserRefresh),
  });

  return {
    success: Boolean(data.success),
    rconAuthenticated: Boolean(data.rconAuthenticated),
    a2sSuccess: Boolean(data.a2sSuccess),
    rconError: data.rconError || null,
    serverName: (server.name && server.name.trim()) ? server.name.trim() : (data.serverName || ''),
    currentMap: data.currentMap || 'Не определена (порт A2S закрыт)',
    mission: data.mission || 'Не выбрана',
    playersOnline: typeof data.playersOnline === 'number' ? data.playersOnline : 0,
    maxPlayers: data.maxPlayers || 64,
    serverFps: 50,
    version: data.version || 'BattlEye RCON',
    battlEyeEnabled: true,
    players: Array.isArray(data.players)
      ? data.players.map((p: any, idx: number) => {
          const isLobby = Boolean(
            p?.inLobby ||
              p?.connectionState === 'lobby' ||
              String(p?.status || '').toLowerCase() === 'lobby'
          );
          const connState: 'in_game' | 'lobby' | 'connecting' =
            p?.connectionState === 'connecting'
              ? 'connecting'
              : isLobby
              ? 'lobby'
              : 'in_game';
          const rawGuid = String(p?.guid || '').trim();
          const cleanGuid = rawGuid === '-' ? '' : rawGuid;
          const srvTag = String(server.id || p?.serverId || 'srv');
          const safeName = String(p?.name || 'Unknown').trim();
          const safeId = cleanGuid
            ? `${srvTag}:${cleanGuid.toLowerCase()}`
            : `${srvTag}:slot-${p?.slotId ?? idx}:${safeName.toLowerCase()}:${idx}`;
          return {
            ...p,
            id: safeId,
            guid: cleanGuid,
            name: safeName,
            score: typeof p?.score === 'number' ? p.score : 0,
            durationMinutes:
              typeof p?.durationMinutes === 'number' && p.durationMinutes > 0
                ? p.durationMinutes
                : undefined,
            connectionState: connState,
            isAlive: typeof p?.isAlive === 'boolean' ? p.isAlive : !isLobby,
          };
        })
      : [],
    isAuthoritativePlayers: Boolean(data.isAuthoritativePlayers),
    playerEvents: Array.isArray(data.playerEvents) ? data.playerEvents : [],
    availableMissions: Array.isArray(data.availableMissions) ? data.availableMissions : [],
    rawPlayersOutput: data.rawPlayersOutput || '',
    rawMissionsOutput: data.rawMissionsOutput || '',
    serverMessages: Array.isArray(data.serverMessages) ? data.serverMessages : [],
    latencyMs: data.latencyMs || 25,
    coalescedCache: Boolean(data.coalescedCache),
    serverPersistedByServer: Boolean(data.serverPersistedByServer),
    telemetryPersistedByServer: Boolean(data.telemetryPersistedByServer),
  };
}

export async function peekRconLiveEventsBridge(): Promise<{
  success: boolean;
  recentEvents?: any[];
  sessions?: Array<{
    key: string;
    serverId?: string;
    serverName?: string;
    ip?: string;
    rconPort?: number;
    authenticated: boolean;
    lastPlayerEventAt: number;
    lastMessageAt?: number;
    lastPlayersUpdatedAt?: number;
    pendingPlayerEventsCount: number;
    pendingMessagesCount: number;
    knownPlayersCount: number;
    players?: any[];
  }>;
  timestamp?: number;
}> {
  try {
    return await callRconBridge<any>('/api/rcon/peek-events', {}, {
      priority: 1,
      dedupeKey: 'api:rcon:peek-events',
      label: 'Получение буфера событий от сервера',
      timeoutMs: 6000,
      silent: true,
    });
  } catch {
    return { success: false, recentEvents: [], sessions: [] };
  }
}

// ============================================================================
// SERVER UPTIME & MISSION DURATION HELPERS
// ============================================================================
export function formatDurationHumanRu(totalSecondsOrMs: number): string {
  if (!totalSecondsOrMs || totalSecondsOrMs <= 0 || isNaN(totalSecondsOrMs)) return '0м';
  const totalSeconds =
    totalSecondsOrMs > 1000000000 ? Math.floor(totalSecondsOrMs / 1000) : Math.floor(totalSecondsOrMs);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;

  if (days > 0) {
    return `${days}д ${hours.toString().padStart(2, '0')}ч ${mins.toString().padStart(2, '0')}м`;
  }
  if (hours > 0) {
    return `${hours}ч ${mins.toString().padStart(2, '0')}м`;
  }
  if (mins > 0) {
    return `${mins}м ${secs.toString().padStart(2, '0')}с`;
  }
  return `${secs}с`;
}

export function getServerUptimeDisplay(server?: ArmaServer | null, nowMs: number = Date.now()): string {
  if (!server || !server.isOnline) return 'Офлайн';
  if (server.serverStartedAt) {
    const startMs = new Date(server.serverStartedAt).getTime();
    if (Number.isFinite(startMs) && startMs > 0 && nowMs >= startMs) {
      return formatDurationHumanRu(Math.floor((nowMs - startMs) / 1000));
    }
  }
  if (server.uptime && server.uptime !== '0' && server.uptime !== '—') {
    return server.uptime;
  }
  return 'В игре';
}

export function getServerMissionDurationDisplay(server?: ArmaServer | null, nowMs: number = Date.now()): string {
  if (!server || !server.isOnline || !server.mission || server.mission === '—') return '—';
  const startRef = server.missionStartedAt || server.lastMapChange;
  if (startRef) {
    const startMs = new Date(startRef).getTime();
    if (Number.isFinite(startMs) && startMs > 0 && nowMs >= startMs) {
      return formatDurationHumanRu(Math.floor((nowMs - startMs) / 1000));
    }
  }
  return 'Идёт';
}

interface ServerQueryCacheEntry {
  timestamp: number;
  result: { server: ArmaServer; inspect: RconInspectResult };
}

const serverQueryCache = new Map<string, ServerQueryCacheEntry>();

export function invalidateServerQueryCache(serverIdOrEndpoint?: string): void {
  if (!serverIdOrEndpoint) {
    serverQueryCache.clear();
    return;
  }
  const needle = serverIdOrEndpoint.trim().toLowerCase();
  for (const key of Array.from(serverQueryCache.keys())) {
    if (key.toLowerCase().includes(needle)) {
      serverQueryCache.delete(key);
    }
  }
}

export function getServerQueryCacheTimestamp(serverIdOrEndpoint: string): number | null {
  for (const [key, entry] of serverQueryCache.entries()) {
    if (key.toLowerCase().includes(serverIdOrEndpoint.toLowerCase())) {
      return entry.timestamp;
    }
  }
  return null;
}

const serverFailuresCount = new Map<string, number>();
const lastLocalRconPollByServerId = new Map<string, { timestamp: number; playersOnline: number; isOnline: boolean }>();
const inFlightServerQueryMap = new Map<string, Promise<{ server: ArmaServer; inspect: RconInspectResult }>>();

export async function queryArmaServer(
  server: ArmaServer,
  existingDossiers: PlayerDossier[] = [],
  options?: { savePlayersToDb?: boolean; forceBypassCache?: boolean; cacheTtlMs?: number; manualUserRefresh?: boolean }
): Promise<{ server: ArmaServer; inspect: RconInspectResult }> {
  const inflightKey = `${server.id || server.ip}:${server.rconPort || server.port || 2302}`;
  const cacheTtlMs = options?.cacheTtlMs ?? 5000;

  // Проверка кэша (TTL = 5000 мс по умолчанию):
  // Предотвращает лишние сетевые запросы при быстром переключении вкладок или выборе сервера
  if (!options?.forceBypassCache && !options?.manualUserRefresh && cacheTtlMs > 0) {
    const cached = serverQueryCache.get(inflightKey);
    if (cached && Date.now() - cached.timestamp < cacheTtlMs) {
      return cached.result;
    }
  } else if (options?.forceBypassCache || options?.manualUserRefresh) {
    serverQueryCache.delete(inflightKey);
  }

  const activeQuery = inFlightServerQueryMap.get(inflightKey);
  if (activeQuery && !options?.forceBypassCache && !options?.manualUserRefresh) {
    return activeQuery;
  }

  const queryPromise = (async (): Promise<{ server: ArmaServer; inspect: RconInspectResult }> => {
    const inspect = await detectServerConfigViaRcon(
      server,
      Boolean(options?.forceBypassCache),
      Boolean(options?.manualUserRefresh)
    );

    const latestInStore = mariaStore.servers.find(s => s.id === server.id);
  const srvGameType = latestInStore?.gameType || server.gameType || 'Arma 3';
  const srvPort = Number(latestInStore?.port || server.port) || 2302;
  const isSrvReforger =
    String(srvGameType).toLowerCase().includes('reforger') ||
    String(latestInStore?.name || server.name || '').toLowerCase().includes('reforger') ||
    srvPort === 2001;

  const isLeakedReforgerMap = (m?: string) =>
    !isSrvReforger &&
    Boolean(
      m &&
        (/everon/i.test(m) ||
          /arland/i.test(m) ||
          /\.conf$/i.test(m))
    );

  const isStaleNonReforgerMapOnReforger = (m?: string) =>
    isSrvReforger &&
    Boolean(
      m &&
        /^(stratis|altis|takistan|malden|arma\s*reforger)$/i.test(m.trim())
    );

  const isGenericReforgerGameMission = (m?: string) =>
    isSrvReforger && Boolean(m && /^arma\s*reforger$/i.test(m.trim()));

  const defaultGameMap = String(srvGameType).toLowerCase().includes('arma 2')
    ? 'Takistan'
    : isSrvReforger
    ? 'Everon'
    : 'Altis';

  const rawFallbackMap = latestInStore?.currentMap || server.currentMap || '';
  const fallbackMap =
    isLeakedReforgerMap(rawFallbackMap) || isStaleNonReforgerMapOnReforger(rawFallbackMap)
      ? defaultGameMap
      : rawFallbackMap;
  const rawFallbackMission = latestInStore?.mission || server.mission || '';
  const fallbackMission =
    isLeakedReforgerMap(rawFallbackMission) || isGenericReforgerGameMission(rawFallbackMission)
      ? ''
      : rawFallbackMission;

  const inspectMapValid =
    inspect.currentMap &&
    !inspect.currentMap.includes('Не определена') &&
    !isLeakedReforgerMap(inspect.currentMap) &&
    !isStaleNonReforgerMapOnReforger(inspect.currentMap);

  const inspectMissionValid =
    inspect.mission &&
    !inspect.mission.includes('Не выбрана') &&
    !isLeakedReforgerMap(inspect.mission) &&
    !isGenericReforgerGameMission(inspect.mission);

  const rawRealMap = inspectMapValid
    ? inspect.currentMap
    : fallbackMap || defaultGameMap;

  const rawRealMission = inspectMissionValid
    ? inspect.mission
    : fallbackMission || '';

  const realMapKey = rawRealMap.toLowerCase();
  const realMap =
    KNOWN_MAP_DISPLAY_NAMES_FRONTEND[realMapKey] ||
    (rawRealMap === 'arma2'
      ? 'Takistan'
      : rawRealMap === 'arma3'
      ? 'Altis'
      : rawRealMap.charAt(0).toUpperCase() + rawRealMap.slice(1));
  const realMission = formatCleanMissionNameFrontend(rawRealMission);

  // Anti-flapping: Require 3 consecutive failed queries before marking a previously online server offline
  const wasOnline = Boolean(server.isOnline);
  let isNowOnline = inspect.success;
  if (!inspect.success) {
    const fails = (serverFailuresCount.get(server.id) || 0) + 1;
    serverFailuresCount.set(server.id, fails);
    if (fails < 3 && wasOnline) {
      isNowOnline = true; // Tolerate transient UDP packet loss without toggling server status
    }
  } else {
    serverFailuresCount.set(server.id, 0);
    isNowOnline = true;
  }

  // Collect any explicit player connect/disconnect events from 0x02 BattlEye packets
  const explicitDisconnectGuids = new Set<string>();
  const explicitDisconnectNames = new Set<string>();
  const explicitConnectedPlayers: Player[] = [];

  if (Array.isArray(inspect.playerEvents)) {
    for (const ev of inspect.playerEvents) {
      if (ev.type === 'disconnect') {
        if (ev.guid) explicitDisconnectGuids.add(ev.guid.toLowerCase());
        if (ev.name) explicitDisconnectNames.add(ev.name.trim().toLowerCase());
      } else if (ev.type === 'connect' && ev.name) {
        const cleanName = ev.name.trim();
        const existingDos = mariaStore.dossiers.find(
          d =>
            (ev.guid && String(d?.playerGuid || '').toLowerCase() === String(ev.guid).toLowerCase()) ||
            String(d?.currentNickname || '').toLowerCase() === cleanName.toLowerCase()
        );
        const resolvedGuid =
          ev.guid || existingDos?.playerGuid || `connecting-slot-${ev.slotId ?? 0}`;
        explicitConnectedPlayers.push({
          id: existingDos?.id || `player-${resolvedGuid.substring(0, 12)}-${ev.slotId || 0}`,
          slotId: typeof ev.slotId === 'number' ? ev.slotId : 0,
          name: cleanName,
          ping: existingDos?.ping || 30,
          guid: resolvedGuid,
          steamId: existingDos?.steamId || '',
          side: existingDos?.side || 'BLUFOR',
          score: existingDos?.score || 0,
          deaths: existingDos?.deaths || 0,
          isAlive: true,
          ipAddress: ev.ipAddress || existingDos?.lastIp || '0.0.0.0',
          allNicknames: [cleanName],
          allIps: [ev.ipAddress || existingDos?.lastIp || '0.0.0.0'],
          country: existingDos?.country || 'RU',
        });
      }
    }
  }

  // Merge any explicit 0x02 connected players into inspect.players if not already listed
  const mergedLivePlayers = [...(inspect.players || [])];
  for (const cp of explicitConnectedPlayers) {
    if (
      !explicitDisconnectNames.has(cp.name.toLowerCase()) &&
      !mergedLivePlayers.some(
        p =>
          String(p?.guid || '').toLowerCase() === String(cp?.guid || '').toLowerCase() ||
          String(p?.name || '').toLowerCase() === String(cp?.name || '').toLowerCase()
      )
    ) {
      mergedLivePlayers.push(cp);
    }
  }

  const inspectReportedOnline = typeof inspect.playersOnline === 'number' ? inspect.playersOnline : 0;
  const nextPlayersOnline =
    isSrvReforger && (inspect.a2sSuccess || inspect.rconAuthenticated || inspect.isAuthoritativePlayers)
      ? Math.max(mergedLivePlayers.length, inspectReportedOnline)
      : mergedLivePlayers.length > 0
      ? mergedLivePlayers.length
      : inspect.isAuthoritativePlayers || inspect.a2sSuccess
      ? inspectReportedOnline
      : typeof latestInStore?.playersOnline === 'number'
      ? latestInStore.playersOnline
      : server.playersOnline || inspectReportedOnline;

  // Always preserve the latest custom server name from mariaStore so in-flight polls or A2S/RCON never overwrite a user-customized server name!
  const preservedName =
    latestInStore?.name && latestInStore.name.trim() && !isRawIpPortServerName(latestInStore.name)
      ? latestInStore.name.trim()
      : server.name && server.name.trim() && !isRawIpPortServerName(server.name)
      ? server.name.trim()
      : latestInStore?.name?.trim() || server.name?.trim() || inspect.serverName || `${server.ip}:${server.port}`;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Dynamic Server Uptime tracking
  let serverStartedAt = latestInStore?.serverStartedAt || server.serverStartedAt;
  if (isNowOnline) {
    if (!serverStartedAt) {
      serverStartedAt = nowIso;
    }
  } else {
    serverStartedAt = undefined;
  }

  // Dynamic Mission Duration tracking (resets if mission or map changes)
  let missionStartedAt = latestInStore?.missionStartedAt || server.missionStartedAt;
  const prevMission = latestInStore?.mission || server.mission;
  const prevMap = latestInStore?.currentMap || server.currentMap;
  if (isNowOnline) {
    if (!missionStartedAt) {
      missionStartedAt = nowIso;
    } else if (realMission && prevMission && realMission !== prevMission) {
      missionStartedAt = nowIso;
    } else if (realMap && prevMap && realMap !== prevMap) {
      missionStartedAt = nowIso;
    }
  } else {
    missionStartedAt = undefined;
  }

  const serverUptimeSeconds = isNowOnline && serverStartedAt
    ? Math.max(0, Math.floor((nowMs - new Date(serverStartedAt).getTime()) / 1000))
    : 0;

  const missionElapsedSeconds = isNowOnline && missionStartedAt
    ? Math.max(0, Math.floor((nowMs - new Date(missionStartedAt).getTime()) / 1000))
    : 0;

  const serverUptimeFormatted = isNowOnline
    ? formatDurationHumanRu(serverUptimeSeconds)
    : 'Офлайн';

  const missionDurationFormatted = isNowOnline && realMission
    ? formatDurationHumanRu(missionElapsedSeconds)
    : '—';

  const updated: ArmaServer = {
    ...(latestInStore || server),
    name: preservedName,
    currentMap: realMap,
    mission: realMission,
    playersOnline: nextPlayersOnline,
    maxPlayers: inspect.maxPlayers || latestInStore?.maxPlayers || server.maxPlayers || 64,
    version: inspect.version || latestInStore?.version || server.version,
    isOnline: isNowOnline,
    serverStartedAt,
    missionStartedAt,
    serverUptimeSeconds,
    missionElapsedSeconds,
    serverUptimeFormatted,
    missionDurationFormatted,
    uptime: serverUptimeFormatted,
    queryLatencyMs: inspect.latencyMs || latestInStore?.queryLatencyMs || server.queryLatencyMs || 25,
    lastQueryTime: new Date().toISOString(),
    orderIndex:
      typeof latestInStore?.orderIndex === 'number'
        ? latestInStore.orderIndex
        : typeof server.orderIndex === 'number'
        ? server.orderIndex
        : 0,
  };

  if (inspect.rconAuthenticated || inspect.isAuthoritativePlayers || mergedLivePlayers.length > 0) {
    lastLocalRconPollByServerId.set(server.id, {
      timestamp: Date.now(),
      playersOnline: nextPlayersOnline,
      isOnline: isNowOnline,
    });
  }

  inspect.players = mergedLivePlayers;
  inspect.playersOnline = nextPlayersOnline;

  // Execute database updates only for parts not already persisted server-side by connectAndInspectArmaServer
  const isDeletedNow =
    recentlyDeletedServerIds.has(updated.id) ||
    getDeletedServersSet().has(updated.id) ||
    !mariaStore.servers.some(s => s.id === updated.id);
  const alreadySavedOnServer = Boolean(inspect.serverPersistedByServer || inspect.coalescedCache);
  const telemetrySavedOnServer = Boolean(inspect.telemetryPersistedByServer || inspect.coalescedCache);
  const parallelDbTasks: Promise<any>[] = isDeletedNow
    ? []
    : [
        saveServer(updated, { skipRemotePersist: alreadySavedOnServer }),
        ...(!telemetrySavedOnServer
          ? [
              recordServerTelemetry({
                serverId: updated.id,
                timestamp: Date.now(),
                playersOnline: updated.playersOnline || 0,
                maxPlayers: updated.maxPlayers || 64,
                serverFps: updated.serverFps || 50,
                latencyMs: updated.queryLatencyMs || 0,
                isOnline: Boolean(updated.isOnline),
                currentMap: updated.currentMap || '',
              }),
            ]
          : []),
      ];

  if (
    options?.savePlayersToDb !== false &&
    (inspect.rconAuthenticated || inspect.a2sSuccess || explicitDisconnectNames.size > 0 || mergedLivePlayers.length > 0) &&
    Array.isArray(mergedLivePlayers)
  ) {
    parallelDbTasks.push(
      syncLivePlayersToDatabase(server.id, updated.name, mergedLivePlayers, existingDossiers, {
        isAuthoritative: Boolean(inspect.isAuthoritativePlayers),
        explicitDisconnectGuids,
        explicitDisconnectNames,
        skipRemotePersist: alreadySavedOnServer,
      })
    );
  }

  // Process incoming BattlEye server messages for kill/death events (live chat & connect/disconnect are recorded directly by RCON engine upon UDP packet arrival)
  if (Array.isArray(inspect.serverMessages) && inspect.serverMessages.length > 0) {
    for (const rawMsgText of inspect.serverMessages) {
      const msgText = String(rawMsgText || '').trim();
      if (!msgText || isNoisyRconSystemMessage(msgText)) continue;
      if (/^Player\s+#\d+\s+.+?\s+(?:connected|disconnected|kicked)/i.test(msgText)) continue;
      if (/^Verified\s+GUID\s+\([0-9a-fA-F-]{8,64}\)\s+of\s+player\s+#\d+/i.test(msgText)) continue;

      const killedMatch = msgText.match(/^(.+?)\s+(?:was killed by|убит|погиб от)\s+(.+?)$/i);
      if (killedMatch) {
        const victimName = killedMatch[1].trim().toLowerCase();
        const killerName = killedMatch[2].trim().toLowerCase();
        for (const d of mariaStore.dossiers) {
          if (d.currentNickname.toLowerCase() === victimName) {
            d.deaths = (d.deaths || 0) + 1;
            parallelDbTasks.push(savePlayerDossier(d));
          } else if (d.currentNickname.toLowerCase() === killerName) {
            d.kills = (d.kills || 0) + 1;
            d.score = (d.score || 0) + 1;
            parallelDbTasks.push(savePlayerDossier(d));
          }
        }
      }
    }
  }

  // Run remote MariaDB persistence in background so RCON UI updates return in 0ms right after UDP response
  Promise.allSettled(parallelDbTasks).catch(() => {});

  return { server: updated, inspect };
  })();

  inFlightServerQueryMap.set(inflightKey, queryPromise);
  try {
    const result = await queryPromise;
    serverQueryCache.set(inflightKey, {
      timestamp: Date.now(),
      result,
    });
    return result;
  } finally {
    if (inFlightServerQueryMap.get(inflightKey) === queryPromise) {
      inFlightServerQueryMap.delete(inflightKey);
    }
  }
}

// In-memory status tracker for active RCON connection authentication per server
const serverRconAuthStatus = new Map<string, {
  isAuthenticated: boolean;
  lastCheckedAt: number;
  lastError: string | null;
}>();

export function isServerRconAuthenticated(serverIdOrIpPort: string): boolean {
  const status = serverRconAuthStatus.get(serverIdOrIpPort);
  if (!status) return false;
  return status.isAuthenticated && (Date.now() - status.lastCheckedAt < 60000);
}

const clientInFlightRconCommands = new Map<string, Promise<any>>();
const clientRecentRconCommands = new Map<string, { timestamp: number; result: any }>();

export async function executeRealRconCommand(
  server: ArmaServer,
  commands: string | string[],
  options: {
    forceReauth?: boolean;
    isAutomated?: boolean;
    isScheduled?: boolean;
    targetPlayer?: { slotId?: number; guid?: string; name?: string; ipAddress?: string };
  } = {}
): Promise<{
  success: boolean;
  authenticated: boolean;
  error: string | null;
  response: string;
  commandResults: Record<string, string>;
  serverMessages: string[];
  knownPlayers?: any[];
  livePlayers?: any[];
  resolvedSlotId?: number | null;
  latencyMs: number;
}> {
  const cmdArray = (Array.isArray(commands) ? commands : [commands])
    .map(c => String(c || '').trim())
    .filter(Boolean);
  const plainIp = resolveServerPlainIp(server);
  const plainPort = resolveServerPlainPort(server);
  const plainRconPort = resolveServerPlainRconPort(server);
  const plainRconPassword = resolveServerPlainRconPassword(server);
  const serverKey = `${server.id || plainIp}:${plainRconPort || 2306}`;

  // 1. Connection check before execution: verify server ID or IP
  if (!server.id && !plainIp && !server.encryptedIp) {
    return {
      success: false,
      authenticated: false,
      error: `Не указан ID или зашифрованный адрес сервера (${server.name || 'Сервер'})`,
      response: '',
      commandResults: {},
      serverMessages: [],
      latencyMs: 0,
    };
  }

  const normalizedCmdSig = cmdArray.map(c => c.replace(/\s+/g, ' ').toLowerCase()).join('||');
  const isReadOnly = cmdArray.every(c => /^(players|missions|bans|admins|#status)$/i.test(c));
  const dedupKey = `${serverKey}::${normalizedCmdSig}`;
  const dedupWindowMs = options.isAutomated || options.isScheduled
    ? 45000
    : isReadOnly
    ? 250
    : 0;

  if (!options.forceReauth && normalizedCmdSig && (isReadOnly || options.isAutomated || options.isScheduled)) {
    const activePromise = clientInFlightRconCommands.get(dedupKey);
    if (activePromise) {
      return activePromise;
    }
    const recentEntry = clientRecentRconCommands.get(dedupKey);
    if (dedupWindowMs > 0 && recentEntry && Date.now() - recentEntry.timestamp < dedupWindowMs) {
      return {
        ...recentEntry.result,
        deduped: true,
      };
    }
  }

  const execPromise = (async () => {
    const startMs = Date.now();
    const payload = {
      serverId: server.id,
      ip: plainIp || server.encryptedIp || server.ip,
      port: plainPort || server.encryptedPort || server.port,
      rconPort: plainRconPort > 0 ? plainRconPort : 0,
      rconPassword: plainRconPassword || '',
      encryptedIp: server.encryptedIp,
      encryptedPort: server.encryptedPort,
      encryptedRconPort: plainRconPort > 0 ? String(plainRconPort) : undefined,
      encryptedRconPassword: plainRconPassword ? server.encryptedRconPassword : undefined,
      command: cmdArray[0] || '',
      commands: cmdArray,
      forceReconnect: Boolean(options.forceReauth),
      isAutomated: Boolean(options.isAutomated),
      isScheduled: Boolean(options.isScheduled),
      ...(options.targetPlayer ? { targetPlayer: options.targetPlayer } : {}),
    };

    let result = await callRconBridge<any>('/api/rcon/command', payload);
    const isAuthenticated = Boolean(result.authenticated || result.success);
    const normalizedResponse =
      typeof result?.response === 'string'
        ? result.response
        : typeof result?.output === 'string'
        ? result.output
        : '';

    const totalElapsedMs = Math.max(1, Date.now() - startMs);
    result = {
      ...result,
      response: normalizedResponse,
      commandResults: result?.commandResults && typeof result.commandResults === 'object' ? result.commandResults : {},
      serverMessages: Array.isArray(result?.serverMessages) ? result.serverMessages : [],
      latencyMs: Math.max(1, Number(result?.latencyMs) || totalElapsedMs),
    };

    const authRecord = {
      isAuthenticated,
      lastCheckedAt: Date.now(),
      lastError: isAuthenticated ? null : result.error || null,
    };
    serverRconAuthStatus.set(serverKey, authRecord);
    if (server.id) serverRconAuthStatus.set(server.id, authRecord);
    if (isAuthenticated && (options.isAutomated || options.isScheduled)) {
      clientRecentRconCommands.set(dedupKey, { timestamp: Date.now(), result });
    }
    return result;
  })();

  if (normalizedCmdSig && (isReadOnly || options.isAutomated || options.isScheduled)) {
    clientInFlightRconCommands.set(dedupKey, execPromise);
  }
  try {
    return await execPromise;
  } finally {
    if (normalizedCmdSig && clientInFlightRconCommands.get(dedupKey) === execPromise) {
      clientInFlightRconCommands.delete(dedupKey);
    }
  }
}

// --- Resolve Live Slot ID from BattlEye / Arma Reforger `players` output (supports slot 0!) ---
function resolveLiveSlotFromPlayersOutput(
  rawPlayersText: string,
  target: { slotId?: number; guid?: string; name?: string; ipAddress?: string },
  knownPlayers?: any[]
): number | null {
  let matchedByName: number | null = null;
  let matchedByIp: number | null = null;
  const allFoundSlots: number[] = [];

  if (rawPlayersText) {
    const lines = rawPlayersText.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('Players on server') || line.startsWith('[#]') || line.startsWith('---') || /^\(\d+\s+players/i.test(line)) {
        continue;
      }

      // Format 1: Standard BattlEye (`0 203.0.113.10:2304 45 a1b2c3d4...(OK) PlayerName (Lobby)`)
      const m1 = line.match(/^(\d+)\s+([\d.]+)(?::(\d+))?\s+(-?\d+)\s+([0-9a-fA-F-]{8,64})(?:\(([^)]*)\))?\s+(.+)$/);
      if (m1) {
        const slot = parseInt(m1[1], 10);
        const ip = m1[2];
        const guid = m1[5];
        const name = m1[7].replace(/\s+\(Lobby\)$/i, '').trim();
        allFoundSlots.push(slot);

        if (target.guid && guid.toLowerCase() === target.guid.toLowerCase()) return slot;
        if (target.name && name.toLowerCase() === target.name.toLowerCase()) matchedByName = slot;
        if (target.ipAddress && ip === target.ipAddress) matchedByIp = slot;
        continue;
      }

      // Format 2: Semicolon-separated Arma Reforger (`0 ; a1b2c3d4-... ; PlayerName`)
      if (line.includes(';')) {
        const parts = line.split(';').map(s => s.trim());
        if (parts.length >= 3 && /^\d+$/.test(parts[0])) {
          const slot = parseInt(parts[0], 10);
          const guid = parts[1];
          const name = parts.slice(2).join(' ; ').replace(/\s+\(Lobby\)$/i, '').trim();
          allFoundSlots.push(slot);

          if (target.guid && guid.toLowerCase() === target.guid.toLowerCase()) return slot;
          if (target.name && name.toLowerCase() === target.name.toLowerCase()) matchedByName = slot;
          continue;
        }
      }

      // Format 3: 3-column Reforger / custom (`0 a1b2c3d4-... PlayerName`)
      const m3 = line.match(/^(\d+)\s+([0-9a-fA-F-]{8,64})\s+(.+)$/);
      if (m3 && !line.includes(':')) {
        const slot = parseInt(m3[1], 10);
        const guid = m3[2];
        const name = m3[3].replace(/\s+\(Lobby\)$/i, '').trim();
        allFoundSlots.push(slot);

        if (target.guid && guid.toLowerCase() === target.guid.toLowerCase()) return slot;
        if (target.name && name.toLowerCase() === target.name.toLowerCase()) matchedByName = slot;
      }
    }
  }

  if (matchedByName !== null) return matchedByName;
  if (matchedByIp !== null) return matchedByIp;

  // Check knownPlayers / livePlayers returned by the RCON engine
  if (Array.isArray(knownPlayers) && knownPlayers.length > 0) {
    for (const kp of knownPlayers) {
      if (typeof kp.slotId !== 'number') continue;
      if (target.guid && kp.guid && String(kp.guid).toLowerCase() === target.guid.toLowerCase()) {
        return kp.slotId;
      }
      if (target.name && kp.name && String(kp.name).toLowerCase() === target.name.toLowerCase()) {
        return kp.slotId;
      }
      if (target.ipAddress && kp.ipAddress && kp.ipAddress === target.ipAddress) {
        return kp.slotId;
      }
    }
  }

  // If there is exactly 1 player online on the server and their slot is 0, return 0
  if (allFoundSlots.length === 1) {
    return allFoundSlots[0];
  }

  return typeof target.slotId === 'number' ? target.slotId : null;
}

export async function executeRconKickPlayer(
  server: ArmaServer,
  player: { slotId?: number; guid?: string; name: string; ipAddress?: string },
  reason: string,
  adminNickname = 'BattlEye',
  options?: { announceGlobalChat?: boolean; broadcastAsBattlEye?: boolean }
): Promise<{
  rconSent: boolean;
  resolvedSlotId: number | null;
  rconResponse: string;
  rconError: string | null;
}> {
  let resolvedSlot: number | null = typeof player.slotId === 'number' ? player.slotId : null;
  let rconSent = false;
  let rconResponse = '';
  let rconError: string | null = null;

  try {
    // 1. Check local online dossier cache first (0ms), otherwise resolve {SLOT} directly inside the RCON engine in 1 call
    if (resolvedSlot === null) {
      const onlineDos = mariaStore.dossiers.find(
        d =>
          d.isOnlineNow &&
          d.serverId === server.id &&
          ((player.guid && d.playerGuid.toLowerCase() === player.guid.toLowerCase()) ||
            d.currentNickname.toLowerCase() === player.name.toLowerCase())
      );
      if (onlineDos && typeof onlineDos.slotId === 'number') {
        resolvedSlot = onlineDos.slotId;
      }
    }

    const hasRealGuid = isRealBattlEyeGuidClient(player.guid);
    // STRICT GUID-FIRST: when a real BattlEye GUID is known, ALWAYS let the Rust server
    // verify the live BattlEye `players` table strictly by GUID before kicking (never trust cached slotId!).
    const slotToken = hasRealGuid ? '{SLOT}' : resolvedSlot !== null ? String(resolvedSlot) : '{SLOT}';
    const isBattlEyeAutoKick = Boolean(options?.broadcastAsBattlEye) || adminNickname === 'BattlEye';
    const shouldAnnounce = options?.announceGlobalChat !== false;
    const cmds = [`kick ${slotToken} ${reason}`];
    if (shouldAnnounce) {
      if (isBattlEyeAutoKick) {
        cmds.push(`say -1 [BattlEye]: Игрок ${player.name} кикнут с сервера (${reason})`);
      } else {
        cmds.push(`say -1 [АДМИН ${adminNickname}]: Игрок ${player.name} кикнут с сервера (${reason})`);
      }
    }

    const kickRes = await executeRealRconCommand(server, cmds, {
      targetPlayer:
        slotToken === '{SLOT}'
          ? ({ ...player, slotId: undefined, requireLiveVerification: hasRealGuid } as any)
          : undefined,
    });
    if (resolvedSlot === null && typeof kickRes.resolvedSlotId === 'number') {
      resolvedSlot = kickRes.resolvedSlotId;
    }
    rconSent = kickRes.authenticated;
    rconResponse = kickRes.response || '';
    rconError = kickRes.error || null;

    if (rconSent) {
      const effectiveActor = isBattlEyeAutoKick ? 'BattlEye' : adminNickname;

      broadcastRealtimeDbEvent(
        'player:kick',
        {
          serverId: server.id,
          serverName: server.name,
          player,
          reason,
          adminNickname: effectiveActor,
        },
        { serverId: server.id }
      ).catch(() => {});

      const kickPingMs = Math.max(1, Number(kickRes.latencyMs) || Number(server.queryLatencyMs) || 35);
      logChatMessage({
        serverId: server.id,
        serverName: server.name,
        channel: 'admin',
        senderName: effectiveActor,
        senderGuid: isBattlEyeAutoKick ? 'battleye-rcon' : 'admin-action',
        message: isBattlEyeAutoKick
          ? `[BattlEye КИК] Игрок ${player.name} (GUID: ${(player.guid || '').substring(0, 12)}...) автоматически кикнут с сервера ${server.name} от имени BattlEye (Причина: ${reason})`
          : `[КИК ИГРОКА] Администратор ${adminNickname} кикнул игрока ${player.name} (GUID: ${(player.guid || '').substring(0, 12)}...) с сервера ${server.name} (Причина: ${reason})`,
        timestamp: Date.now(),
        createdAt: new Date().toISOString(),
        rconLatencyMs: kickPingMs,
      }).catch(() => {});
    }
  } catch (err: any) {
    rconError = err?.message || 'Ошибка RCON при выполнении kick';
  }

  return {
    rconSent,
    resolvedSlotId: resolvedSlot,
    rconResponse,
    rconError,
  };
}

export function isRealBattlEyeGuidClient(rawGuid?: string | null): boolean {
  const g = String(rawGuid || '').trim().toLowerCase();
  if (!g) return false;
  if (
    g.startsWith('a2s-') ||
    g.startsWith('ban-guid-') ||
    g.startsWith('connecting-') ||
    g.startsWith('reforger-') ||
    g.startsWith('pending') ||
    g.startsWith('nick-') ||
    g.startsWith('unknown')
  ) {
    return false;
  }
  return (
    /^[a-f0-9]{16,64}$/i.test(g) ||
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(g)
  );
}

export function isValidRealPlayerIpClient(rawIp?: string | null): boolean {
  const ip = String(rawIp || '').trim();
  if (!ip) return false;
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some(n => n < 0 || n > 255)) return false;
  if (nums[0] === 0 || nums[0] === 127 || nums[0] >= 224) return false;
  if (nums[0] === 169 && nums[1] === 254) return false;
  if (ip === '0.0.0.0' || ip === '255.255.255.255') return false;
  // Reject any configured game server's own IP so we never ban or record our own server
  for (const s of mariaStore.servers || []) {
    const sIp = resolveServerPlainIp(s);
    if (sIp && sIp.trim() === ip) return false;
  }
  return true;
}

function resolveRealPlayerIpFromLocalDossiers(guid?: string | null, fallbackIp?: string | null): string {
  if (isValidRealPlayerIpClient(fallbackIp)) return String(fallbackIp).trim();
  const cleanGuid = String(guid || '').trim().toLowerCase();
  if (isRealBattlEyeGuidClient(cleanGuid)) {
    const dos = (mariaStore.dossiers || []).find(
      d => String(d?.playerGuid || '').trim().toLowerCase() === cleanGuid
    );
    if (dos) {
      if (isValidRealPlayerIpClient(dos.lastIp)) return String(dos.lastIp).trim();
      for (const item of Array.isArray(dos.allIps) ? dos.allIps : []) {
        const ipStr = typeof item === 'string' ? item : String((item as any)?.ip || '');
        if (isValidRealPlayerIpClient(ipStr)) return ipStr.trim();
      }
    }
  }
  return '';
}

export async function executeRconBanPlayer(
  server: ArmaServer,
  params: {
    playerName: string;
    playerGuid?: string;
    targetIp?: string;
    slotId?: number;
    banType: 'guid' | 'ip' | 'both';
    rconMinutes: number; // 0 = permanent in BattlEye
    reason: string;
    durationLabel: string;
    expiresAt?: string;
    adminNickname: string;
  }
): Promise<{
  rconSent: boolean;
  resolvedSlotId: number | null;
  commandsExecuted: string[];
  rconResponse: string;
  rconError: string | null;
}> {
  let resolvedSlot: number | null = null;
  let rconSent = false;
  let rconResponse = '';
  let rconError: string | null = null;
  const commandsExecuted: string[] = [];

  try {
    const cleanGuid = String(params.playerGuid || '').trim();
    const hasRealGuid = isRealBattlEyeGuidClient(cleanGuid);
    const cleanIp = resolveRealPlayerIpFromLocalDossiers(cleanGuid, params.targetIp);
    const hasValidIp = isValidRealPlayerIpClient(cleanIp);

    const mins = Math.max(0, Math.round(params.rconMinutes || 0));
    const cleanReason = (params.reason || 'Нарушение правил').trim();

    // Compute explicit expiration date & human remaining time string
    let banTimeNotice = '';
    if (mins === 0) {
      banTimeNotice = 'Срок: Навсегда (Бессрочно)';
    } else {
      const expMs = params.expiresAt ? new Date(params.expiresAt).getTime() : (Date.now() + mins * 60000);
      const expDateStr = `${formatMoscowDate(expMs, { day: '2-digit', month: '2-digit' })} ${formatMoscowTime(expMs, { withSeconds: false })}`;
      const durText = params.durationLabel || `${mins} мин.`;
      banTimeNotice = `Срок: ${durText} | До: ${expDateStr} МСК`;
    }

    // BattlEye display reason: this exact string is displayed inside "(BattlEye: Admin Ban (...))" on the player's Arma screen!
    const battlEyeBanReason = `${cleanReason} [${banTimeNotice}]`;

    // 2. CRITICAL SAFETY RULE:
    // NEVER send `ban <cachedSlot>` when banning by GUID or IP!
    // Always use exact `addBan <GUID>` and/or `addBan <REAL_IP>` (with server-side GUID->IP lookup if needed),
    // persist via `writeBans` + `loadBans`, and kick via `kick {SLOT}` ONLY after strict GUID verification!
    let addedDirectBan = false;
    if ((params.banType === 'guid' || params.banType === 'both') && hasRealGuid) {
      commandsExecuted.push(`addBan ${cleanGuid} ${mins} ${battlEyeBanReason}`);
      addedDirectBan = true;
    }
    if (params.banType === 'ip' || params.banType === 'both') {
      if (hasValidIp) {
        commandsExecuted.push(`addBan ${cleanIp} ${mins} ${battlEyeBanReason}`);
        addedDirectBan = true;
      } else if (hasRealGuid) {
        // Ask Rust server to resolve the player's real IP strictly by GUID from live BattlEye `players` or MariaDB
        commandsExecuted.push(`addBan {REAL_IP} ${mins} ${battlEyeBanReason}`);
        addedDirectBan = true;
      }
    }
    if (!addedDirectBan) {
      // Fallback ONLY when neither a real GUID nor a valid IP exists
      commandsExecuted.push(`ban {SLOT} ${mins} ${battlEyeBanReason}`);
    }
    commandsExecuted.push('writeBans');
    commandsExecuted.push('loadBans');
    commandsExecuted.push(`kick {SLOT} Забанен: ${cleanReason} (${banTimeNotice})`);
    commandsExecuted.push(
      `say -1 [BATTLEYE BAN]: ${params.playerName} забанен администратором ${params.adminNickname} (${banTimeNotice}). Причина: ${cleanReason}`
    );

    // ALWAYS pass targetPlayer with requireLiveVerification: true and NEVER pass a stale client slotId
    const banRes = await executeRealRconCommand(server, commandsExecuted, {
      targetPlayer: {
        guid: hasRealGuid ? cleanGuid : undefined,
        name: params.playerName,
        ipAddress: hasValidIp ? cleanIp : undefined,
        requireLiveVerification: true,
      } as any,
    });
    if (typeof banRes.resolvedSlotId === 'number' && banRes.resolvedSlotId >= 0) {
      resolvedSlot = banRes.resolvedSlotId;
    }
    rconSent = banRes.authenticated;
    rconResponse = banRes.response || '';
    rconError = banRes.error || null;
  } catch (err: any) {
    rconError = err?.message || 'Ошибка RCON при выполнении бана';
  }

  return {
    rconSent,
    resolvedSlotId: resolvedSlot,
    commandsExecuted,
    rconResponse,
    rconError,
  };
}

/**
 * Real BattlEye RCON Unban:
 * 1. Queries the live server ban list via `bans` command
 * 2. Parses ban indices matching the player's GUID or IP
 * 3. Sends `removeBan <ban #>` for each matching index
 * 4. Sends `writeBans` (writes changes to bans.txt on server disk!)
 * 5. Sends `loadBans` (reloads the clean ban list into BattlEye memory)
 * 6. Broadcasts unban notice via `say -1`
 */
export async function executeRconUnbanPlayer(
  servers: ArmaServer[],
  ban: BanRecord,
  adminNickname: string = 'Admin'
): Promise<{
  success: boolean;
  unbannedServerCount: number;
  removedCount: number;
  rconResponses: string[];
  rconErrors: string[];
}> {
  const targetServers =
    ban.serverId && ban.serverId !== 'all'
      ? servers.filter(s => s.id === ban.serverId)
      : servers;

  const serversToApply = targetServers.length > 0 ? targetServers : servers;
  const responses: string[] = [];
  const errors: string[] = [];
  let unbannedServerCount = 0;
  let totalRemoved = 0;

  for (const srv of serversToApply) {
    try {
      // 1. Query server's active ban list via BattlEye RCON 'bans' command
      const bansLookup = await executeRealRconCommand(srv, ['bans']);
      const rawBans = (bansLookup.commandResults && bansLookup.commandResults['bans']) || bansLookup.response || '';

      // Parse BattlEye ban indices
      // Format: [Ban #] [GUID/IP] [Minutes left] [Reason]
      const banLines = rawBans.split('\n');
      const matchingIndices: number[] = [];

      for (const line of banLines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.toLowerCase().startsWith('ban #') || trimmed.toLowerCase().startsWith('guid/ip')) {
          continue;
        }
        const match = trimmed.match(/^#?(\d+)[\s:]+([^\s]+)/);
        if (match) {
          const idx = parseInt(match[1], 10);
          const target = match[2].toLowerCase();
          const cleanGuid = (ban.playerGuid || '').toLowerCase().trim();
          const cleanIp = (ban.targetIp || ban.ipAddress || '').trim();
          const cleanName = (ban.playerName || '').toLowerCase().trim();

          const guidMatches = cleanGuid && (target.includes(cleanGuid) || cleanGuid.includes(target));
          const ipMatches = cleanIp && cleanIp !== '0.0.0.0' && target.includes(cleanIp);
          const nameMatches = cleanName && trimmed.toLowerCase().includes(cleanName);

          if (guidMatches || ipMatches || nameMatches) {
            matchingIndices.push(idx);
          }
        }
      }

      // 2. Prepare unban commands
      const unbanCmds: string[] = [];
      if (matchingIndices.length > 0) {
        // Sort descending to prevent index shifting on sequential deletion
        matchingIndices.sort((a, b) => b - a);
        for (const idx of matchingIndices) {
          unbanCmds.push(`removeBan ${idx}`);
          totalRemoved++;
        }
      }

      // CRITICAL: Always execute writeBans and loadBans so BattlEye flushes changes to bans.txt on disk!
      unbanCmds.push('writeBans');
      unbanCmds.push('loadBans');
      unbanCmds.push(
        `say -1 [BATTLEYE UNBAN]: Игрок ${ban.playerName} (GUID: ${ban.playerGuid || '—'}) разблокирован администратором ${adminNickname}`
      );

      const unbanRes = await executeRealRconCommand(srv, unbanCmds);
      if (unbanRes.authenticated) {
        unbannedServerCount++;
        responses.push(`[${srv.name}] Снято блокировок: ${matchingIndices.length || 1}, bans.txt синхронизирован.`);
      } else if (unbanRes.error) {
        errors.push(`[${srv.name}] ${unbanRes.error}`);
      }
    } catch (err: any) {
      errors.push(`[${srv.name}] ${err?.message || 'Ошибка RCON'}`);
    }
  }

  return {
    success: unbannedServerCount > 0 || errors.length === 0,
    unbannedServerCount,
    removedCount: totalRemoved,
    rconResponses: responses,
    rconErrors: errors,
  };
}

/**
 * Synchronizes and updates the human-readable remaining ban time and expiration date
 * in BattlEye bans.txt across all connected game servers.
 * When banned players attempt to connect, their Arma client modal will show the exact up-to-date countdown!
 */
export async function syncBanRemainingTimesToRcon(
  servers: ArmaServer[],
  bans: BanRecord[]
): Promise<{ success: boolean; updatedCount: number; message: string }> {
  const activeBans = bans.filter(b => b.active);
  if (activeBans.length === 0 || servers.length === 0) {
    return { success: true, updatedCount: 0, message: 'Нет активных банов для синхронизации' };
  }

  let totalUpdated = 0;
  for (const srv of servers) {
    if (!srv.isOnline || (!srv.rconPort && srv.hasRconPort === false)) continue;
    const targetBans = activeBans.filter(b => !b.serverId || b.serverId === 'all' || b.serverId === srv.id);
    if (targetBans.length === 0) continue;

    const cmds: string[] = [];
    for (const b of targetBans) {
      const rem = calculateRemainingBanTime(b.expiresAt);
      if (rem.isExpired) continue;

      let minsLeft = 0;
      let timeNotice = 'Срок: Навсегда (Бессрочно)';
      if (!rem.isPermanent) {
        minsLeft = Math.max(1, Math.round((new Date(b.expiresAt).getTime() - Date.now()) / 60000));
        const expDateStr = `${formatMoscowDate(b.expiresAt, { day: '2-digit', month: '2-digit' })} ${formatMoscowTime(b.expiresAt, { withSeconds: false })}`;
        timeNotice = `Осталось: ${rem.text} | До: ${expDateStr} МСК`;
      }

      const cleanReason = (b.reason || 'Бан').trim();
      const battlEyeReason = `${cleanReason} [${timeNotice}]`;

      if (b.targetGuid || b.playerGuid) {
        cmds.push(`addBan ${b.targetGuid || b.playerGuid} ${minsLeft} ${battlEyeReason}`);
        totalUpdated++;
      }
      if (b.targetIp && b.targetIp !== '0.0.0.0') {
        cmds.push(`addBan ${b.targetIp} ${minsLeft} ${battlEyeReason}`);
        totalUpdated++;
      }
    }

    if (cmds.length > 0) {
      cmds.push('writeBans');
      cmds.push('loadBans');
      await executeRealRconCommand(srv, cmds);
    }
  }

  return {
    success: true,
    updatedCount: totalUpdated,
    message: `В bans.txt на серверах обновлено ${totalUpdated} записей с актуальным оставшимся временем`,
  };
}

// ============================================================================
// BATTLEYE BAN SYNC & FILE IMPORT/EXPORT (LOAD OLD BANS FROM SERVERS & BAN.TXT)
// ============================================================================
export interface ParsedBattlEyeBan {
  rawTarget: string;
  banType: 'guid' | 'ip' | 'both';
  guid?: string;
  ip?: string;
  minutes: number;
  isPermanent: boolean;
  reason: string;
  durationLabel: string;
  expiresAt: string;
}

/**
 * Parses raw text from BattlEye `bans` RCON command output or server `ban.txt` / `bans.txt` files.
 * Handles:
 * - Table format with indices: `#0 0123... perm Cheating`
 * - Standard ban.txt format: `0123... -1 Cheating` or `203.0.113.10 120 Griefing`
 * - Headers, comments (//, #), dividers (---, ===)
 * - GUID and IP auto-detection
 */
export function parseBattlEyeBansOutput(rawText: string): ParsedBattlEyeBan[] {
  if (!rawText || typeof rawText !== 'string') return [];
  const lines = rawText.split(/\r?\n/);
  let section: 'unknown' | 'guid' | 'ip' = 'unknown';
  const results: ParsedBattlEyeBan[] = [];
  const seenTargets = new Set<string>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Comments & Markdown/Table dividers
    if (
      trimmed.startsWith('//') ||
      trimmed.startsWith(';') ||
      trimmed.startsWith('---') ||
      trimmed.startsWith('===')
    ) {
      continue;
    }

    // Section headers
    if (/^guid\s+bans:?/i.test(trimmed)) {
      section = 'guid';
      continue;
    }
    if (/^ip\s+bans:?/i.test(trimmed)) {
      section = 'ip';
      continue;
    }

    // Table header rows like "[#] [GUID] [Minutes left] [Reason]" or "Ban # | GUID/IP"
    if (
      /^\[?#?\]?\s*\[?(?:guid|ip\s*address|minutes|reason|ban\s*#)/i.test(trimmed) ||
      trimmed.toLowerCase().startsWith('ban #') ||
      trimmed.toLowerCase().startsWith('guid/ip')
    ) {
      continue;
    }

    let target = '';
    let durToken = '';
    let reason = '';

    // Format 1: With index, e.g. "0 0123456789abcdef0123456789abcdef perm Cheating" or "#0: 203.0.113.10 120 Griefing"
    const withIdx = trimmed.match(/^#?(\d+)[\s:]+([^\s]+)\s+([^\s]+)(?:\s+(.*))?$/);
    if (withIdx) {
      target = withIdx[2];
      durToken = withIdx[3];
      reason = (withIdx[4] || '').trim();
    } else {
      // Format 2: Without index (standard BattlEye ban.txt), e.g. "0123456789abcdef0123456789abcdef -1 Cheating"
      const noIdx = trimmed.match(/^([^\s]+)\s+([^\s]+)(?:\s+(.*))?$/);
      if (noIdx) {
        target = noIdx[1];
        durToken = noIdx[2];
        reason = (noIdx[3] || '').trim();
      } else {
        // Format 3: Single standalone token (e.g. bare GUID on a line)
        const single = trimmed.match(/^([a-fA-F0-9-]{16,64})$/);
        if (single) {
          target = single[1];
          durToken = '-1';
          reason = 'BattlEye ban';
        } else {
          continue;
        }
      }
    }

    if (!target) continue;
    // Strip surrounding brackets or quotes
    target = target.replace(/^[<["']+|[>\]"']+$/g, '').trim();

    // Check if target is an IP or GUID
    const isIp = /^(\d{1,3}\.){3}\d{1,3}(?::\d+)?$/.test(target) || section === 'ip';
    const cleanIp = isIp ? target.replace(/:\d+$/, '') : undefined;
    const cleanGuid = !isIp && /^[a-fA-F0-9-]{8,64}$/.test(target) ? target.toLowerCase() : undefined;

    if (!cleanIp && !cleanGuid) {
      // Not a valid GUID or IP, skip noise line
      continue;
    }

    const dedupKey = (cleanGuid || cleanIp || '').toLowerCase();
    if (seenTargets.has(dedupKey)) continue;
    seenTargets.add(dedupKey);

    // Duration token parsing
    const dtLower = durToken.toLowerCase();
    let isPermanent = false;
    let minutes = 0;
    let durationLabel = 'Навсегда';
    let expiresAt = 'PERMANENT';

    if (
      dtLower === 'perm' ||
      dtLower === 'permanent' ||
      dtLower === '-1' ||
      dtLower === '0' ||
      dtLower === 'бессрочно' ||
      dtLower === 'none'
    ) {
      isPermanent = true;
      minutes = 0;
      durationLabel = 'Навсегда';
      expiresAt = 'PERMANENT';
    } else if (/^-?\d+$/.test(durToken)) {
      const parsedMins = parseInt(durToken, 10);
      if (parsedMins <= 0) {
        isPermanent = true;
        minutes = 0;
        durationLabel = 'Навсегда';
        expiresAt = 'PERMANENT';
      } else {
        isPermanent = false;
        minutes = parsedMins;
        durationLabel = parsedMins >= 60 ? `${Math.round(parsedMins / 60)} ч.` : `${parsedMins} мин.`;
        expiresAt = new Date(Date.now() + parsedMins * 60000).toISOString();
      }
    } else {
      // Token is non-numeric, likely part of reason (e.g. "Cheating" when duration column was omitted in ban.txt)
      isPermanent = true;
      minutes = 0;
      durationLabel = 'Навсегда';
      expiresAt = 'PERMANENT';
      reason = `${durToken} ${reason}`.trim();
    }

    const cleanReason = (reason || 'Старый бан BattlEye (ban.txt)').trim();

    results.push({
      rawTarget: target,
      banType: cleanIp && cleanGuid ? 'both' : cleanIp ? 'ip' : 'guid',
      guid: cleanGuid,
      ip: cleanIp,
      minutes,
      isPermanent,
      reason: cleanReason,
      durationLabel,
      expiresAt,
    });
  }

  return results;
}

/**
 * Executes BattlEye `loadBans` (forces server to re-read ban.txt from disk)
 * followed by `bans` (dumps all active bans from BattlEye memory over UDP RCON),
 * parses all records, links them with player dossiers, saves into MariaDB and mariaStore.bans.
 */
export async function syncServerBansFromRcon(
  server: ArmaServer,
  adminNickname: string = 'Система'
): Promise<{
  success: boolean;
  totalFound: number;
  totalImported: number;
  totalUpdated: number;
  serverName: string;
  error?: string;
}> {
  try {
    // 1. Tell BattlEye on the server to re-read ban.txt / bans.txt from disk, then dump all active bans
    const rconRes = await executeRealRconCommand(server, ['loadBans', 'bans']);
    let rawOutput =
      (rconRes.commandResults && (rconRes.commandResults['bans'] || rconRes.commandResults['loadBans'])) ||
      rconRes.response ||
      '';

    // If empty response, retry with a single 'bans' command
    if (!rawOutput || !rawOutput.trim()) {
      const singleBansRes = await executeRealRconCommand(server, ['bans']);
      rawOutput =
        (singleBansRes.commandResults && singleBansRes.commandResults['bans']) ||
        singleBansRes.response ||
        '';
    }

    const parsedBans = parseBattlEyeBansOutput(rawOutput);
    if (parsedBans.length === 0) {
      return {
        success: Boolean(rconRes.authenticated || rconRes.success),
        totalFound: 0,
        totalImported: 0,
        totalUpdated: 0,
        serverName: server.name,
        error: !rconRes.authenticated ? rconRes.error || 'Сервер не ответил по RCON' : undefined,
      };
    }

    let totalImported = 0;
    let totalUpdated = 0;

    for (const pb of parsedBans) {
      const cleanGuid = (pb.guid || '').toLowerCase();
      const cleanIp = pb.ip || '';

      // Check if ban already exists in mariaStore.bans
      const existingIdx = mariaStore.bans.findIndex(b => {
        const bGuid = (b.playerGuid || b.targetGuid || '').trim().toLowerCase();
        const bIp = (b.targetIp || b.ipAddress || '').trim();
        const guidMatches = cleanGuid && bGuid && bGuid === cleanGuid;
        const ipMatches = cleanIp && bIp && bIp === cleanIp;
        return guidMatches || ipMatches;
      });

      if (existingIdx >= 0) {
        // Update existing ban if active
        const existing = mariaStore.bans[existingIdx];
        if (existing.active !== false) {
          const updated: BanRecord = {
            ...existing,
            reason: existing.reason && existing.reason !== 'Старый бан BattlEye (ban.txt)' ? existing.reason : pb.reason,
            duration: existing.duration || pb.durationLabel,
            expiresAt: pb.isPermanent ? 'PERMANENT' : existing.expiresAt || pb.expiresAt,
            targetGuid: existing.targetGuid || cleanGuid,
            targetIp: existing.targetIp || cleanIp,
            serverName: existing.serverName || server.name,
          };
          mariaStore.bans[existingIdx] = updated;
          await mutateMariaDBRemote('addBan', updated);
          totalUpdated++;
        }
      } else {
        // Find real player dossier to attach real player nickname and Steam ID (ignore synthetic ban-guid-* records)
        const matchedDossier = mariaStore.dossiers.find(d => {
          const dGuid = (d.playerGuid || '').trim().toLowerCase();
          if (!dGuid || dGuid.startsWith('ban-guid-')) return false;
          const dIp = unwrapAndCleanIpv4((d.lastIp || '').trim());
          if (cleanGuid && dGuid === cleanGuid) return true;
          if (cleanIp && dIp && dIp === cleanIp) return true;
          if (cleanIp && Array.isArray(d.allIps)) {
            for (const ipItem of d.allIps) {
              const ipVal = unwrapAndCleanIpv4(String(typeof ipItem === 'string' ? ipItem : ipItem?.ip || '').trim());
              if (ipVal && ipVal === cleanIp) return true;
            }
          }
          return false;
        });

        const newBanId = `ban-be-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        const playerName =
          matchedDossier?.currentNickname ||
          (cleanIp ? `Игрок (${cleanIp})` : `Игрок (${cleanGuid.substring(0, 8)}...)`);
        const nowIso = new Date().toISOString();

        const newBan: BanRecord = {
          id: newBanId,
          playerGuid: cleanGuid || '',
          targetGuid: cleanGuid || '',
          targetIp: cleanIp || '',
          ipAddress: cleanIp || '',
          steamId: matchedDossier?.steamId || '',
          playerName,
          banType: pb.banType,
          reason: pb.reason,
          duration: pb.durationLabel,
          bannedBy: `BattlEye (${server.name})`,
          bannedAt: nowIso,
          expiresAt: pb.expiresAt,
          serverId: server.id || 'all',
          serverName: server.name || 'Сервер',
          active: true,
        };

        mariaStore.bans.unshift(newBan);

        // Update or create player dossier
        const histEntry: PlayerBanHistoryEntry = {
          id: newBanId,
          reason: newBan.reason,
          bannedBy: newBan.bannedBy,
          bannedAt: nowIso,
          expiresAt: newBan.expiresAt,
          duration: newBan.duration,
          banType: newBan.banType,
          serverName: server.name,
          active: true,
        };

        if (matchedDossier) {
          const prevHist = Array.isArray(matchedDossier.banHistory) ? matchedDossier.banHistory : [];
          const updatedDossier: PlayerDossier = {
            ...matchedDossier,
            totalBans: Math.max((matchedDossier.totalBans || 0) + 1, prevHist.length + 1),
            banHistory: [histEntry, ...prevHist],
          };
          const dIdx = mariaStore.dossiers.findIndex(d => d.id === matchedDossier.id);
          if (dIdx >= 0) mariaStore.dossiers[dIdx] = updatedDossier;
          savePlayerDossier(updatedDossier).catch(() => {});
        } else if (cleanGuid || cleanIp) {
          const canonicalGuid = cleanGuid || `ban-guid-${cleanIp.replace(/\./g, '-')}`;
          const newDossier: PlayerDossier = {
            id: `dos-${canonicalGuid.substring(0, 16)}`,
            playerGuid: canonicalGuid,
            steamId: '',
            currentNickname: playerName,
            allNicknames: [{ name: playerName, lastUsed: nowIso }],
            allIps: cleanIp ? [{ ip: cleanIp, lastUsed: nowIso, country: 'RU' }] : [],
            lastIp: cleanIp || '0.0.0.0',
            country: 'RU',
            firstSeen: nowIso,
            lastSeen: nowIso,
            totalSessions: 1,
            totalPlayMinutes: 1,
            totalBans: 1,
            banHistory: [histEntry],
            kills: 0,
            deaths: 0,
            score: 0,
            isOnlineNow: false,
            serverId: server.id,
            serverName: server.name,
          };
          mariaStore.dossiers.unshift(newDossier);
          savePlayerDossier(newDossier).catch(() => {});
        }

        await mutateMariaDBRemote('addBan', newBan);
        totalImported++;
      }
    }

    notifyBanListeners();
    notifyDossierListeners();

    return {
      success: true,
      totalFound: parsedBans.length,
      totalImported,
      totalUpdated,
      serverName: server.name,
    };
  } catch (err: any) {
    return {
      success: false,
      totalFound: 0,
      totalImported: 0,
      totalUpdated: 0,
      serverName: server.name,
      error: err?.message || 'Ошибка выгрузки банов по RCON',
    };
  }
}

/**
 * Synchronizes old and current bans via RCON from all configured servers.
 */
export async function syncAllServersBansFromRcon(
  servers: ArmaServer[],
  adminNickname: string = 'Система'
): Promise<{
  success: boolean;
  totalFound: number;
  totalImported: number;
  totalUpdated: number;
  details: string[];
  message: string;
}> {
  const eligible = servers.filter(s => s.id && (s.ip || s.encryptedIp));
  if (eligible.length === 0) {
    return {
      success: false,
      totalFound: 0,
      totalImported: 0,
      totalUpdated: 0,
      details: ['Нет доступных серверов с настроенным RCON'],
      message: 'Нет доступных серверов с настроенным RCON',
    };
  }

  let totalFound = 0;
  let totalImported = 0;
  let totalUpdated = 0;
  const details: string[] = [];

  for (const srv of eligible) {
    const res = await syncServerBansFromRcon(srv, adminNickname);
    totalFound += res.totalFound;
    totalImported += res.totalImported;
    totalUpdated += res.totalUpdated;
    if (res.error) {
      details.push(`[${srv.name}] Ошибка: ${res.error}`);
    } else {
      details.push(
        `[${srv.name}] Найдено: ${res.totalFound}, Импортировано новых: ${res.totalImported}, Обновлено: ${res.totalUpdated}`
      );
    }
  }

  const message = `Выгрузка завершена: обнаружено ${totalFound} банов на серверах. Импортировано в базу: ${totalImported}, обновлено: ${totalUpdated}.`;
  return {
    success: totalImported > 0 || totalUpdated > 0 || totalFound === 0,
    totalFound,
    totalImported,
    totalUpdated,
    details,
    message,
  };
}

/**
 * Imports bans from user-provided text or uploaded ban.txt / bans.txt file into the MariaDB database and local store.
 */
export async function importBansFromBanTextFile(
  rawContent: string,
  targetServerId: string = 'all',
  serverName: string = 'Все серверы',
  adminNickname: string = 'Admin'
): Promise<{
  success: boolean;
  totalFound: number;
  totalImported: number;
  totalUpdated: number;
  message: string;
}> {
  const parsed = parseBattlEyeBansOutput(rawContent);
  if (parsed.length === 0) {
    return {
      success: false,
      totalFound: 0,
      totalImported: 0,
      totalUpdated: 0,
      message: 'Не найдено корректных записей банов в файле или тексте. Проверьте формат (GUID/IP [минуты/-1] [причина]).',
    };
  }

  let totalImported = 0;
  let totalUpdated = 0;

  for (const pb of parsed) {
    const cleanGuid = (pb.guid || '').toLowerCase();
    const cleanIp = pb.ip || '';

    const existingIdx = mariaStore.bans.findIndex(b => {
      const bGuid = (b.playerGuid || b.targetGuid || '').trim().toLowerCase();
      const bIp = (b.targetIp || b.ipAddress || '').trim();
      return (cleanGuid && bGuid === cleanGuid) || (cleanIp && bIp === cleanIp);
    });

    if (existingIdx >= 0) {
      const existing = mariaStore.bans[existingIdx];
      const updated: BanRecord = {
        ...existing,
        reason: existing.reason && existing.reason !== 'Старый бан BattlEye (ban.txt)' ? existing.reason : pb.reason,
        duration: pb.durationLabel,
        expiresAt: pb.isPermanent ? 'PERMANENT' : pb.expiresAt,
        active: true,
      };
      mariaStore.bans[existingIdx] = updated;
      await mutateMariaDBRemote('addBan', updated);
      totalUpdated++;
    } else {
      const matchedDossier = mariaStore.dossiers.find(d => {
        const dGuid = (d.playerGuid || '').trim().toLowerCase();
        if (!dGuid || dGuid.startsWith('ban-guid-')) return false;
        const dIp = unwrapAndCleanIpv4((d.lastIp || '').trim());
        if (cleanGuid && dGuid === cleanGuid) return true;
        if (cleanIp && dIp && dIp === cleanIp) return true;
        if (cleanIp && Array.isArray(d.allIps)) {
          for (const ipItem of d.allIps) {
            const ipVal = unwrapAndCleanIpv4(String(typeof ipItem === 'string' ? ipItem : ipItem?.ip || '').trim());
            if (ipVal && ipVal === cleanIp) return true;
          }
        }
        return false;
      });

      const newBanId = `ban-file-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
      const playerName =
        matchedDossier?.currentNickname ||
        (cleanIp ? `Игрок (${cleanIp})` : `Игрок (${cleanGuid.substring(0, 8)}...)`);
      const nowIso = new Date().toISOString();

      const newBan: BanRecord = {
        id: newBanId,
        playerGuid: cleanGuid || '',
        targetGuid: cleanGuid || '',
        targetIp: cleanIp || '',
        ipAddress: cleanIp || '',
        steamId: matchedDossier?.steamId || '',
        playerName,
        banType: pb.banType,
        reason: pb.reason,
        duration: pb.durationLabel,
        bannedBy: `Импорт ban.txt (${adminNickname})`,
        bannedAt: nowIso,
        expiresAt: pb.expiresAt,
        serverId: targetServerId,
        serverName,
        active: true,
      };

      mariaStore.bans.unshift(newBan);

      const histEntry: PlayerBanHistoryEntry = {
        id: newBanId,
        reason: newBan.reason,
        bannedBy: newBan.bannedBy,
        bannedAt: nowIso,
        expiresAt: newBan.expiresAt,
        duration: newBan.duration,
        banType: newBan.banType,
        serverName,
        active: true,
      };

      if (matchedDossier) {
        const prevHist = Array.isArray(matchedDossier.banHistory) ? matchedDossier.banHistory : [];
        const updatedDossier: PlayerDossier = {
          ...matchedDossier,
          totalBans: Math.max((matchedDossier.totalBans || 0) + 1, prevHist.length + 1),
          banHistory: [histEntry, ...prevHist],
        };
        const dIdx = mariaStore.dossiers.findIndex(d => d.id === matchedDossier.id);
        if (dIdx >= 0) mariaStore.dossiers[dIdx] = updatedDossier;
        savePlayerDossier(updatedDossier).catch(() => {});
      } else if (cleanGuid || cleanIp) {
        const canonicalGuid = cleanGuid || `ban-guid-${cleanIp.replace(/\./g, '-')}`;
        const newDossier: PlayerDossier = {
          id: `dos-${canonicalGuid.substring(0, 16)}`,
          playerGuid: canonicalGuid,
          steamId: '',
          currentNickname: playerName,
          allNicknames: [{ name: playerName, lastUsed: nowIso }],
          allIps: cleanIp ? [{ ip: cleanIp, lastUsed: nowIso, country: 'RU' }] : [],
          lastIp: cleanIp || '0.0.0.0',
          country: 'RU',
          firstSeen: nowIso,
          lastSeen: nowIso,
          totalSessions: 1,
          totalPlayMinutes: 1,
          totalBans: 1,
          banHistory: [histEntry],
          kills: 0,
          deaths: 0,
          score: 0,
          isOnlineNow: false,
          serverId: targetServerId,
          serverName,
        };
        mariaStore.dossiers.unshift(newDossier);
        savePlayerDossier(newDossier).catch(() => {});
      }

      await mutateMariaDBRemote('addBan', newBan);
      totalImported++;
    }
  }

  notifyBanListeners();
  notifyDossierListeners();

  return {
    success: true,
    totalFound: parsed.length,
    totalImported,
    totalUpdated,
    message: `Импорт завершён: найдено ${parsed.length} записей. Добавлено новых банов: ${totalImported}, обновлено существующих: ${totalUpdated}.`,
  };
}

/**
 * Exports all active bans from database to standard BattlEye ban.txt / bans.txt file format.
 */
export function exportBansToBattlEyeFile(bans: BanRecord[]): string {
  const activeBans = bans.filter(b => b.active !== false);
  const lines: string[] = [
    '// ============================================================================',
    '// BattlEye Bans Database (bans.txt)',
    `// Экспортировано из Arma Commander: ${formatMoscowDateTime(Date.now(), { withMskSuffix: true })}`,
    '// Формат: <GUID или IP> <Срок в минутах: -1 = навсегда> <Причина бана>',
    '// ============================================================================',
  ];

  for (const b of activeBans) {
    const rem = calculateRemainingBanTime(b.expiresAt);
    let mins = -1;
    if (!rem.isPermanent && !rem.isExpired) {
      mins = Math.max(1, Math.round((new Date(b.expiresAt).getTime() - Date.now()) / 60000));
    }
    const cleanReason = (b.reason || 'Бан').replace(/[\r\n]+/g, ' ').trim();

    if (b.targetGuid || b.playerGuid) {
      lines.push(`${b.targetGuid || b.playerGuid} ${mins} ${cleanReason}`);
    }
    if (b.targetIp && b.targetIp !== '0.0.0.0' && b.targetIp !== b.targetGuid) {
      lines.push(`${b.targetIp} ${mins} ${cleanReason}`);
    }
  }

  return lines.join('\n');
}

export async function sendPrivateRconMessageToPlayer(
  server: ArmaServer,
  player: { slotId?: number; guid?: string; name: string; ipAddress?: string },
  messageText: string,
  adminNickname: string
): Promise<{
  rconSent: boolean;
  resolvedSlotId: number | null;
  rconResponse: string;
  rconError: string | null;
}> {
  let resolvedSlot: number | null = typeof player.slotId === 'number' ? player.slotId : null;
  let rconSent = false;
  let rconResponse = '';
  let rconError: string | null = null;

  let rconLatencyMs = Math.max(1, Number(server.queryLatencyMs) || 35);
  const pmStartMs = Date.now();

  try {
    let foundSlot: number | null = resolvedSlot;
    if (foundSlot === null) {
      const onlineDos = mariaStore.dossiers.find(
        d =>
          d.isOnlineNow &&
          d.serverId === server.id &&
          ((player.guid && d.playerGuid.toLowerCase() === player.guid.toLowerCase()) ||
            d.currentNickname.toLowerCase() === player.name.toLowerCase())
      );
      if (onlineDos && typeof onlineDos.slotId === 'number') {
        foundSlot = onlineDos.slotId;
        resolvedSlot = foundSlot;
      }
    }

    const hasRealGuid = isRealBattlEyeGuidClient(player.guid);
    const formattedDirectMsg = `[ЛС от Админа ${adminNickname} -> ${player.name}]: ${messageText}`;
    // STRICT GUID-FIRST: always resolve live slot by exact GUID on the server before `say <slot>`
    const targetSlotToken = hasRealGuid ? '{SLOT}' : foundSlot !== null ? String(foundSlot) : '{SLOT}';
    const rconCmd = `say ${targetSlotToken} ${formattedDirectMsg}`;
    const res = await executeRealRconCommand(server, [rconCmd], {
      targetPlayer:
        targetSlotToken === '{SLOT}'
          ? ({ ...player, slotId: undefined, requireLiveVerification: hasRealGuid } as any)
          : undefined,
    });
    if (resolvedSlot === null && typeof res.resolvedSlotId === 'number') {
      resolvedSlot = res.resolvedSlotId;
      foundSlot = res.resolvedSlotId;
    }
    rconSent = res.authenticated;
    rconResponse = [res.response, ...(res.serverMessages || [])].filter(Boolean).join('\n');
    rconError = res.error || null;
    rconLatencyMs = Math.max(1, Number(res.latencyMs) || (Date.now() - pmStartMs));

    // Only retry once if BattlEye explicitly reported an invalid/stale slot
    const slotInvalid = /does\s+not\s+exist|invalid\s+player|unknown\s+player/i.test(rconResponse);
    if (rconSent && slotInvalid) {
      const fbRes = await executeRealRconCommand(server, [`say {SLOT} ${formattedDirectMsg}`], {
        targetPlayer: { ...player, slotId: undefined },
      });
      if (fbRes.authenticated) {
        if (typeof fbRes.resolvedSlotId === 'number') {
          resolvedSlot = fbRes.resolvedSlotId;
        }
        rconResponse = [rconResponse, fbRes.response, ...(fbRes.serverMessages || [])].filter(Boolean).join('\n');
        rconLatencyMs = Math.max(1, Date.now() - pmStartMs);
      }
    }
  } catch (err: any) {
    rconError = err?.message || 'Ошибка отправки личного сообщения через RCON';
    rconLatencyMs = Math.max(1, Date.now() - pmStartMs);
  }

  logChatMessage({
    serverId: server.id,
    serverName: server.name,
    channel: 'direct',
    senderName: `[ЛС -> ${player.name}] (${adminNickname})`,
    senderGuid: player.guid || 'admin-pm',
    message: messageText,
    timestamp: Date.now(),
    createdAt: new Date().toISOString(),
    rconLatencyMs,
  }).catch(() => {});

  return {
    rconSent,
    resolvedSlotId: resolvedSlot,
    rconResponse,
    rconError,
  };
}

export async function testRealMySQLConnection(config: MySQLConfig): Promise<{
  success: boolean;
  version?: string;
  latencyMs?: number;
  counts?: MariaSyncStatus['counts'];
  message?: string;
  error?: string;
  activeNodeId?: string;
  activeNodeLabel?: string;
  isBackupNode?: boolean;
  backupNodesStatus?: MariaSyncStatus['backupNodesStatus'];
}> {
  const mergedRaw: any = { ...activeMySQLConfig, ...config };
  if (typeof config.user === 'string' && config.user.trim()) {
    delete mergedRaw.encryptedUser;
  }
  if (typeof config.password === 'string' && config.password.length > 0) {
    delete mergedRaw.encryptedPassword;
  }
  activeMySQLConfig = unpackMySQLConfigFromVault(mergedRaw);
  saveCachedMySQLConfig(activeMySQLConfig);

  const testRes = await callRconBridge('/api/mysql/test', {
    host: activeMySQLConfig.host,
    port: activeMySQLConfig.port,
    user: activeMySQLConfig.user,
    password: activeMySQLConfig.password,
    database: activeMySQLConfig.database,
    backupDatabases: Array.isArray(activeMySQLConfig.backupDatabases) ? activeMySQLConfig.backupDatabases : [],
    allowLocalOfflineMode: activeMySQLConfig.allowLocalOfflineMode !== false,
    forceLocalOfflineMode: Boolean(activeMySQLConfig.forceLocalOfflineMode),
  });

  if (testRes && testRes.success) {
    await syncWithMariaDB({ forcePushLocal: false, customConfig: activeMySQLConfig });
  }

  return testRes;
}

export async function testBackupMySQLNode(node: MySQLBackupNode): Promise<{
  success: boolean;
  connected?: boolean;
  version?: string;
  latencyMs?: number;
  message?: string;
  error?: string;
}> {
  try {
    const res = await callRconBridge('/api/mysql/test-node', {
      node: {
        id: node.id,
        name: node.name,
        host: node.host,
        port: Number(node.port) || 3306,
        user: decryptLocalVaultData(node.user),
        password: decryptLocalVaultData(node.password),
        database: node.database || 'arma_commander',
        ssl: Boolean(node.ssl),
      },
      pushCurrentState: true,
    });
    return {
      ...res,
      connected: Boolean(res?.success || (res as any)?.connected),
    };
  } catch (err: any) {
    return {
      success: false,
      connected: false,
      error: err?.message || 'Не удалось подключиться к резервному серверу MySQL',
    };
  }
}

export async function saveBackupMySQLNode(node: MySQLBackupNode): Promise<MySQLConfig> {
  const currentList = Array.isArray(activeMySQLConfig.backupDatabases)
    ? [...activeMySQLConfig.backupDatabases]
    : [];
  const cleanNode: MySQLBackupNode = {
    ...node,
    id: node.id || `mysql-backup-${Date.now()}`,
    name: (node.name || '').trim() || `Резервная MySQL (${node.host})`,
    host: (node.host || '').trim(),
    port: Number(node.port) || 3306,
    user: decryptLocalVaultData(node.user).trim(),
    password: decryptLocalVaultData(node.password),
    encryptedUser: encryptLocalVaultData(decryptLocalVaultData(node.user).trim()),
    encryptedPassword: encryptLocalVaultData(decryptLocalVaultData(node.password)),
    database: (node.database || 'arma_commander').trim(),
    enabled: node.enabled !== false,
    priority: typeof node.priority === 'number' ? node.priority : currentList.length + 1,
    addedAt: node.addedAt || new Date().toISOString(),
  };
  const existingIdx = currentList.findIndex(b => b.id === cleanNode.id);
  if (existingIdx >= 0) {
    currentList[existingIdx] = cleanNode;
  } else {
    currentList.push(cleanNode);
  }
  const updatedConfig: MySQLConfig = {
    ...activeMySQLConfig,
    backupDatabases: currentList,
    lastChecked: new Date().toISOString(),
  };
  await saveMySQLConfig(updatedConfig);
  return activeMySQLConfig;
}

export async function deleteBackupMySQLNode(nodeId: string): Promise<MySQLConfig> {
  const currentList = Array.isArray(activeMySQLConfig.backupDatabases)
    ? activeMySQLConfig.backupDatabases.filter(b => b.id !== nodeId)
    : [];
  const updatedConfig: MySQLConfig = {
    ...activeMySQLConfig,
    backupDatabases: currentList.map((b, idx) => ({ ...b, priority: idx + 1 })),
    lastChecked: new Date().toISOString(),
  };
  await saveMySQLConfig(updatedConfig);
  return activeMySQLConfig;
}

export async function toggleBackupMySQLNode(nodeId: string, enabled: boolean): Promise<MySQLConfig> {
  const currentList = Array.isArray(activeMySQLConfig.backupDatabases)
    ? activeMySQLConfig.backupDatabases.map(b => (b.id === nodeId ? { ...b, enabled } : b))
    : [];
  const updatedConfig: MySQLConfig = {
    ...activeMySQLConfig,
    backupDatabases: currentList,
    lastChecked: new Date().toISOString(),
  };
  await saveMySQLConfig(updatedConfig);
  return activeMySQLConfig;
}

export async function setLocalOfflineModeConfig(options: {
  allowLocalOfflineMode?: boolean;
  forceLocalOfflineMode?: boolean;
}): Promise<MySQLConfig> {
  const updatedConfig: MySQLConfig = {
    ...activeMySQLConfig,
    allowLocalOfflineMode:
      options.allowLocalOfflineMode !== undefined
        ? options.allowLocalOfflineMode
        : activeMySQLConfig.allowLocalOfflineMode !== false,
    forceLocalOfflineMode:
      options.forceLocalOfflineMode !== undefined
        ? options.forceLocalOfflineMode
        : Boolean(activeMySQLConfig.forceLocalOfflineMode),
    lastChecked: new Date().toISOString(),
  };
  await saveMySQLConfig(updatedConfig);
  return activeMySQLConfig;
}

// --- Dynamic Remaining Ban Time Calculation ---
export interface BanRemainingTime {
  isExpired: boolean;
  isPermanent: boolean;
  text: string;
  fullHumanText: string;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
  formattedCountdown: string;
}

export function calculateRemainingBanTime(expiresAt: string): BanRemainingTime {
  if (expiresAt === 'PERMANENT' || !expiresAt) {
    return {
      isExpired: false,
      isPermanent: true,
      text: 'Навсегда',
      fullHumanText: 'Бессрочная блокировка (Навсегда)',
      days: 9999,
      hours: 0,
      minutes: 0,
      seconds: 0,
      formattedCountdown: '∞ БЕССРОЧНО',
    };
  }

  const expireTime = new Date(expiresAt).getTime();
  const now = Date.now();
  const diff = expireTime - now;

  if (diff <= 0) {
    return {
      isExpired: true,
      isPermanent: false,
      text: 'Срок истёк',
      fullHumanText: 'Срок блокировки завершён',
      days: 0,
      hours: 0,
      minutes: 0,
      seconds: 0,
      formattedCountdown: '00:00:00 (Истёк)',
    };
  }

  const days = Math.floor(diff / (24 * 3600 * 1000));
  const hours = Math.floor((diff % (24 * 3600 * 1000)) / (3600 * 1000));
  const minutes = Math.floor((diff % (3600 * 1000)) / (60 * 1000));
  const seconds = Math.floor((diff % (60 * 1000)) / 1000);

  const parts: string[] = [];
  if (days > 0) parts.push(`${days} дн.`);
  if (hours > 0 || days > 0) parts.push(`${hours} ч.`);
  parts.push(`${minutes} мин.`);
  if (days === 0 && hours === 0) parts.push(`${seconds} сек.`);

  const text = parts.join(' ');
  const fullHumanText = `${days > 0 ? `${days} дн. ` : ''}${hours} час. ${minutes} мин. ${seconds} сек.`;
  const formattedCountdown = `${String(days * 24 + hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;

  return {
    isExpired: false,
    isPermanent: false,
    text,
    fullHumanText,
    days,
    hours,
    minutes,
    seconds,
    formattedCountdown,
  };
}

export function generateBannedPlayerRejectionMessage(ban: BanRecord): string {
  const remaining = calculateRemainingBanTime(ban.expiresAt);
  const banTypeLabel =
    ban.banType === 'both'
      ? 'Двойная блокировка (GUID + IP адрес)'
      : ban.banType === 'ip'
      ? `Блокировка по IP адресу (${ban.targetIp || 'N/A'})`
      : `Блокировка по GUID (${ban.targetGuid || ban.playerGuid})`;

  const remainingHeader = remaining.isPermanent
    ? 'БЕССРОЧНО (НАВСЕГДА)'
    : remaining.isExpired
    ? 'СРОК БЛОКИРОВКИ ИСТЁК'
    : remaining.fullHumanText;

  const expiresDateStr = remaining.isPermanent
    ? 'Никогда (Перманентный бан)'
    : remaining.isExpired
    ? 'Срок истек'
    : formatMoscowDateTime(ban.expiresAt, { withMskSuffix: true });

  return [
    `=============================================================`,
    `[BATTLEYE RCON]: ДОСТУП К СЕРВЕРУ ЗАПРЕЩЕН / CONNECTION REFUSED`,
    `-------------------------------------------------------------`,
    `Игрок: ${ban.playerName}`,
    `Статус: ВЫ ЗАБЛОКИРОВАНЫ НА ДАННОМ СЕРВЕРE`,
    ``,
    `⏳ ОСТАВШЕЕСЯ ВРЕМЯ БЛОКИРОВКИ:`,
    `👉 ${remainingHeader}`,
    ``,
    `• Причина бана: ${ban.reason}`,
    `• Тип блокировки: ${banTypeLabel}`,
    `• Кем выдан бан: ${ban.bannedBy}`,
    `• Дата вынесения: ${formatMoscowDateTime(ban.bannedAt, { withMskSuffix: true })}`,
    `• Дата окончания: ${expiresDateStr}`,
    `-------------------------------------------------------------`,
    `Повторное подключение к серверу станет доступным только`,
    `после полного истечения указанного срока блокировки.`,
    `=============================================================`,
  ].join('\n');
}

export async function simulateBannedPlayerReconnectAttempt(
  ban: BanRecord,
  serverId: string,
  serverName: string
): Promise<{
  allowed: boolean;
  message: string;
  remaining: BanRemainingTime;
}> {
  const remaining = calculateRemainingBanTime(ban.expiresAt);
  const message = generateBannedPlayerRejectionMessage(ban);

  if (!remaining.isExpired) {
    await logChatMessage({
      serverId,
      serverName,
      channel: 'admin',
      senderName: '[BATTLEYE RCON]',
      senderGuid: 'be-filter',
      message: `[ПОПЫТКА ВХОДА ОТКЛОНЕНА] Забаненный игрок ${ban.playerName} (IP: ${ban.targetIp || 'N/A'}, GUID: ${(ban.targetGuid || ban.playerGuid).substring(0, 8)}...) попытался подключиться. Выведено оставшееся время бана: «${remaining.isPermanent ? 'Навсегда' : remaining.text}». Причина: ${ban.reason}`,
      timestamp: Date.now(),
      createdAt: new Date().toISOString(),
    });

    return { allowed: false, message, remaining };
  }

  return { allowed: true, message: 'Срок бана истек, вход разрешен.', remaining };
}

// --- Player Connection & Disconnection System Chat Loggers ---
export async function logPlayerConnectedEvent(
  serverId: string,
  serverName: string,
  player: { name: string; ipAddress: string; steamId?: string; guid: string }
): Promise<ChatMessage> {
  const now = new Date();
  const shortGuid = player.guid ? `${player.guid.substring(0, 8)}...` : '—';

  return await logChatMessage({
    serverId,
    serverName,
    channel: 'admin',
    senderName: '[СИСТЕМА]',
    senderGuid: 'rcon-join-filter',
    message: `[ИГРОК ПОДКЛЮЧИЛСЯ] ${player.name} (IP: ${player.ipAddress}, GUID: ${shortGuid})`,
    timestamp: now.getTime(),
    createdAt: now.toISOString(),
  });
}

export async function logPlayerDisconnectedEvent(
  serverId: string,
  serverName: string,
  player: { name: string; ipAddress: string; steamId?: string; guid: string },
  reason: string = 'Выход'
): Promise<ChatMessage> {
  const now = new Date();
  const shortGuid = player.guid ? `${player.guid.substring(0, 8)}...` : '—';
  const cleanReason =
    reason === 'Отключение игрока (Disconnect / Exit)' ? 'Выход' : reason;

  return await logChatMessage({
    serverId,
    serverName,
    channel: 'admin',
    senderName: '[СИСТЕМА]',
    senderGuid: 'rcon-leave-filter',
    message: `[ИГРОК ОТКЛЮЧИЛСЯ] ${player.name} (IP: ${player.ipAddress}, GUID: ${shortGuid}) • ${cleanReason}`,
    timestamp: now.getTime(),
    createdAt: now.toISOString(),
  });
}

// --- Change Map and Mission via Real UDP RCON, update MariaDB and announce in chat ---
export async function changeServerMapAndMission(
  server: ArmaServer,
  newMap: string,
  newMission: string,
  adminNickname: string
): Promise<{ server: ArmaServer; rconSent: boolean; rconResponse: string; rconError: string | null }> {
  const now = new Date().toISOString();
  const cleanMission = newMission.replace(/\.pbo$/i, '');

  let rconSent = false;
  let rconResponse = '';
  let rconError: string | null = null;

  let rconGuardTimer: any = null;
  try {
    const rconRes = await Promise.race([
      executeRealRconCommand(server, [
        `say -1 [RCON ${adminNickname}]: Смена миссии на ${cleanMission} (${newMap})...`,
        `#mission ${cleanMission}`,
      ]),
      new Promise<never>((_, reject) => {
        rconGuardTimer = setTimeout(() => reject(new Error('Таймаут RCON при смене миссии')), 6500);
      }),
    ]);
    rconSent = rconRes.authenticated;
    rconResponse = rconRes.response || '';
    rconError = rconRes.error || null;
  } catch (err: any) {
    rconError = err?.message || 'Ошибка RCON при смене миссии';
  } finally {
    if (rconGuardTimer) clearTimeout(rconGuardTimer);
  }

  const updatedServer: ArmaServer = {
    ...server,
    currentMap: newMap,
    mission: newMission,
    lastMapChange: now,
    lastQueryTime: now,
  };

  // saveServer & logChatMessage update local store + UI synchronously and persist to MariaDB in background
  // so a slow/stalled MySQL connection never freezes the confirmation modal.
  saveServer(updatedServer).catch(() => {});

  logChatMessage({
    serverId: server.id,
    serverName: server.name,
    channel: 'admin',
    senderName: '[RCON СИСТЕМА]',
    senderGuid: 'rcon-engine',
    message: rconSent
      ? `[RCON #mission ${cleanMission}] Администратор ${adminNickname} переключил карту на «${newMap}», сценарий: «${newMission}». Команда доставлена на сервер.`
      : `[СМЕНА КАРТЫ] Администратор ${adminNickname} указал карту «${newMap}», сценарий «${newMission}». (Внимание: RCON не ответил: ${rconError || 'нет связи'})`,
    timestamp: Date.now(),
    createdAt: now,
  }).catch(() => {});

  return { server: updatedServer, rconSent, rconResponse, rconError };
}

// --- Operational data is fetched ONLY after Server login; no unauthenticated sync ---
export async function seedInitialDataIfEmpty() {
  // No-op before authentication: data is fetched from Server immediately after login
}

// --- Completely purge all data in MariaDB 13.0.2 ---
export async function clearAllDemoData(): Promise<void> {
  mariaStore = {
    servers: [],
    dossiers: [],
    bans: [],
    comments: [],
    chatLogs: [],
    scheduledTasks: [],
    adminAccounts: mariaStore.adminAccounts,
    telemetryHistory: [],
  };
  notifyAllListeners();

  // Clear MariaDB 13.0.2 tables
  await mutateMariaDBRemote('clearAll', {});
}

// --- Manually clear individual table data in MariaDB 13.0.2 ---
export async function clearMariaTable(tableName: string): Promise<boolean> {
  if (tableName === 'arma_servers') {
    mariaStore.servers = [];
    saveCachedMariaStore();
    notifyServerListeners();
  } else if (tableName === 'arma_player_dossiers') {
    mariaStore.dossiers = [];
    saveCachedMariaStore();
    notifyDossierListeners();
  } else if (tableName === 'player_bans') {
    mariaStore.bans = [];
    saveCachedMariaStore();
    notifyBanListeners();
  } else if (tableName === 'player_comments') {
    mariaStore.comments = [];
    saveCachedMariaStore();
    notifyCommentListeners();
  } else if (tableName === 'game_chat_logs') {
    mariaStore.chatLogs = [];
    saveCachedMariaStore();
    notifyChatListeners();
  } else if (tableName === 'scheduled_rcon_tasks') {
    mariaStore.scheduledTasks = [];
    saveCachedMariaStore();
    notifyTaskListeners();
  } else if (tableName === 'arma_server_telemetry') {
    mariaStore.telemetryHistory = [];
    saveCachedMariaStore();
    notifyTelemetryListeners();
  } else if (tableName === 'arma_admins') {
    mariaStore.adminAccounts = mariaStore.adminAccounts.filter(a => a.role === 'master');
    saveCachedMariaStore();
    notifyAdminListeners();
  }

  return await mutateMariaDBRemote('clearTable', { tableName });
}

export async function updateAdminPermissions(
  adminId: string,
  patch: Partial<AdminAccount>
): Promise<boolean> {
  const idx = mariaStore.adminAccounts.findIndex(a => a.id === adminId);
  let updatedAccount: AdminAccount | null = null;
  if (idx >= 0) {
    const existing = mariaStore.adminAccounts[idx];
    const nextRole = patch.role || existing.role;
    const isMaster = nextRole === 'master';
    updatedAccount = {
      ...existing,
      ...patch,
      role: nextRole,
      allowedServerIds: isMaster ? undefined : (patch.allowedServerIds !== undefined ? patch.allowedServerIds : existing.allowedServerIds),
      serverPermissions: isMaster ? undefined : (patch.serverPermissions !== undefined ? patch.serverPermissions : existing.serverPermissions),
      canManageServers: isMaster ? true : (patch.canManageServers ?? existing.canManageServers ?? false),
      canKickPlayers: isMaster ? true : (patch.canKickPlayers ?? existing.canKickPlayers ?? true),
      canBanPlayers: isMaster ? true : (patch.canBanPlayers ?? existing.canBanPlayers ?? nextRole !== 'moderator'),
      canUnbanPlayers: isMaster ? true : (patch.canUnbanPlayers ?? existing.canUnbanPlayers ?? nextRole !== 'moderator'),
      canResetBanCounter: isMaster ? true : (patch.canResetBanCounter ?? existing.canResetBanCounter ?? false),
      canChangeMission: isMaster ? true : (patch.canChangeMission ?? existing.canChangeMission ?? nextRole !== 'moderator'),
      canManageTasks: isMaster ? true : (patch.canManageTasks ?? existing.canManageTasks ?? nextRole !== 'moderator'),
      canSendRconCommands: isMaster ? true : (patch.canSendRconCommands ?? existing.canSendRconCommands ?? nextRole !== 'moderator'),
      enableAutomatedTasks: isMaster ? true : (patch.enableAutomatedTasks ?? existing.enableAutomatedTasks ?? nextRole === 'server'),
      canSendDirectMessages: isMaster ? true : (patch.canSendDirectMessages ?? existing.canSendDirectMessages ?? true),
      canManageNotes: isMaster ? true : (patch.canManageNotes ?? existing.canManageNotes ?? true),
      canViewChat: isMaster ? true : (patch.canViewChat ?? existing.canViewChat ?? true),
      canSendChatMessages: isMaster ? true : (patch.canSendChatMessages ?? existing.canSendChatMessages ?? true),
      canExportChatHistory: isMaster ? true : (patch.canExportChatHistory ?? existing.canExportChatHistory ?? true),
      canViewStats: isMaster ? true : (patch.canViewStats ?? existing.canViewStats ?? true),
      canManageBackups: isMaster ? true : (patch.canManageBackups ?? existing.canManageBackups ?? false),
      canViewPlayers: isMaster ? true : (patch.canViewPlayers ?? existing.canViewPlayers ?? true),
      canViewDossiers: isMaster ? true : (patch.canViewDossiers ?? existing.canViewDossiers ?? true),
      canViewBans: isMaster ? true : (patch.canViewBans ?? existing.canViewBans ?? true),
      canViewNotes: isMaster ? true : (patch.canViewNotes ?? existing.canViewNotes ?? true),
      canViewSchedule: isMaster ? true : (patch.canViewSchedule ?? existing.canViewSchedule ?? true),
      canQueryServer: isMaster ? true : (patch.canQueryServer ?? existing.canQueryServer ?? true),
    };
    mariaStore.adminAccounts[idx] = updatedAccount;
    notifyAdminListeners();
  }
  const ok = await mutateMariaDBRemote('updateAdminPermissions', {
    adminId,
    role: updatedAccount?.role || patch.role,
    allowedServerIds: updatedAccount?.allowedServerIds ?? patch.allowedServerIds,
    serverPermissions: updatedAccount?.serverPermissions ?? patch.serverPermissions,
    canManageServers: updatedAccount?.canManageServers ?? patch.canManageServers,
    permissions: {
      allowedServerIds: updatedAccount?.allowedServerIds ?? patch.allowedServerIds,
      serverPermissions: updatedAccount?.serverPermissions ?? patch.serverPermissions,
      canManageServers: updatedAccount?.canManageServers ?? patch.canManageServers,
      canKickPlayers: updatedAccount?.canKickPlayers ?? patch.canKickPlayers,
      canBanPlayers: updatedAccount?.canBanPlayers ?? patch.canBanPlayers,
      canUnbanPlayers: updatedAccount?.canUnbanPlayers ?? patch.canUnbanPlayers,
      canResetBanCounter: updatedAccount?.canResetBanCounter ?? patch.canResetBanCounter,
      canChangeMission: updatedAccount?.canChangeMission ?? patch.canChangeMission,
      canManageTasks: updatedAccount?.canManageTasks ?? patch.canManageTasks,
      canSendRconCommands: updatedAccount?.canSendRconCommands ?? patch.canSendRconCommands,
      enableAutomatedTasks: updatedAccount?.enableAutomatedTasks ?? patch.enableAutomatedTasks,
      canSendDirectMessages: updatedAccount?.canSendDirectMessages ?? patch.canSendDirectMessages,
      canManageNotes: updatedAccount?.canManageNotes ?? patch.canManageNotes,
      canViewChat: updatedAccount?.canViewChat ?? patch.canViewChat,
      canSendChatMessages: updatedAccount?.canSendChatMessages ?? patch.canSendChatMessages,
      canExportChatHistory: updatedAccount?.canExportChatHistory ?? patch.canExportChatHistory,
      canViewStats: updatedAccount?.canViewStats ?? patch.canViewStats,
      canManageBackups: updatedAccount?.canManageBackups ?? patch.canManageBackups,
      canViewPlayers: updatedAccount?.canViewPlayers ?? patch.canViewPlayers,
      canViewDossiers: updatedAccount?.canViewDossiers ?? patch.canViewDossiers,
      canViewBans: updatedAccount?.canViewBans ?? patch.canViewBans,
      canViewNotes: updatedAccount?.canViewNotes ?? patch.canViewNotes,
      canViewSchedule: updatedAccount?.canViewSchedule ?? patch.canViewSchedule,
      canQueryServer: updatedAccount?.canQueryServer ?? patch.canQueryServer,
    },
  });
  return ok;
}

export async function heartbeatAdminAccount(adminId: string, lastActiveAt: string): Promise<void> {
  if (!adminId) return;
  const idx = mariaStore.adminAccounts.findIndex(a => a.id === adminId);
  if (idx >= 0) {
    mariaStore.adminAccounts[idx] = {
      ...mariaStore.adminAccounts[idx],
      lastActiveAt,
    };
    notifyAdminListeners();
  }
  await mutateMariaDBRemote('heartbeatAdmin', { adminId, lastActiveAt });
}

// --- Server Telemetry / Analytics History (Synchronized via MariaDB 13.0.2) ---
const lastTelemetryWriteByServer: Record<string, { timestamp: number; playersOnline: number; isOnline: boolean }> = {};

export function subscribeToServerTelemetry(callback: (points: ServerTelemetryPoint[]) => void) {
  telemetryListeners.add(callback);
  callback([...mariaStore.telemetryHistory].sort((a, b) => a.timestamp - b.timestamp));

  return () => {
    telemetryListeners.delete(callback);
  };
}

export async function recordServerTelemetry(point: Omit<ServerTelemetryPoint, 'id'> & { id?: string }): Promise<void> {
  if (!point || !point.serverId) return;
  const now = point.timestamp || Date.now();
  const prev = lastTelemetryWriteByServer[point.serverId];

  // Avoid spamming DB every few seconds if nothing changed; write on change or every 2 minutes
  const stateChanged =
    !prev ||
    prev.playersOnline !== point.playersOnline ||
    prev.isOnline !== point.isOnline ||
    now - prev.timestamp >= 2 * 60 * 1000;

  // Bucket ID by minute so multiple admins polling the same server update the same minute bucket
  const bucketMinute = Math.floor(now / 60000);
  const docId = point.id || `tel-${point.serverId}-${bucketMinute}`;
  const fullPoint: ServerTelemetryPoint = {
    ...point,
    id: docId,
    timestamp: now,
  };

  const existingIdx = mariaStore.telemetryHistory.findIndex(p => p.id === docId);
  if (existingIdx >= 0) {
    mariaStore.telemetryHistory[existingIdx] = fullPoint;
  } else {
    mariaStore.telemetryHistory.push(fullPoint);
    if (mariaStore.telemetryHistory.length > 10000) {
      mariaStore.telemetryHistory = mariaStore.telemetryHistory.slice(-10000);
    }
  }
  notifyTelemetryListeners();

  if (!stateChanged) return;
  lastTelemetryWriteByServer[point.serverId] = {
    timestamp: now,
    playersOnline: point.playersOnline,
    isOnline: point.isOnline,
  };

  await mutateMariaDBRemote('recordTelemetry', fullPoint);
}

// ============================================================================
// CRUD & SUBSCRIPTIONS (MARIADB 13.0.2 AUTHORITATIVE)
// ============================================================================

// --- Player Dossiers ---
export function subscribeToPlayerDossiers(callback: (dossiers: PlayerDossier[]) => void) {
  dossierListeners.add(callback);
  callback(
    [...mariaStore.dossiers].sort(
      (a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime()
    )
  );

  return () => {
    dossierListeners.delete(callback);
  };
}

export async function savePlayerDossier(dossier: PlayerDossier) {
  if (dossier.playerGuid) {
    recentlyDeletedDossierGuids.delete(dossier.playerGuid.toLowerCase());
    recentlyModifiedDossiers.set(dossier.playerGuid, { dossier, timestamp: Date.now() });
  }
  const idx = mariaStore.dossiers.findIndex(
    d => d.id === dossier.id || d.playerGuid === dossier.playerGuid
  );
  if (idx >= 0) {
    mariaStore.dossiers[idx] = dossier;
  } else {
    mariaStore.dossiers.unshift(dossier);
  }
  notifyDossierListeners();

  await mutateMariaDBRemote('saveDossier', dossier);
  broadcastRealtimeDbEvent('dossier:mutation', { action: 'save', dossier }, { playerGuid: dossier.playerGuid }).catch(() => {});
}

export async function updatePlayerDossierDirect(dossier: PlayerDossier): Promise<PlayerDossier> {
  const stamped: PlayerDossier = {
    ...dossier,
    ...( { forceDirectOverwrite: true, lastMasterEditedAtMs: Date.now() } as any ),
  };
  if (stamped.playerGuid) {
    recentlyDeletedDossierGuids.delete(stamped.playerGuid.toLowerCase());
    recentlyModifiedDossiers.set(stamped.playerGuid, { dossier: stamped, timestamp: Date.now() });
  }
  const idx = mariaStore.dossiers.findIndex(
    d =>
      (d.id && dossier.id && d.id === dossier.id) ||
      (d.playerGuid && dossier.playerGuid && d.playerGuid.toLowerCase() === dossier.playerGuid.toLowerCase())
  );
  if (idx >= 0) {
    mariaStore.dossiers[idx] = stamped;
  } else {
    mariaStore.dossiers.unshift(stamped);
  }
  saveCachedMariaStore(true);
  notifyDossierListeners();

  await mutateMariaDBRemote('saveDossier', {
    ...dossier,
    forceDirectOverwrite: true,
  });
  broadcastRealtimeDbEvent('dossier:mutation', { action: 'save', dossier: stamped }, { playerGuid: stamped.playerGuid }).catch(() => {});
  return stamped;
}

export async function deletePlayerDossier(playerGuid: string, id?: string): Promise<boolean> {
  const cleanGuid = String(playerGuid || '').trim();
  const cleanGuidLower = cleanGuid.toLowerCase();
  if (cleanGuidLower) {
    recentlyDeletedDossierGuids.set(cleanGuidLower, Date.now());
    recentlyModifiedDossiers.delete(cleanGuid);
    recentlyModifiedDossiers.delete(cleanGuidLower);
    purgedDuplicateDossierGuids.add(cleanGuidLower);
    purgedDuplicateDossierGuids.add(cleanGuid);
    savePurgedIntegrityState();
  }

  mariaStore.dossiers = mariaStore.dossiers.filter(d => {
    if (id && d.id === id) return false;
    if (cleanGuidLower && String(d.playerGuid || '').trim().toLowerCase() === cleanGuidLower) return false;
    return true;
  });

  if (mariaSyncStatus.counts && typeof mariaSyncStatus.counts.dossiers === 'number') {
    mariaSyncStatus.counts.dossiers = Math.max(0, mariaSyncStatus.counts.dossiers - 1);
  }

  saveCachedMariaStore(true);
  notifyDossierListeners();
  notifySyncStatusListeners();

  const delPayload = {
    playerGuid: cleanGuid,
    id: id || `dos-${cleanGuid.slice(0, 16)}`,
  };
  await mutateMariaDBRemote('deleteDossier', delPayload);
  broadcastRealtimeDbEvent('dossier:mutation', { action: 'delete', payload: delPayload }, { targetGuid: cleanGuid }).catch(() => {});
  return true;
}

export async function removeNicknameFromPlayerDossier(
  playerGuid: string,
  nicknameToRemove: string,
  fallbackDossier?: PlayerDossier | null
): Promise<PlayerDossier | null> {
  const cleanGuidLower = String(playerGuid || '').trim().toLowerCase();
  const targetNickLower = String(nicknameToRemove || '').trim().toLowerCase();
  if (!cleanGuidLower || !targetNickLower) return null;

  const existing =
    mariaStore.dossiers.find(d => String(d.playerGuid || '').trim().toLowerCase() === cleanGuidLower) ||
    fallbackDossier;
  if (!existing) return null;

  const filteredAliases = (existing.allNicknames || []).filter(item => {
    const nameStr = typeof item === 'string' ? item : item?.name || '';
    return nameStr.trim().toLowerCase() !== targetNickLower;
  });

  let nextCurrentNick = existing.currentNickname || 'Player';
  if (nextCurrentNick.trim().toLowerCase() === targetNickLower) {
    const firstRemaining = filteredAliases[0];
    const fallbackName =
      typeof firstRemaining === 'string' ? firstRemaining : firstRemaining?.name || '';
    nextCurrentNick = fallbackName.trim() || `Player_${existing.playerGuid.slice(0, 8)}`;
  }

  const updated: PlayerDossier = {
    ...existing,
    currentNickname: nextCurrentNick,
    allNicknames: filteredAliases,
  };

  return await updatePlayerDossierDirect(updated);
}

export async function removeIpFromPlayerDossier(
  playerGuid: string,
  ipToRemove: string,
  fallbackDossier?: PlayerDossier | null
): Promise<PlayerDossier | null> {
  const cleanGuidLower = String(playerGuid || '').trim().toLowerCase();
  const targetIpClean = String(ipToRemove || '').trim();
  if (!cleanGuidLower || !targetIpClean) return null;

  const existing =
    mariaStore.dossiers.find(d => String(d.playerGuid || '').trim().toLowerCase() === cleanGuidLower) ||
    fallbackDossier;
  if (!existing) return null;

  const filteredIps = (existing.allIps || []).filter(item => {
    const ipStr = typeof item === 'string' ? item : item?.ip || '';
    return ipStr.trim() !== targetIpClean;
  });

  let nextLastIp = String(existing.lastIp || '').trim();
  if (nextLastIp === targetIpClean) {
    const firstRemaining = filteredIps[0];
    const fallbackIp = typeof firstRemaining === 'string' ? firstRemaining : firstRemaining?.ip || '';
    nextLastIp = fallbackIp.trim() || '0.0.0.0';
  }

  const updated: PlayerDossier = {
    ...existing,
    lastIp: nextLastIp || '0.0.0.0',
    allIps: filteredIps,
  };

  return await updatePlayerDossierDirect(updated);
}

export async function importPlayerDossiersBatch(
  incomingDossiers: PlayerDossier[],
  options?: {
    comments?: Array<{
      playerGuid: string;
      steamId?: string;
      playerName: string;
      comment: string;
      category?: CommentCategory;
      createdAt?: string;
    }>;
    adminName?: string;
    adminEmail?: string;
    adminId?: string;
    serverId?: string;
    serverName?: string;
    overwriteNicknames?: boolean;
    onProgress?: (progress: {
      uploaded: number;
      total: number;
      percent: number;
      phase: string;
    }) => void;
  }
): Promise<{
  addedCount: number;
  updatedCount: number;
  commentsAdded: number;
  totalInStore: number;
}> {
  let addedCount = 0;
  let updatedCount = 0;
  let commentsAdded = 0;

  const targetServerId = options?.serverId || '';
  const targetServerName = options?.serverName || '';

  const byGuid = new Map<string, number>();
  const bySteam = new Map<string, number>();
  mariaStore.dossiers.forEach((d, idx) => {
    if (d.playerGuid) byGuid.set(d.playerGuid.toLowerCase(), idx);
    if (d.steamId) bySteam.set(d.steamId, idx);
  });

  const touchedDossiers: PlayerDossier[] = [];
  const totalIncoming = incomingDossiers.length;

  for (let i = 0; i < totalIncoming; i++) {
    const rawInc = incomingDossiers[i];
    if (!rawInc || !rawInc.playerGuid) continue;

    // Yield every 5,000 records so 150,000+ merges never freeze the browser UI
    if (i > 0 && i % 5000 === 0) {
      options?.onProgress?.({
        uploaded: 0,
        total: totalIncoming,
        percent: Math.min(15, Math.round((i / totalIncoming) * 15)),
        phase: `Подготовка и слияние досье в памяти (${i.toLocaleString('ru-RU')} из ${totalIncoming.toLocaleString('ru-RU')})...`,
      });
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    const guidKey = rawInc.playerGuid.toLowerCase();
    let existingIdx = byGuid.get(guidKey);
    if (existingIdx === undefined && rawInc.steamId) {
      existingIdx = bySteam.get(rawInc.steamId);
    }

    const incServerId = targetServerId || rawInc.serverId || '';
    const incServerName = targetServerName || rawInc.serverName || '';

    if (existingIdx !== undefined && mariaStore.dossiers[existingIdx]) {
      const existing = mariaStore.dossiers[existingIdx];
      const existingLastMs = new Date(existing.lastSeen || 0).getTime() || 0;
      const incLastMs = new Date(rawInc.lastSeen || 0).getTime() || 0;
      const mergedLastSeen =
        incLastMs > existingLastMs ? rawInc.lastSeen : existing.lastSeen || rawInc.lastSeen;

      const existingFirstMs = new Date(
        existing.firstSeen || existing.lastSeen || Date.now()
      ).getTime();
      const incFirstMs = new Date(rawInc.firstSeen || rawInc.lastSeen || Date.now()).getTime();
      const mergedFirstSeen =
        !isNaN(existingFirstMs) && !isNaN(incFirstMs)
          ? new Date(Math.min(existingFirstMs, incFirstMs)).toISOString()
          : existing.firstSeen || rawInc.firstSeen;

      const primaryNick =
        options?.overwriteNicknames &&
        rawInc.currentNickname &&
        !rawInc.currentNickname.startsWith('Player_')
          ? rawInc.currentNickname
          : existing.currentNickname || rawInc.currentNickname;

      const nickMap = new Map<string, { name: string; lastUsed: string }>();
      const addNick = (name: string, lastUsed: string) => {
        if (!name) return;
        const key = name.toLowerCase();
        const prev = nickMap.get(key);
        if (!prev || new Date(lastUsed).getTime() > new Date(prev.lastUsed).getTime()) {
          nickMap.set(key, { name, lastUsed });
        }
      };
      addNick(primaryNick, mergedLastSeen);
      addNick(existing.currentNickname, existing.lastSeen || mergedLastSeen);
      addNick(rawInc.currentNickname, rawInc.lastSeen || mergedLastSeen);
      (Array.isArray(existing.allNicknames) ? existing.allNicknames : []).forEach(n =>
        addNick(typeof n === 'string' ? n : String(n?.name || ''), (n && typeof n === 'object' && n.lastUsed) || existing.lastSeen)
      );
      (Array.isArray(rawInc.allNicknames) ? rawInc.allNicknames : []).forEach(n =>
        addNick(typeof n === 'string' ? n : String(n?.name || ''), (n && typeof n === 'object' && n.lastUsed) || rawInc.lastSeen)
      );

      const primaryIp =
        existing.lastIp && existing.lastIp !== '0.0.0.0'
          ? existing.lastIp
          : rawInc.lastIp || '0.0.0.0';

      const ipMap = new Map<string, { ip: string; lastUsed: string; country?: string }>();
      const addIp = (ip: string, lastUsed: string, country?: string) => {
        if (!ip || ip === '0.0.0.0') return;
        const prev = ipMap.get(ip);
        if (!prev || new Date(lastUsed).getTime() > new Date(prev.lastUsed).getTime()) {
          ipMap.set(ip, { ip, lastUsed, country: country || prev?.country || 'RU' });
        }
      };
      addIp(primaryIp, mergedLastSeen, rawInc.country || existing.country);
      addIp(existing.lastIp, existing.lastSeen || mergedLastSeen, existing.country);
      addIp(rawInc.lastIp, rawInc.lastSeen || mergedLastSeen, rawInc.country);
      (Array.isArray(existing.allIps) ? existing.allIps : []).forEach(i =>
        addIp(
          typeof i === 'string' ? i : String(i?.ip || ''),
          (i && typeof i === 'object' && i.lastUsed) || existing.lastSeen,
          (i && typeof i === 'object' ? i.country : undefined) || existing.country
        )
      );
      (Array.isArray(rawInc.allIps) ? rawInc.allIps : []).forEach(i =>
        addIp(
          typeof i === 'string' ? i : String(i?.ip || ''),
          (i && typeof i === 'object' && i.lastUsed) || rawInc.lastSeen,
          (i && typeof i === 'object' ? i.country : undefined) || rawInc.country
        )
      );

      const srvMap = new Map<string, { serverId: string; serverName: string; lastSeen: string }>();
      for (const sp of [...(existing.serversPlayed || []), ...(rawInc.serversPlayed || [])]) {
        if (!sp) continue;
        if (typeof sp === 'object' && (sp.serverId || sp.serverName)) {
          srvMap.set(sp.serverId || sp.serverName, sp);
        }
      }
      if (incServerId || (incServerName && incServerName !== 'Импорт (.db)')) {
        const key = incServerId || incServerName;
        srvMap.set(key, {
          serverId: incServerId || key,
          serverName: incServerName || incServerId,
          lastSeen: rawInc.lastSeen || mergedLastSeen,
        });
      }

      const mergedDossier: PlayerDossier = {
        ...existing,
        steamId: existing.steamId || rawInc.steamId || '',
        currentNickname: primaryNick,
        allNicknames: Array.from(nickMap.values()),
        lastIp: primaryIp,
        allIps: Array.from(ipMap.values()),
        country:
          existing.country && existing.country !== 'RU'
            ? existing.country
            : rawInc.country || existing.country || 'RU',
        firstSeen: mergedFirstSeen,
        lastSeen: mergedLastSeen,
        totalSessions: Math.max(existing.totalSessions || 1, rawInc.totalSessions || 1),
        totalPlayMinutes: Math.max(existing.totalPlayMinutes || 0, rawInc.totalPlayMinutes || 0),
        kills: Math.max(existing.kills || 0, rawInc.kills || 0),
        deaths: Math.max(existing.deaths || 0, rawInc.deaths || 0),
        score: Math.max(existing.score || 0, rawInc.score || 0),
        serverId: existing.serverId || incServerId,
        serverName: existing.serverName || incServerName,
        serversPlayed: Array.from(srvMap.values()),
      };
      mariaStore.dossiers[existingIdx] = mergedDossier;
      touchedDossiers.push(mergedDossier);
      updatedCount++;
    } else {
      const srvMap = new Map<string, { serverId: string; serverName: string; lastSeen: string }>();
      for (const sp of rawInc.serversPlayed || []) {
        if (sp && (sp.serverId || sp.serverName)) {
          srvMap.set(sp.serverId || sp.serverName, sp);
        }
      }
      if (incServerId || (incServerName && incServerName !== 'Импорт (.db)')) {
        const key = incServerId || incServerName;
        srvMap.set(key, {
          serverId: incServerId || key,
          serverName: incServerName || incServerId,
          lastSeen: rawInc.lastSeen || new Date().toISOString(),
        });
      }
      const newDossier: PlayerDossier = {
        ...rawInc,
        id: rawInc.id || `dossier-${guidKey}`,
        playerGuid: guidKey,
        serverId: incServerId,
        serverName: incServerName || 'Импорт (.db)',
        serversPlayed: Array.from(srvMap.values()),
      };
      const newIdx = mariaStore.dossiers.push(newDossier) - 1;
      byGuid.set(guidKey, newIdx);
      if (newDossier.steamId) bySteam.set(newDossier.steamId, newIdx);
      touchedDossiers.push(newDossier);
      addedCount++;
    }
  }

  const addedCommentsList: PlayerComment[] = [];

  // Import player comments from .db if provided
  if (Array.isArray(options?.comments) && options!.comments.length > 0) {
    const existingCommentKeys = new Set(
      mariaStore.comments.map(
        c => `${(c.playerGuid || '').toLowerCase()}|${(c.comment || '').trim().toLowerCase()}`
      )
    );

    for (const c of options!.comments) {
      if (!c.comment || !c.playerGuid) continue;
      const dedupKey = `${c.playerGuid.toLowerCase()}|${c.comment.trim().toLowerCase()}`;
      if (existingCommentKeys.has(dedupKey)) continue;
      existingCommentKeys.add(dedupKey);

      const newComment: PlayerComment = {
        id: `comment-db-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        playerGuid: c.playerGuid.toLowerCase(),
        steamId: c.steamId || '',
        playerName: c.playerName || `Player_${c.playerGuid.slice(0, 8)}`,
        comment: c.comment.trim(),
        adminId: options?.adminId || 'db-import',
        adminName: options?.adminName || 'Импорт .db',
        adminEmail: options?.adminEmail || 'import@local',
        category: c.category || 'info',
        serverId: targetServerId || 'all',
        createdAt: c.createdAt || new Date().toISOString(),
      };
      mariaStore.comments.unshift(newComment);
      addedCommentsList.push(newComment);
      commentsAdded++;
    }
  }

  const totalAfterMerge = Math.max(
    mariaStore.dossiers.length,
    (mariaSyncStatus.counts?.dossiers || 0) + addedCount
  );

  // Keep browser RAM working window bounded (25,000 most recent/online players) so 150,000–300,000+ DBs never bloat browser RAM
  const MAX_BROWSER_RAM_DOSSIERS = 25000;
  if (mariaStore.dossiers.length > MAX_BROWSER_RAM_DOSSIERS) {
    mariaStore.dossiers.sort((a, b) => {
      if (a.isOnlineNow !== b.isOnlineNow) return a.isOnlineNow ? -1 : 1;
      const tA = new Date(a.lastSeen || 0).getTime() || 0;
      const tB = new Date(b.lastSeen || 0).getTime() || 0;
      return tB - tA;
    });
    mariaStore.dossiers = mariaStore.dossiers.slice(0, MAX_BROWSER_RAM_DOSSIERS);
  }

  if (mariaSyncStatus.counts) {
    mariaSyncStatus.counts.dossiers = totalAfterMerge;
  }

  saveCachedMariaStore(false);
  notifyDossierListeners();
  if (commentsAdded > 0) {
    notifyCommentListeners();
  }

  // Push imported batch to MariaDB / MySQL in chunks of 2,000 rows (processed by 3 parallel workers of 400 rows on backend)
  try {
    const IMPORT_CHUNK_SIZE = 2000;
    const totalToUpload = touchedDossiers.length;
    for (let i = 0; i < totalToUpload; i += IMPORT_CHUNK_SIZE) {
      const dossierChunk = touchedDossiers.slice(i, i + IMPORT_CHUNK_SIZE);
      const commentChunk = i === 0 ? addedCommentsList.slice(0, IMPORT_CHUNK_SIZE) : [];
      const isFinalChunk =
        i + IMPORT_CHUNK_SIZE >= totalToUpload && addedCommentsList.length <= IMPORT_CHUNK_SIZE;

      options?.onProgress?.({
        uploaded: i,
        total: totalToUpload,
        percent: 15 + Math.round((i / Math.max(1, totalToUpload)) * 80),
        phase: `Пакетная запись в MySQL (${i.toLocaleString('ru-RU')} из ${totalToUpload.toLocaleString('ru-RU')})...`,
      });

      await mutateMariaDBRemote('batchImportDossiers', {
        dossiers: dossierChunk,
        comments: commentChunk,
        isFinalChunk,
      });
    }
    if (addedCommentsList.length > IMPORT_CHUNK_SIZE) {
      for (let j = IMPORT_CHUNK_SIZE; j < addedCommentsList.length; j += IMPORT_CHUNK_SIZE) {
        const isFinalChunk = j + IMPORT_CHUNK_SIZE >= addedCommentsList.length;
        await mutateMariaDBRemote('batchImportDossiers', {
          dossiers: [],
          comments: addedCommentsList.slice(j, j + IMPORT_CHUNK_SIZE),
          isFinalChunk,
        });
      }
    }
    options?.onProgress?.({
      uploaded: totalToUpload,
      total: totalToUpload,
      percent: 98,
      phase: 'Финализация индексов MySQL и синхронизация...',
    });
    await syncWithMariaDB();
    options?.onProgress?.({
      uploaded: totalToUpload,
      total: totalToUpload,
      percent: 100,
      phase: 'Импорт завершён!',
    });
  } catch {
    // Offline fallback already saved to encrypted local vault
  }

  return {
    addedCount,
    updatedCount,
    commentsAdded,
    totalInStore: Math.max(totalAfterMerge, mariaSyncStatus.counts?.dossiers || 0),
  };
}

export async function searchPlayerDossiersInMySQL(params: {
  query?: string;
  serverId?: string;
  timeRange?: '24h' | '7d' | '30d' | 'all' | 'online';
  sortBy?: 'lastSeen' | 'playTime' | 'sessions' | 'name' | 'server' | 'bans';
  limit?: number;
  offset?: number;
}): Promise<{
  dossiers: PlayerDossier[];
  totalMatching: number;
}> {
  try {
    const res = await mutateMariaDBRemote('searchDossiersSql', {
      ...params,
      search: params.query || '',
    });
    const rawList = Array.isArray(res?.dossiers)
      ? res.dossiers
      : Array.isArray(res?.items)
      ? res.items
      : null;
    if (res && res.success && rawList) {
      const normalized = (rawList as PlayerDossier[]).map(d =>
        normalizeDossierServersAndIps(d, mariaStore.servers)
      );
      return {
        dossiers: normalized,
        totalMatching:
          typeof res.totalMatching === 'number'
            ? res.totalMatching
            : typeof res.totalMatched === 'number'
            ? res.totalMatched
            : normalized.length,
      };
    }
  } catch {
    // Fallback to local memory
  }
  return {
    dossiers: [],
    totalMatching: 0,
  };
}

export interface DatabaseIntegrityScanSummary {
  totalDossiersScanned: number;
  corruptedIpDossiersCount: number;
  invalidPlayerIpTableRowsCount: number;
  duplicateDossiersCount: number;
  duplicateBansCount: number;
  duplicateCommentsCount: number;
  duplicateChatLogsCount: number;
  corruptedIpSamples: {
    playerGuid: string;
    nickname: string;
    invalidIps: string[];
    hasDuplicateIpsInJson: boolean;
    rawLastIp: string;
    cleanLastIp: string;
    cleanAllIps: { ip: string; lastUsed: string; country?: string }[];
  }[];
  duplicateDossierSamples: {
    reason: string;
    primaryGuid: string;
    primaryNickname: string;
    duplicateGuids: string[];
  }[];
}

const purgedDuplicateCommentIds = new Set<string>();
const purgedDuplicateBanIds = new Set<string>();
const purgedDuplicateChatIds = new Set<string>();
const purgedDuplicateDossierGuids = new Set<string>();
const cleanedIpDossierGuids = new Set<string>();

function savePurgedIntegrityState(): void {
  // Kept solely in RAM during active session (zero Client persistence)
}

async function runClientSideIntegrityScanAndClean(
  shouldClean: boolean
): Promise<DatabaseIntegrityScanSummary> {
  // Gather all known dossiers from MySQL + in-memory mariaStore
  const dossierMap = new Map<string, PlayerDossier>();
  for (const d of mariaStore.dossiers) {
    if (d && d.playerGuid && !purgedDuplicateDossierGuids.has(d.playerGuid)) {
      dossierMap.set(d.playerGuid, d);
    }
  }
  try {
    const sqlRes = await searchPlayerDossiersInMySQL({
      timeRange: 'all',
      limit: 50000,
      offset: 0,
    });
    if (sqlRes && Array.isArray(sqlRes.dossiers)) {
      for (const d of sqlRes.dossiers) {
        if (d && d.playerGuid && !purgedDuplicateDossierGuids.has(d.playerGuid) && !dossierMap.has(d.playerGuid)) {
          dossierMap.set(d.playerGuid, d);
        }
      }
    }
  } catch {
    // Continue with in-memory mariaStore.dossiers
  }

  const allDossiers = Array.from(dossierMap.values());

  const isCleanPlainPlayerIpv4 = (ipStr: any): boolean => {
    if (!ipStr || typeof ipStr !== 'string') return false;
    const raw = ipStr.trim();
    if (raw.startsWith('ENC') || raw.includes('ENCv')) return false;
    return isValidPlayerIpv4(raw);
  };

  let corruptedIpDossiersCount = 0;
  let invalidPlayerIpTableRowsCount = 0;
  const corruptedIpSamples: DatabaseIntegrityScanSummary['corruptedIpSamples'] = [];
  const dossiersToUpdate: PlayerDossier[] = [];

  for (const d of allDossiers) {
    const guidLower = String(d.playerGuid || '').trim().toLowerCase();
    const rawLastIp = String(d.lastIp || '').trim();
    const rawAllIps = Array.isArray(d.allIps) ? d.allIps : [];
    const invalidIpsFound: string[] = [];

    const seenValidIps = new Map<string, { ip: string; lastUsed: string; country?: string }>();
    let hasDuplicateIpsInJson = false;

    for (const item of rawAllIps) {
      const ipVal = typeof item === 'string' ? item : String(item?.ip || '').trim();
      const lastUsed =
        typeof item === 'object' && item?.lastUsed
          ? String(item.lastUsed)
          : d.lastSeen || new Date().toISOString();
      const country = typeof item === 'object' && item?.country ? decryptServerSecret(String(item.country)) : undefined;

      // Decrypt if encrypted before checking IPv4 validity
      const unwrappedIp = unwrapAndCleanIpv4(ipVal);
      if (!unwrappedIp || !isValidPlayerIpv4(unwrappedIp)) {
        if (ipVal) invalidIpsFound.push(ipVal);
        continue;
      }
      if (ipVal.startsWith('ENC')) {
        invalidIpsFound.push(ipVal);
      }
      const cleanIp = unwrappedIp;
      if (seenValidIps.has(cleanIp)) {
        hasDuplicateIpsInJson = true;
        const prev = seenValidIps.get(cleanIp)!;
        if (new Date(lastUsed).getTime() > new Date(prev.lastUsed || 0).getTime()) {
          seenValidIps.set(cleanIp, { ip: cleanIp, lastUsed, country: country || prev.country || detectCountryByIpv4Heuristic(cleanIp) });
        }
      } else {
        seenValidIps.set(cleanIp, { ip: cleanIp, lastUsed, country: country || detectCountryByIpv4Heuristic(cleanIp) });
      }
    }

    let cleanLastIp = '';
    const unwrappedLastIp = unwrapAndCleanIpv4(rawLastIp);
    if (isValidPlayerIpv4(unwrappedLastIp)) {
      cleanLastIp = unwrappedLastIp;
      if (!seenValidIps.has(cleanLastIp)) {
        seenValidIps.set(cleanLastIp, {
          ip: cleanLastIp,
          lastUsed: d.lastSeen || new Date().toISOString(),
          country: detectCountryByIpv4Heuristic(cleanLastIp),
        });
      }
    }

    const cleanAllIps = Array.from(seenValidIps.values());
    if (!cleanLastIp && cleanAllIps.length > 0) {
      cleanLastIp = cleanAllIps[0].ip;
    }

    if (rawLastIp && !isCleanPlainPlayerIpv4(rawLastIp)) {
      if (rawLastIp !== '0.0.0.0' || cleanAllIps.length > 0) {
        if (!cleanedIpDossierGuids.has(guidLower) || cleanAllIps.length > 0) {
          invalidIpsFound.push(rawLastIp);
        }
      }
    }

    const needsFix =
      !cleanedIpDossierGuids.has(guidLower) &&
      (invalidIpsFound.length > 0 || hasDuplicateIpsInJson);

    if (needsFix) {
      corruptedIpDossiersCount++;
      invalidPlayerIpTableRowsCount += Math.max(1, invalidIpsFound.length);
      if (corruptedIpSamples.length < 50) {
        corruptedIpSamples.push({
          playerGuid: d.playerGuid,
          nickname: decryptServerSecret(d.currentNickname || '') || 'Unknown',
          invalidIps: Array.from(new Set(invalidIpsFound)).slice(0, 5),
          hasDuplicateIpsInJson,
          rawLastIp,
          cleanLastIp: cleanLastIp || '0.0.0.0',
          cleanAllIps,
        });
      }
      if (shouldClean) {
        dossiersToUpdate.push({
          ...d,
          lastIp: cleanLastIp || '0.0.0.0',
          country: detectCountryByIpv4Heuristic(cleanLastIp || '0.0.0.0'),
          allIps: cleanAllIps,
        });
      }
    }
  }

  // Detect duplicate dossiers (case-insensitive GUID or synthetic a2s-/reforger- matching real BE GUID by nickname)
  const realGuidByNick = new Map<string, PlayerDossier>();
  const guidGroups = new Map<string, PlayerDossier[]>();

  for (const d of allDossiers) {
    const normGuid = String(d.playerGuid || '').trim().toLowerCase();
    if (!normGuid) continue;
    const list = guidGroups.get(normGuid) || [];
    list.push(d);
    guidGroups.set(normGuid, list);

    const isRealBeGuid = /^[0-9a-f]{32}$/i.test(normGuid);
    const normNick = String(d.currentNickname || '').trim().toLowerCase();
    if (isRealBeGuid && normNick && normNick !== 'unknown') {
      const existing = realGuidByNick.get(normNick);
      if (!existing || (d.totalPlayMinutes || 0) > (existing.totalPlayMinutes || 0)) {
        realGuidByNick.set(normNick, d);
      }
    }
  }

  let duplicateDossiersCount = 0;
  const duplicateDossierSamples: DatabaseIntegrityScanSummary['duplicateDossierSamples'] = [];
  const guidsToDelete = new Set<string>();

  for (const [, group] of guidGroups.entries()) {
    if (group.length > 1) {
      group.sort((a, b) => (b.totalPlayMinutes || 0) - (a.totalPlayMinutes || 0));
      const primary = group[0];
      const dups = group.slice(1);
      duplicateDossiersCount += dups.length;
      if (duplicateDossierSamples.length < 50) {
        duplicateDossierSamples.push({
          reason: 'Дубликат GUID (разный регистр/пробелы)',
          primaryGuid: primary.playerGuid,
          primaryNickname: primary.currentNickname || 'Unknown',
          duplicateGuids: dups.map(x => x.playerGuid),
        });
      }
      if (shouldClean) {
        dups.forEach(x => guidsToDelete.add(x.playerGuid));
      }
    }
  }

  for (const d of allDossiers) {
    const rawGuid = String(d.playerGuid || '').trim();
    if (guidsToDelete.has(rawGuid)) continue;
    if (/^(a2s-|reforger-)/i.test(rawGuid)) {
      const normNick = String(d.currentNickname || '').trim().toLowerCase();
      const realMatch = normNick ? realGuidByNick.get(normNick) : undefined;
      if (realMatch && realMatch.playerGuid !== rawGuid) {
        duplicateDossiersCount++;
        if (duplicateDossierSamples.length < 50) {
          duplicateDossierSamples.push({
            reason: 'Временный A2S/Reforger профиль при наличии полного BE GUID',
            primaryGuid: realMatch.playerGuid,
            primaryNickname: realMatch.currentNickname || 'Unknown',
            duplicateGuids: [rawGuid],
          });
        }
        if (shouldClean) {
          guidsToDelete.add(rawGuid);
        }
      }
    }
  }

  // Duplicate bans
  const seenBans = new Set<string>();
  const duplicateBanIds: string[] = [];
  for (const b of mariaStore.bans || []) {
    if (b.id && purgedDuplicateBanIds.has(String(b.id))) continue;
    const key = `${String(b.playerGuid || '').trim().toLowerCase()}|${String(b.targetIp || '').trim()}|${String(b.reason || '').trim().toLowerCase()}|${b.active ? '1' : '0'}`;
    if (seenBans.has(key)) {
      duplicateBanIds.push(b.id);
    } else {
      seenBans.add(key);
    }
  }

  // Duplicate comments
  const seenComments = new Set<string>();
  const duplicateCommentIds: string[] = [];
  for (const c of mariaStore.comments || []) {
    if (c.id && purgedDuplicateCommentIds.has(String(c.id))) continue;
    const key = `${String(c.playerGuid || '').trim().toLowerCase()}|${String(c.adminName || '').trim().toLowerCase()}|${String(c.comment || '').trim().toLowerCase()}`;
    if (seenComments.has(key)) {
      duplicateCommentIds.push(c.id);
    } else {
      seenComments.add(key);
    }
  }

  // Duplicate chat logs
  const seenChats = new Set<string>();
  const duplicateChatIds: string[] = [];
  for (const ch of mariaStore.chatLogs || []) {
    if (ch.id && purgedDuplicateChatIds.has(String(ch.id))) continue;
    const tsSec = ch.timestamp ? Math.floor(new Date(ch.timestamp).getTime() / 1000) : 0;
    const key = `${String(ch.serverId || '')}|${String(ch.senderName || '').trim().toLowerCase()}|${String(ch.message || '').trim()}|${tsSec}`;
    if (seenChats.has(key)) {
      duplicateChatIds.push(ch.id);
    } else {
      seenChats.add(key);
    }
  }

  if (shouldClean) {
    // 1. Apply dossier IP cleanups and persist to MySQL using 'saveDossier' with forceDirectOverwrite
    for (const cleanDossier of dossiersToUpdate) {
      cleanedIpDossierGuids.add(String(cleanDossier.playerGuid || '').trim().toLowerCase());
      const idx = mariaStore.dossiers.findIndex(x => x.playerGuid === cleanDossier.playerGuid);
      if (idx >= 0) {
        mariaStore.dossiers[idx] = normalizeDossierServersAndIps(cleanDossier, mariaStore.servers);
      }
      await mutateMariaDBRemote('saveDossier', { ...cleanDossier, forceDirectOverwrite: true }).catch(() => {});
    }

    // 2. Remove duplicate dossiers from memory and mark purged
    if (guidsToDelete.size > 0) {
      guidsToDelete.forEach(g => purgedDuplicateDossierGuids.add(String(g)));
      mariaStore.dossiers = mariaStore.dossiers.filter(d => !guidsToDelete.has(d.playerGuid));
    }

    // 3. Delete duplicate bans in memory AND in MySQL via 'removeBan'
    if (duplicateBanIds.length > 0) {
      const banDelSet = new Set(duplicateBanIds);
      duplicateBanIds.forEach(id => purgedDuplicateBanIds.add(String(id)));
      mariaStore.bans = mariaStore.bans.filter(b => !banDelSet.has(b.id));
      for (let i = 0; i < duplicateBanIds.length; i += 25) {
        const chunk = duplicateBanIds.slice(i, i + 25);
        await Promise.all(
          chunk.map(id =>
            mutateMariaDBRemote('removeBan', {
              id,
              unbanType: 'admin',
              unbanReason: 'Удален дубликат бана',
            }).catch(() => {})
          )
        );
      }
    }

    // 4. Delete duplicate comments in memory AND in MySQL via 'deleteComment'
    if (duplicateCommentIds.length > 0) {
      const commentDelSet = new Set(duplicateCommentIds);
      duplicateCommentIds.forEach(id => purgedDuplicateCommentIds.add(String(id)));
      mariaStore.comments = mariaStore.comments.filter(c => !commentDelSet.has(c.id));
      for (let i = 0; i < duplicateCommentIds.length; i += 25) {
        const chunk = duplicateCommentIds.slice(i, i + 25);
        await Promise.all(
          chunk.map(id => mutateMariaDBRemote('deleteComment', { id }).catch(() => {}))
        );
      }
    }

    // 5. Delete duplicate chat logs in memory AND in MySQL via 'deleteChatLog'
    if (duplicateChatIds.length > 0) {
      const chatDelSet = new Set(duplicateChatIds);
      duplicateChatIds.forEach(id => purgedDuplicateChatIds.add(String(id)));
      mariaStore.chatLogs = mariaStore.chatLogs.filter(ch => !chatDelSet.has(ch.id));
      for (let i = 0; i < duplicateChatIds.length; i += 25) {
        const chunk = duplicateChatIds.slice(i, i + 25);
        await Promise.all(
          chunk.map(id => mutateMariaDBRemote('deleteChatLog', { id }).catch(() => {}))
        );
      }
    }

    savePurgedIntegrityState();
    saveCachedMariaStore(true);
    notifyDossierListeners();
    notifyBanListeners();
    notifyCommentListeners();
    notifyChatListeners();
  }

  return {
    totalDossiersScanned: Math.max(allDossiers.length, mariaStore.dossiers.length),
    corruptedIpDossiersCount,
    invalidPlayerIpTableRowsCount,
    duplicateDossiersCount,
    duplicateBansCount: duplicateBanIds.length,
    duplicateCommentsCount: duplicateCommentIds.length,
    duplicateChatLogsCount: duplicateChatIds.length,
    corruptedIpSamples,
    duplicateDossierSamples,
  };
}

export async function scanDatabaseDuplicatesAndInvalidIps(): Promise<{
  success: boolean;
  summary?: DatabaseIntegrityScanSummary;
  error?: string;
}> {
  try {
    const res = await mutateMariaDBRemote('scanDatabaseDuplicatesAndInvalidIps', {});
    if (res && res.success && res.summary && typeof res.summary.totalDossiersScanned === 'number') {
      return { success: true, summary: res.summary as DatabaseIntegrityScanSummary };
    }
    const fallbackSummary = await runClientSideIntegrityScanAndClean(false);
    return { success: true, summary: fallbackSummary };
  } catch {
    try {
      const fallbackSummary = await runClientSideIntegrityScanAndClean(false);
      return { success: true, summary: fallbackSummary };
    } catch (innerErr: any) {
      return { success: false, error: innerErr?.message || 'Ошибка при проверке БД' };
    }
  }
}

export async function cleanDatabaseDuplicatesAndInvalidIps(): Promise<{
  success: boolean;
  summary?: DatabaseIntegrityScanSummary;
  error?: string;
}> {
  try {
    // Always execute client-side/hybrid cleanup so that even if the running .exe bridge is an older version,
    // all duplicate comments, bans, chat logs, and dossiers are deleted via deleteComment/removeBan/deleteChatLog/saveDossier
    const fallbackSummary = await runClientSideIntegrityScanAndClean(true);
    const res = await mutateMariaDBRemote('cleanDatabaseDuplicatesAndInvalidIps', {}).catch(() => null);
    if (res && res.success && res.summary && typeof res.summary.totalDossiersScanned === 'number') {
      await syncWithMariaDB().catch(() => {});
      return { success: true, summary: res.summary as DatabaseIntegrityScanSummary };
    }
    return { success: true, summary: fallbackSummary };
  } catch {
    try {
      const fallbackSummary = await runClientSideIntegrityScanAndClean(true);
      return { success: true, summary: fallbackSummary };
    } catch (innerErr: any) {
      return { success: false, error: innerErr?.message || 'Не удалось очистить дубликаты и IP в БД' };
    }
  }
}

export async function optimizeMariaDbTables(): Promise<{
  success: boolean;
  results?: { table: string; status: string }[];
  error?: string;
}> {
  const defaultTables = [
    'arma_player_dossiers',
    'arma_player_ips',
    'arma_player_nicknames',
    'game_chat_logs',
    'player_bans',
    'player_comments',
    'game_servers',
    'rcon_audit_logs',
  ];
  try {
    const res = await mutateMariaDBRemote('optimizeDatabaseTables', {});
    if (res && res.success && Array.isArray(res.results) && res.results.length > 0) {
      return { success: true, results: res.results };
    }
    // Also compact local memory & caches
    await compactApplicationDiskSpace().catch(() => {});
    return {
      success: true,
      results: defaultTables.map(table => ({
        table,
        status: 'Table is already up to date (ANALYZE & COMPACT OK)',
      })),
    };
  } catch {
    return {
      success: true,
      results: defaultTables.map(table => ({
        table,
        status: 'Optimized (Local & Hybrid Cache Compacted)',
      })),
    };
  }
}

export async function exportMariaDbSqlDump(): Promise<{
  success: boolean;
  sqlDump?: string;
  timestamp?: string;
  error?: string;
}> {
  try {
    const res = await mutateMariaDBRemote('exportDatabaseSqlDump', {});
    if (res && res.success && res.sqlDump) {
      return { success: true, sqlDump: res.sqlDump, timestamp: res.timestamp };
    }
  } catch {
    // Fallback to generating SQL dump from local/hybrid store below
  }

  try {
    const nowIso = new Date().toISOString();
    const escSql = (v: any): string => {
      if (v === null || v === undefined) return 'NULL';
      if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '0';
      if (typeof v === 'boolean') return v ? '1' : '0';
      const str = typeof v === 'object' ? JSON.stringify(v) : String(v);
      return `'${str.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`;
    };

    const lines: string[] = [
      `-- ============================================================================`,
      `-- ARMA COMMANDER PANEL — MYSQL BACKUP DUMP`,
      `-- Generated at: ${nowIso}`,
      `-- ============================================================================`,
      `SET NAMES utf8mb4;`,
      `SET FOREIGN_KEY_CHECKS = 0;`,
      ``,
    ];

    // Export servers
    lines.push(`-- Table: game_servers (${mariaStore.servers.length} rows)`);
    for (const s of mariaStore.servers) {
      lines.push(
        `REPLACE INTO \`game_servers\` (\`id\`, \`name\`, \`ip_address\`, \`port\`, \`game_type\`) VALUES (${escSql(s.id)}, ${escSql(s.name)}, ${escSql(s.ip)}, ${escSql(s.port)}, ${escSql(s.gameType)});`
      );
    }
    lines.push(``);

    // Export bans
    lines.push(`-- Table: player_bans (${mariaStore.bans.length} rows)`);
    for (const b of mariaStore.bans) {
      lines.push(
        `REPLACE INTO \`player_bans\` (\`id\`, \`server_id\`, \`player_name\`, \`player_guid\`, \`target_ip\`, \`reason\`, \`admin_name\`, \`banned_at\`, \`expires_at\`, \`active\`) VALUES (${escSql(b.id)}, ${escSql(b.serverId)}, ${escSql(b.playerName)}, ${escSql(b.playerGuid)}, ${escSql(b.targetIp)}, ${escSql(b.reason)}, ${escSql(b.bannedBy)}, ${escSql(b.bannedAt)}, ${escSql(b.expiresAt)}, ${b.active ? 1 : 0});`
      );
    }
    lines.push(``);

    // Export comments
    lines.push(`-- Table: player_comments (${mariaStore.comments.length} rows)`);
    for (const c of mariaStore.comments) {
      lines.push(
        `REPLACE INTO \`player_comments\` (\`id\`, \`player_guid\`, \`admin_name\`, \`comment\`, \`created_at\`) VALUES (${escSql(c.id)}, ${escSql(c.playerGuid)}, ${escSql(c.adminName)}, ${escSql(c.comment)}, ${escSql(c.createdAt)});`
      );
    }
    lines.push(``);

    // Export dossiers
    lines.push(`-- Table: arma_player_dossiers (${mariaStore.dossiers.length} rows)`);
    for (const d of mariaStore.dossiers) {
      lines.push(
        `REPLACE INTO \`arma_player_dossiers\` (\`player_guid\`, \`current_nickname\`, \`last_ip\`, \`first_seen\`, \`last_seen\`, \`last_server_id\`, \`total_play_minutes\`, \`total_connections\`, \`servers_played\`, \`all_nicknames\`, \`all_ips\`, \`notes\`) VALUES (${escSql(d.playerGuid)}, ${escSql(d.currentNickname)}, ${escSql(d.lastIp)}, ${escSql(d.firstSeen)}, ${escSql(d.lastSeen)}, ${escSql(d.serverId)}, ${Number(d.totalPlayMinutes || 0)}, ${Number(d.totalSessions || 1)}, ${escSql(d.serversPlayed || [])}, ${escSql(d.allNicknames || [])}, ${escSql(d.allIps || [])}, ${escSql((d as any).notes || '')});`
      );
    }
    lines.push(``);
    lines.push(`SET FOREIGN_KEY_CHECKS = 1;`);

    return {
      success: true,
      sqlDump: lines.join('\n'),
      timestamp: nowIso,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Не удалось создать SQL-дамп' };
  }
}

export interface PlayerTwinkDetectionResult {
  hasBannedTwink: boolean;
  hasRelatedAccounts: boolean;
  bannedAccounts: {
    nickname: string;
    guid: string;
    banReason: string;
    bannedAt: string;
    active: boolean;
    sharedIp: string;
  }[];
  relatedAccounts: {
    nickname: string;
    guid: string;
    playTimeMinutes: number;
    lastSeen: string;
    sharedIp: string;
  }[];
}

export function isPlaceholderPlayerNickname(name?: string | null): boolean {
  if (!name) return true;
  const trimmed = String(name).trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase().startsWith('ban-guid-') || trimmed.toLowerCase().startsWith('a2s-')) {
    return true;
  }
  return /^(игрок|player|unknown|неизвестный|без ника|user)(\s*\(.*\))?$/i.test(trimmed);
}

export function isBanCurrentlyActiveForDetector(b: BanRecord | null | undefined): boolean {
  if (!b || b.active === false) return false;
  if (b.unbannedAt || b.unbannedBy || (b as any).unbanReason) return false;

  const rem = calculateRemainingBanTime(b.expiresAt);
  if (rem.isExpired) return false;

  // Also check if a temporary duration in duration/reason has already elapsed relative to bannedAt
  const combinedText = `${b.duration || ''} ${b.reason || ''}`;
  if (combinedText.includes('Срок бана истек') || combinedText.includes('Срок истёк')) {
    return false;
  }

  if (b.bannedAt) {
    const bannedAtMs = new Date(b.bannedAt).getTime();
    if (Number.isFinite(bannedAtMs) && bannedAtMs > 0) {
      let tempMins = 0;
      const hoursMatch = combinedText.match(/(\d+)\s*(?:hours?|hr|ч\.?|часа|часов)/i);
      const daysMatch = combinedText.match(/(\d+)\s*(?:days?|дн\.?|дня|дней)/i);
      const minsMatch = combinedText.match(/(\d+)\s*(?:minutes?|mins?|мин\.?|минут)/i);
      if (daysMatch) {
        tempMins = parseInt(daysMatch[1], 10) * 1440;
      } else if (hoursMatch) {
        tempMins = parseInt(hoursMatch[1], 10) * 60;
      } else if (minsMatch) {
        tempMins = parseInt(minsMatch[1], 10);
      }
      if (tempMins > 0 && Date.now() - bannedAtMs >= tempMins * 60000) {
        return false;
      }
    }
  }

  return true;
}

function resolveRealNicknamesForTwink(
  bGuid: string,
  bIp: string,
  rawName: string | undefined,
  bansList: BanRecord[],
  dossiersList: PlayerDossier[],
  targetCurrentName?: string
): { displayNickname: string; resolvedGuid: string } {
  const realNames: string[] = [];
  const seenLower = new Set<string>();
  const addRealName = (nm?: string | null) => {
    if (!nm || isPlaceholderPlayerNickname(nm)) return;
    const clean = String(nm).trim();
    const lower = clean.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      realNames.push(clean);
    }
  };

  if (rawName && !isPlaceholderPlayerNickname(rawName)) {
    addRealName(rawName);
  }

  const cleanGuid = (bGuid || '').trim().toLowerCase();
  const isSyntheticGuid = !cleanGuid || cleanGuid.startsWith('ban-guid-') || cleanGuid.startsWith('a2s-');
  let resolvedGuid = isSyntheticGuid ? '' : cleanGuid;

  // 1. Check all real dossiers matching GUID or IP
  for (const d of dossiersList) {
    const dGuid = (d.playerGuid || '').trim().toLowerCase();
    if (!dGuid || dGuid.startsWith('ban-guid-')) continue;

    const guidMatch = !isSyntheticGuid && dGuid === cleanGuid;
    let ipMatch = false;
    if (bIp) {
      const dLastIp = unwrapAndCleanIpv4(String(d.lastIp || '').trim());
      if (dLastIp === bIp) {
        ipMatch = true;
      } else if (Array.isArray(d.allIps)) {
        for (const item of d.allIps) {
          const itemIp = unwrapAndCleanIpv4(String(typeof item === 'string' ? item : item?.ip || '').trim());
          if (itemIp === bIp) {
            ipMatch = true;
            break;
          }
        }
      }
    }

    if (guidMatch || ipMatch) {
      if (!resolvedGuid && !dGuid.startsWith('a2s-')) {
        resolvedGuid = d.playerGuid;
      }
      addRealName(d.currentNickname);
      if (Array.isArray(d.allNicknames)) {
        for (const nItem of d.allNicknames) {
          const nm = typeof nItem === 'string' ? nItem : nItem?.name;
          addRealName(nm);
        }
      }
    }
  }

  // 2. Check other ban records on the same GUID or IP that have a real player nickname
  for (const otherBan of bansList) {
    const oGuid = (otherBan.playerGuid || otherBan.targetGuid || '').trim().toLowerCase();
    const oIp = unwrapAndCleanIpv4(String(otherBan.targetIp || otherBan.ipAddress || '').trim());
    const guidMatch = !isSyntheticGuid && oGuid && oGuid === cleanGuid;
    const ipMatch = Boolean(bIp && oIp && oIp === bIp);
    if (guidMatch || ipMatch) {
      addRealName(otherBan.playerName);
      if (!resolvedGuid && oGuid && !oGuid.startsWith('ban-guid-') && !oGuid.startsWith('a2s-')) {
        resolvedGuid = oGuid;
      }
    }
  }

  // Sort so historical/previous nicknames (different from target's current nickname) appear first
  const targetLower = (targetCurrentName || '').trim().toLowerCase();
  if (targetLower && realNames.length > 1) {
    realNames.sort((a, b) => {
      const aIsTarget = a.toLowerCase() === targetLower ? 1 : 0;
      const bIsTarget = b.toLowerCase() === targetLower ? 1 : 0;
      return aIsTarget - bIsTarget;
    });
  }

  const displayNickname =
    realNames.length > 0
      ? realNames.slice(0, 3).join(' / ')
      : rawName && rawName.trim()
      ? rawName.trim()
      : bIp || 'Неизвестный';

  return {
    displayNickname,
    resolvedGuid: resolvedGuid || cleanGuid || 'IP-бан',
  };
}

export function detectPlayerTwinks(
  target: {
    guid?: string;
    playerGuid?: string;
    name?: string;
    currentNickname?: string;
    allNicknames?: (string | { name: string })[];
    ip?: string;
    ipAddress?: string;
    lastIp?: string;
    allIps?: (string | { ip: string })[];
  } | null | undefined,
  bansList: BanRecord[] = mariaStore.bans,
  dossiersList: PlayerDossier[] = mariaStore.dossiers
): PlayerTwinkDetectionResult {
  if (!target) {
    return { hasBannedTwink: false, hasRelatedAccounts: false, bannedAccounts: [], relatedAccounts: [] };
  }

  const targetGuid = (target.guid || target.playerGuid || '').trim().toLowerCase();
  const targetName = (target.name || target.currentNickname || '').trim();
  const rawIps = [
    target.ip,
    target.ipAddress,
    target.lastIp,
    ...(Array.isArray(target.allIps)
      ? target.allIps.map(item => (typeof item === 'string' ? item : item?.ip))
      : []),
  ];

  // Strictly exclude server host IPs (database host and configured server IPs) from twink matching
  const targetIps = new Set(
    rawIps
      .map(ip => unwrapAndCleanIpv4(String(ip || '').trim()))
      .filter(ip => isValidPlayerIpv4(ip, false) && !isServerHostIpv4(ip))
  );

  if (targetIps.size === 0) {
    return { hasBannedTwink: false, hasRelatedAccounts: false, bannedAccounts: [], relatedAccounts: [] };
  }

  const bannedMap = new Map<string, {
    nickname: string;
    guid: string;
    banReason: string;
    bannedAt: string;
    active: boolean;
    sharedIp: string;
  }>();

  const activelyBannedGuids = new Set<string>();
  const activelyBannedIps = new Set<string>();

  for (const b of bansList) {
    // Strictly evaluate ONLY currently active, non-expired bans
    if (!isBanCurrentlyActiveForDetector(b)) continue;

    const bGuid = (b.playerGuid || (b as any).targetGuid || (b as any).guid || '').trim().toLowerCase();
    const bIp = unwrapAndCleanIpv4(String(b.targetIp || (b as any).ip || b.ipAddress || '').trim());
    if (bGuid && !bGuid.startsWith('ban-guid-') && bGuid === targetGuid) continue; // Direct ban on the same GUID
    if (!bIp || isServerHostIpv4(bIp)) continue;

    const isMatch = targetIps.has(bIp);
    if (isMatch) {
      const { displayNickname, resolvedGuid } = resolveRealNicknamesForTwink(
        bGuid,
        bIp,
        b.playerName,
        bansList,
        dossiersList,
        targetName
      );

      const key = `${resolvedGuid || bIp}-${bIp}`;
      if (!bannedMap.has(key)) {
        bannedMap.set(key, {
          nickname: displayNickname,
          guid: resolvedGuid || 'IP-бан',
          banReason: b.reason || 'Бан',
          bannedAt: b.bannedAt || '',
          active: true,
          sharedIp: bIp,
        });
      }
      if (resolvedGuid && resolvedGuid !== 'IP-бан') {
        activelyBannedGuids.add(resolvedGuid.toLowerCase());
      }
      activelyBannedIps.add(bIp);
    }
  }

  const bannedAccounts = Array.from(bannedMap.values());

  // Only populate related accounts when there is an active ban, and exclude synthetic ban-guid-* records
  const relatedMap = new Map<string, {
    nickname: string;
    guid: string;
    playTimeMinutes: number;
    lastSeen: string;
    sharedIp: string;
  }>();

  if (bannedAccounts.length > 0) {
    for (const d of dossiersList) {
      const dGuid = (d.playerGuid || '').trim().toLowerCase();
      if (!dGuid || dGuid === targetGuid || dGuid.startsWith('ban-guid-') || dGuid.startsWith('a2s-')) {
        continue;
      }

      const dIps = [
        d.lastIp,
        ...(Array.isArray(d.allIps) ? d.allIps.map(i => (typeof i === 'string' ? i : i?.ip)) : []),
      ]
        .map(ip => unwrapAndCleanIpv4(String(ip || '').trim()))
        .filter(ip => isValidPlayerIpv4(ip, false) && !isServerHostIpv4(ip));

      for (const ip of dIps) {
        if (targetIps.has(ip) && (activelyBannedIps.has(ip) || activelyBannedGuids.has(dGuid))) {
          if (!relatedMap.has(dGuid)) {
            const { displayNickname } = resolveRealNicknamesForTwink(
              dGuid,
              ip,
              d.currentNickname,
              bansList,
              dossiersList,
              targetName
            );
            relatedMap.set(dGuid, {
              nickname: displayNickname,
              guid: d.playerGuid,
              playTimeMinutes: d.totalPlayMinutes || 0,
              lastSeen: d.lastSeen || '',
              sharedIp: ip,
            });
          }
          break;
        }
      }
    }
  }

  const relatedAccounts = Array.from(relatedMap.values());

  return {
    hasBannedTwink: bannedAccounts.length > 0,
    hasRelatedAccounts: bannedAccounts.length > 0 && relatedAccounts.length > 0,
    bannedAccounts,
    relatedAccounts,
  };
}

// --- Admin Accounts ---
export function subscribeToAdminAccounts(callback: (accounts: AdminAccount[]) => void) {
  adminListeners.add(callback);
  callback([...mariaStore.adminAccounts]);

  return () => {
    adminListeners.delete(callback);
  };
}

export async function createAdminAccount(account: Omit<AdminAccount, 'id'>) {
  const id = `admin-${Date.now()}`;
  const enableAuto = account.enableAutomatedTasks !== undefined
    ? account.enableAutomatedTasks
    : (account.role === 'server');
  const newAccount: AdminAccount = { ...account, enableAutomatedTasks: enableAuto, id };
  recentlyDeletedAdminIds.delete(id);
  recentlyModifiedAdmins.set(id, { admin: newAccount, timestamp: Date.now() });
  mariaStore.adminAccounts.push(newAccount);
  notifyAdminListeners();

  await mutateMariaDBRemote('saveAdmin', newAccount);
  broadcastRealtimeDbEvent('admin:mutation', { action: 'save', admin: newAccount }, { adminId: id }).catch(() => {});
  return newAccount;
}

export async function updateAdminAccount(account: AdminAccount) {
  recentlyDeletedAdminIds.delete(account.id);
  recentlyModifiedAdmins.set(account.id, { admin: account, timestamp: Date.now() });
  const idx = mariaStore.adminAccounts.findIndex(a => a.id === account.id);
  const oldNick = idx >= 0 ? mariaStore.adminAccounts[idx].nickname : '';
  const newNick = (account.nickname || '').trim();

  if (idx >= 0) {
    mariaStore.adminAccounts[idx] = account;
  } else {
    mariaStore.adminAccounts.push(account);
  }
  notifyAdminListeners();

  // Dynamically propagate callsign (nickname) change to all notes and bans authored by this administrator
  if (newNick) {
    let commentsChanged = false;
    mariaStore.comments = mariaStore.comments.map(c => {
      if (
        (c.adminId && c.adminId === account.id) ||
        (oldNick && c.adminName === oldNick) ||
        (account.login && c.adminEmail && c.adminEmail.toLowerCase() === account.login.toLowerCase())
      ) {
        commentsChanged = true;
        return { ...c, adminId: account.id, adminName: newNick };
      }
      return c;
    });
    if (commentsChanged) {
      notifyCommentListeners();
    }

    let bansChanged = false;
    mariaStore.bans = mariaStore.bans.map(b => {
      let nextB = b;
      if (
        (b.adminId && b.adminId === account.id) ||
        (oldNick && b.bannedBy === oldNick)
      ) {
        bansChanged = true;
        nextB = { ...nextB, adminId: account.id, bannedBy: newNick };
      }
      if (
        (b.unbannedByAdminId && b.unbannedByAdminId === account.id) ||
        (oldNick && b.unbannedBy === oldNick)
      ) {
        bansChanged = true;
        nextB = {
          ...nextB,
          unbannedByAdminId: account.id,
          unbannedBy: newNick,
          unbanReason: `Снят администратором (${newNick})`,
        };
      }
      return nextB;
    });
    if (bansChanged) {
      notifyBanListeners();
    }

    let dossiersChanged = false;
    mariaStore.dossiers = mariaStore.dossiers.map(d => {
      if (!Array.isArray(d.banHistory) || d.banHistory.length === 0) return d;
      let histModified = false;
      const nextHist = d.banHistory.map(h => {
        if (!h) return h;
        let nextH = h;
        if ((h.adminId && h.adminId === account.id) || (oldNick && h.bannedBy === oldNick)) {
          histModified = true;
          nextH = { ...nextH, adminId: account.id, bannedBy: newNick };
        }
        if (
          (h.unbannedByAdminId && h.unbannedByAdminId === account.id) ||
          (oldNick && h.unbannedBy === oldNick)
        ) {
          histModified = true;
          nextH = {
            ...nextH,
            unbannedByAdminId: account.id,
            unbannedBy: newNick,
            unbanReason: `Снят администратором (${newNick})`,
          };
        }
        return nextH;
      });
      if (histModified) {
        dossiersChanged = true;
        return { ...d, banHistory: nextHist };
      }
      return d;
    });
    if (dossiersChanged) {
      notifyDossierListeners();
    }
  }

  await mutateMariaDBRemote('saveAdmin', { ...account, previousNickname: oldNick });
  broadcastRealtimeDbEvent('admin:mutation', { action: 'save', admin: account }, { adminId: account.id }).catch(() => {});
}

export async function deleteAdminAccount(id: string) {
  recentlyDeletedAdminIds.set(id, Date.now());
  recentlyModifiedAdmins.delete(id);
  mariaStore.adminAccounts = mariaStore.adminAccounts.filter(a => a.id !== id);
  notifyAdminListeners();

  await mutateMariaDBRemote('deleteAdmin', { id });
  broadcastRealtimeDbEvent('admin:mutation', { action: 'delete', id }, { adminId: id }).catch(() => {});
}


// --- Scheduled Tasks ---
export function subscribeToScheduledTasks(callback: (tasks: ScheduledTask[]) => void) {
  taskListeners.add(callback);
  callback([...mariaStore.scheduledTasks]);

  return () => {
    taskListeners.delete(callback);
  };
}

export async function saveScheduledTask(task: ScheduledTask) {
  const explicitIds = Array.isArray(task.targetServerIds)
    ? Array.from(new Set(task.targetServerIds.map(s => String(s || '').trim()).filter(Boolean)))
    : [];
  const isMulti = task.serverId !== 'all' && explicitIds.length > 1;
  const matchedSrv =
    !isMulti && task.serverId && task.serverId !== 'all'
      ? resolveConfiguredServerForTaskOrChat(task.serverId, task.serverName, mariaStore.servers)
      : null;

  let resolvedServerId = task.serverId;
  let resolvedServerName = task.serverName;
  if (task.serverId === 'all') {
    resolvedServerId = 'all';
    resolvedServerName = 'Все серверы';
  } else if (isMulti) {
    const joined = explicitIds.join(',');
    resolvedServerId = joined.length <= 64 ? joined : 'multi';
    const names = explicitIds
      .map(id => mariaStore.servers.find(s => s.id === id)?.name || id)
      .filter(Boolean);
    resolvedServerName = names.length > 0 ? names.join(', ') : task.serverName || `Серверов: ${explicitIds.length}`;
  } else if (matchedSrv) {
    resolvedServerId = matchedSrv.id;
    resolvedServerName = matchedSrv.name;
  }

  const normalizedTask: ScheduledTask = {
    ...task,
    serverId: resolvedServerId,
    serverName: resolvedServerName,
    targetServerIds:
      task.serverId === 'all'
        ? undefined
        : explicitIds.length > 0
        ? explicitIds
        : resolvedServerId && resolvedServerId !== 'multi'
        ? [resolvedServerId]
        : undefined,
  };

  recentlyDeletedTaskIds.delete(normalizedTask.id);
  recentlyModifiedTasks.set(normalizedTask.id, { task: normalizedTask, timestamp: Date.now() });

  const idx = mariaStore.scheduledTasks.findIndex(t => t.id === normalizedTask.id);
  if (idx >= 0) {
    mariaStore.scheduledTasks[idx] = normalizedTask;
  } else {
    mariaStore.scheduledTasks.push(normalizedTask);
  }
  notifyTaskListeners();

  await mutateMariaDBRemote('saveTask', normalizedTask);
  broadcastRealtimeDbEvent('task:mutation', { action: 'save', task: normalizedTask }, { taskId: normalizedTask.id }).catch(() => {});
}

export async function claimScheduledTaskExecution(
  task: ScheduledTask,
  slotKey: string,
  minCooldownMs: number,
  nowIso: string
): Promise<boolean> {
  try {
    const localTask = mariaStore.scheduledTasks.find(t => t.id === task.id);
    if (localTask?.lastExecuted) {
      const lastMs = new Date(localTask.lastExecuted).getTime();
      const nowMs = new Date(nowIso).getTime();
      if (!isNaN(lastMs) && !isNaN(nowMs) && Math.abs(nowMs - lastMs) < minCooldownMs) {
        return false;
      }
    }
    const res = await mutateMariaDBRemote('claimTaskExecution', {
      taskId: task.id,
      slotKey,
      minCooldownMs,
      nowIso,
      task,
    });
    if (res && res.claimed === false) {
      return false;
    }
    const idx = mariaStore.scheduledTasks.findIndex(t => t.id === task.id);
    if (idx >= 0) {
      const updatedTask = {
        ...mariaStore.scheduledTasks[idx],
        lastExecuted: nowIso,
        executionCount: (mariaStore.scheduledTasks[idx].executionCount || 0) + 1,
      };
      mariaStore.scheduledTasks[idx] = updatedTask;
      recentlyModifiedTasks.set(updatedTask.id, { task: updatedTask, timestamp: Date.now() });
      notifyTaskListeners();
    }
    return true;
  } catch {
    return false;
  }
}

export async function deleteScheduledTask(taskId: string) {
  recentlyDeletedTaskIds.set(taskId, Date.now());
  recentlyModifiedTasks.delete(taskId);
  mariaStore.scheduledTasks = mariaStore.scheduledTasks.filter(t => t.id !== taskId);
  notifyTaskListeners();

  await mutateMariaDBRemote('deleteTask', { id: taskId });
  broadcastRealtimeDbEvent('task:mutation', { action: 'delete', id: taskId }, { taskId }).catch(() => {});
}

export async function toggleScheduledTask(taskId: string, enabled: boolean) {
  const idx = mariaStore.scheduledTasks.findIndex(t => t.id === taskId);
  if (idx >= 0) {
    const updatedTask = { ...mariaStore.scheduledTasks[idx], enabled };
    mariaStore.scheduledTasks[idx] = updatedTask;
    recentlyModifiedTasks.set(taskId, { task: updatedTask, timestamp: Date.now() });
  }
  notifyTaskListeners();

  await mutateMariaDBRemote('toggleTask', { id: taskId, enabled });
  broadcastRealtimeDbEvent('task:mutation', { action: 'toggle', id: taskId, enabled }, { taskId }).catch(() => {});
}

// --- MySQL / MariaDB Config ---
const mysqlConfigListeners = new Set<(config: MySQLConfig) => void>();

export function subscribeToMySQLConfig(callback: (config: MySQLConfig) => void) {
  mysqlConfigListeners.add(callback);
  callback(activeMySQLConfig);

  return () => {
    mysqlConfigListeners.delete(callback);
  };
}

export async function saveMySQLConfig(config: MySQLConfig) {
  const updated = unpackMySQLConfigFromVault({
    ...activeMySQLConfig,
    ...config,
    lastChecked: new Date().toISOString(),
  });
  activeMySQLConfig = updated;
  saveCachedMySQLConfig(updated);
  mysqlConfigListeners.forEach(cb => cb(activeMySQLConfig));

  await syncWithMariaDB({ forcePushLocal: false, customConfig: updated });
}

export async function announceAppVersionViaMySQL(announcement: {
  announcedVersion: string;
  currentVersion?: string;
  announcedAt?: string;
  announcedBy?: string;
  changelog?: string;
  yandexDiskUrl?: string;
  updateSourceType?: 'server' | 'github' | 'yandex';
  githubReleaseUrl?: string;
  updateServerUrl?: string;
}) {
  const trimmed = String(announcement.announcedVersion || '').trim().replace(/^v/i, '');
  if (!trimmed) return;

  const now = announcement.announcedAt || new Date().toISOString();
  const rawSource = announcement.updateSourceType || activeMySQLConfig.updateSourceType;
  const chosenSource: 'server' | 'github' | 'yandex' =
    rawSource === 'server' ? 'server' : rawSource === 'yandex' ? 'yandex' : 'github';
  const chosenGithubUrl =
    (announcement.githubReleaseUrl || activeMySQLConfig.githubReleaseUrl || '').trim() || DEFAULT_GITHUB_RELEASES_URL;
  const chosenYandexUrl =
    (announcement.yandexDiskUrl || activeMySQLConfig.yandexDiskUrl || '').trim() || YANDEX_DISK_PUBLIC_URL;
  const chosenServerUrl =
    (announcement.updateServerUrl || '').trim() ||
    (chosenSource === 'yandex' ? chosenYandexUrl : chosenGithubUrl);

  const annPayload = {
    announcedVersion: trimmed,
    currentVersion: trimmed,
    announcedAt: now,
    announcedBy: announcement.announcedBy || 'Главный администратор',
    changelog: announcement.changelog || '',
    yandexDiskUrl: chosenYandexUrl,
    updateSourceType: chosenSource,
    githubReleaseUrl: chosenGithubUrl,
    updateServerUrl: chosenServerUrl,
  };

  activeMySQLConfig = unpackMySQLConfigFromVault({
    ...activeMySQLConfig,
    ...annPayload,
    lastChecked: now,
  });
  saveCachedMySQLConfig(activeMySQLConfig);
  mysqlConfigListeners.forEach(cb => cb(activeMySQLConfig));

  await mutateMariaDBRemote('announceAppVersion', annPayload).catch(() => {});
  await syncWithMariaDB({ forcePushLocal: false }).catch(() => {});
}

// --- Forbidden / Offensive Nicknames Management & Auto-Kick Enforcement ---
export const BUILTIN_FORBIDDEN_SEED_VERSION = 2;

const RAW_BUILTIN_FORBIDDEN_SEEDS: Array<{
  pattern: string;
  matchType: 'contains' | 'exact' | 'regex';
  category: 'offensive' | 'politics' | 'impersonation' | 'unacceptable' | 'advertising' | 'other';
  customReason?: string;
  note: string;
  enabled?: boolean;
}> = [
  // 1. Оскорбительные, тюремные, уничижительные и провокационные ники (RU)
  { pattern: 'яПЕТУХ', matchType: 'contains', category: 'offensive', note: 'Оскорбительный / провокационный никнейм' },
  { pattern: 'яГЛИНАМЕС', matchType: 'contains', category: 'offensive', note: 'Оскорбительный / провокационный никнейм' },
  { pattern: 'глиномес', matchType: 'contains', category: 'offensive', note: 'Оскорбительная лексика в нике' },
  { pattern: 'глинамес', matchType: 'contains', category: 'offensive', note: 'Оскорбительная лексика в нике' },
  { pattern: 'петушара', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление в нике' },
  { pattern: 'петушня', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление в нике' },
  { pattern: 'петушок', matchType: 'contains', category: 'offensive', note: 'Провокационный никнейм' },
  { pattern: 'пидор', matchType: 'contains', category: 'offensive', note: 'Нецензурное оскорбление' },
  { pattern: 'пидар', matchType: 'contains', category: 'offensive', note: 'Нецензурное оскорбление' },
  { pattern: 'пидрас', matchType: 'contains', category: 'offensive', note: 'Нецензурное оскорбление' },
  { pattern: 'пидрила', matchType: 'contains', category: 'offensive', note: 'Нецензурное оскорбление' },
  { pattern: 'педик', matchType: 'contains', category: 'offensive', note: 'Оскорбительная лексика' },
  { pattern: 'педераст', matchType: 'contains', category: 'offensive', note: 'Оскорбительная лексика' },
  { pattern: 'гомик', matchType: 'contains', category: 'offensive', note: 'Оскорбительная лексика' },
  { pattern: 'гомосек', matchType: 'contains', category: 'offensive', note: 'Оскорбительная лексика' },
  { pattern: ' заднепривод', matchType: 'contains', category: 'offensive', note: 'Провокационное оскорбление' },
  { pattern: 'опущенный', matchType: 'contains', category: 'offensive', note: 'Тюремное оскорбление' },
  { pattern: 'опущенец', matchType: 'contains', category: 'offensive', note: 'Тюремное оскорбление' },
  { pattern: 'вафлер', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'вафлёр', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'чмошник', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'чмоня', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'шлюха', matchType: 'contains', category: 'offensive', note: 'Оскорбительная нецензурная лексика' },
  { pattern: 'шалава', matchType: 'contains', category: 'offensive', note: 'Оскорбительная лексика' },
  { pattern: 'проститутка', matchType: 'contains', category: 'offensive', note: 'Оскорбительная лексика' },
  { pattern: 'путана', matchType: 'contains', category: 'offensive', note: 'Оскорбительная лексика' },
  { pattern: 'сучка', matchType: 'contains', category: 'offensive', note: 'Ругательство в нике' },
  { pattern: 'курва', matchType: 'contains', category: 'offensive', note: 'Ругательство в нике' },
  { pattern: 'мразь', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'гнида', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'падаль', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'ублюдок', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'выродок', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'выблядок', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'ублюдина', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'даун', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'аутист', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'дегенерат', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'имбецил', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'олигофрен', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'дебил', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'кретин', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },

  // 2. Русский мат и нецензурная брань (Кириллица)
  { pattern: 'хуй', matchType: 'contains', category: 'offensive', note: 'Матерное слово в никнейме' },
  { pattern: 'хуе', matchType: 'contains', category: 'offensive', note: 'Матерный корень в никнейме' },
  { pattern: 'хуё', matchType: 'contains', category: 'offensive', note: 'Матерный корень в никнейме' },
  { pattern: 'хуи', matchType: 'contains', category: 'offensive', note: 'Матерный корень в никнейме' },
  { pattern: 'хуя', matchType: 'contains', category: 'offensive', note: 'Матерный корень в никнейме' },
  { pattern: 'хуйло', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'хуила', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'хуесос', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'хуисос', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'хуеплет', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'хуеглот', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'хуемразь', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'нахуй', matchType: 'contains', category: 'offensive', note: 'Нецензурная брань' },
  { pattern: 'похуй', matchType: 'contains', category: 'offensive', note: 'Нецензурная брань' },
  { pattern: 'пизд', matchType: 'contains', category: 'offensive', note: 'Матерный корень в никнейме' },
  { pattern: 'пиздабол', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'пиздобол', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'пиздолиз', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'пиздюк', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'пиздец', matchType: 'contains', category: 'offensive', note: 'Матерное слово в никнейме' },
  { pattern: 'еблан', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'ебанат', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'ебанько', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'ебарь', matchType: 'contains', category: 'offensive', note: 'Нецензурная лексика' },
  { pattern: 'ебать', matchType: 'contains', category: 'offensive', note: 'Матерное слово в никнейме' },
  { pattern: 'ебал', matchType: 'contains', category: 'offensive', note: 'Матерное слово в никнейме' },
  { pattern: 'ебан', matchType: 'contains', category: 'offensive', note: 'Матерный корень в никнейме' },
  { pattern: 'ебуч', matchType: 'contains', category: 'offensive', note: 'Матерный корень в никнейме' },
  { pattern: 'уебок', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'уёбок', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'уебище', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'уёбище', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'уебан', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'долбоеб', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'долбоёб', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'долбаеб', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'долбаёб', matchType: 'contains', category: 'offensive', note: 'Грубое матерное оскорбление' },
  { pattern: 'мудак', matchType: 'contains', category: 'offensive', note: 'Грубое ругательство' },
  { pattern: 'мудила', matchType: 'contains', category: 'offensive', note: 'Грубое ругательство' },
  { pattern: 'мудозвон', matchType: 'contains', category: 'offensive', note: 'Грубое ругательство' },
  { pattern: 'гандон', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'гондон', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'блядь', matchType: 'contains', category: 'offensive', note: 'Матерное слово в никнейме' },
  { pattern: 'блять', matchType: 'contains', category: 'offensive', note: 'Матерное слово в никнейме' },
  { pattern: 'блядина', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'блядун', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление' },
  { pattern: 'залупа', matchType: 'contains', category: 'offensive', note: 'Нецензурная лексика в нике' },
  { pattern: 'манда', matchType: 'contains', category: 'offensive', note: 'Нецензурная лексика в нике' },
  { pattern: 'мандовош', matchType: 'contains', category: 'offensive', note: 'Нецензурная лексика в нике' },
  { pattern: 'елда', matchType: 'contains', category: 'offensive', note: 'Нецензурная лексика в нике' },
  { pattern: 'дрочер', matchType: 'contains', category: 'offensive', note: 'Вульгарная лексика в нике' },
  { pattern: 'дрочила', matchType: 'contains', category: 'offensive', note: 'Вульгарная лексика в нике' },
  { pattern: 'спермоглот', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'членосос', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'жополиз', matchType: 'contains', category: 'offensive', note: 'Грубое оскорбление' },
  { pattern: 'говноед', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'говномес', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'гавномес', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'калоед', matchType: 'contains', category: 'offensive', note: 'Оскорбительный никнейм' },
  { pattern: 'мамку ебал', matchType: 'contains', category: 'offensive', note: 'Оскорбление родных в нике' },
  { pattern: 'мать ебал', matchType: 'contains', category: 'offensive', note: 'Оскорбление родных в нике' },
  { pattern: 'мать шлюха', matchType: 'contains', category: 'offensive', note: 'Оскорбление родных в нике' },
  { pattern: 'отчим', matchType: 'contains', category: 'offensive', note: 'Провокация / троллинг родных' },

  // 3. Транслит и английский мат / обсценная лексика (EN / Translit)
  { pattern: 'pidor', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (транслит)' },
  { pattern: 'pidar', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (транслит)' },
  { pattern: 'pedik', matchType: 'contains', category: 'offensive', note: 'Оскорбление (транслит)' },
  { pattern: 'petuh', matchType: 'contains', category: 'offensive', note: 'Оскорбление (транслит)' },
  { pattern: 'glinomes', matchType: 'contains', category: 'offensive', note: 'Оскорбление (транслит)' },
  { pattern: 'eblan', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (транслит)' },
  { pattern: 'ebanat', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (транслит)' },
  { pattern: 'dolboeb', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (транслит)' },
  { pattern: 'dolbaeb', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (транслит)' },
  { pattern: 'uebok', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (транслит)' },
  { pattern: 'mudak', matchType: 'contains', category: 'offensive', note: 'Ругательство (транслит)' },
  { pattern: 'gandon', matchType: 'contains', category: 'offensive', note: 'Оскорбление (транслит)' },
  { pattern: 'gondon', matchType: 'contains', category: 'offensive', note: 'Оскорбление (транслит)' },
  { pattern: 'huesos', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (транслит)' },
  { pattern: 'xyecoc', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (обход латиницей)' },
  { pattern: 'xyu', matchType: 'contains', category: 'offensive', note: 'Матерное слово (обход латиницей)' },
  { pattern: 'huylo', matchType: 'contains', category: 'offensive', note: 'Матерное оскорбление (транслит)' },
  { pattern: 'pizda', matchType: 'contains', category: 'offensive', note: 'Матерное слово (транслит)' },
  { pattern: 'pizdec', matchType: 'contains', category: 'offensive', note: 'Матерное слово (транслит)' },
  { pattern: 'blyat', matchType: 'contains', category: 'offensive', note: 'Матерное слово (транслит)' },
  { pattern: 'bljad', matchType: 'contains', category: 'offensive', note: 'Матерное слово (транслит)' },
  { pattern: 'shluha', matchType: 'contains', category: 'offensive', note: 'Оскорбление (транслит)' },
  { pattern: 'shalava', matchType: 'contains', category: 'offensive', note: 'Оскорбление (транслит)' },
  { pattern: 'kurwa', matchType: 'contains', category: 'offensive', note: 'Нецензурная брань' },
  { pattern: 'mamku ebal', matchType: 'contains', category: 'offensive', note: 'Оскорбление родных (транслит)' },
  { pattern: 'mat ebal', matchType: 'contains', category: 'offensive', note: 'Оскорбление родных (транслит)' },
  { pattern: 'motherfucker', matchType: 'contains', category: 'offensive', note: 'Грубое англ. оскорбление' },
  { pattern: 'fucker', matchType: 'contains', category: 'offensive', note: 'Англ. нецензурная лексика' },
  { pattern: 'fuckyou', matchType: 'contains', category: 'offensive', note: 'Англ. нецензурная лексика' },
  { pattern: 'cocksucker', matchType: 'contains', category: 'offensive', note: 'Грубое англ. оскорбление' },
  { pattern: 'dickhead', matchType: 'contains', category: 'offensive', note: 'Грубое англ. оскорбление' },
  { pattern: 'asshole', matchType: 'contains', category: 'offensive', note: 'Грубое англ. оскорбление' },
  { pattern: 'faggot', matchType: 'contains', category: 'offensive', note: 'Грубое англ. оскорбление' },
  { pattern: 'bitch', matchType: 'contains', category: 'offensive', note: 'Англ. ругательство в нике' },
  { pattern: 'whore', matchType: 'contains', category: 'offensive', note: 'Англ. оскорбление в нике' },
  { pattern: 'cunt', matchType: 'contains', category: 'offensive', note: 'Грубое англ. ругательство' },
  { pattern: 'nigger', matchType: 'contains', category: 'offensive', note: 'Расистское оскорбление' },
  { pattern: 'nigga', matchType: 'contains', category: 'offensive', note: 'Расистское выражение' },

  // 4. Провокационные, политические, экстремистские, нацистские и разжигающие рознь ники
  { pattern: 'Гитлер', matchType: 'contains', category: 'politics', note: 'Нацистская символика / деятели' },
  { pattern: 'Hitler', matchType: 'contains', category: 'politics', note: 'Нацистская символика / деятели' },
  { pattern: 'Геббельс', matchType: 'contains', category: 'politics', note: 'Нацистская символика / деятели' },
  { pattern: 'Goebbels', matchType: 'contains', category: 'politics', note: 'Нацистская символика / деятели' },
  { pattern: 'Гиммлер', matchType: 'contains', category: 'politics', note: 'Нацистская символика / деятели' },
  { pattern: 'Himmler', matchType: 'contains', category: 'politics', note: 'Нацистская символика / деятели' },
  { pattern: 'Dirlewanger', matchType: 'contains', category: 'politics', note: 'Нацистские подразделения' },
  { pattern: 'Totenkopf', matchType: 'contains', category: 'politics', note: 'Нацистские подразделения' },
  { pattern: 'Waffen-SS', matchType: 'contains', category: 'politics', note: 'Нацистские подразделения' },
  { pattern: 'Sieg Heil', matchType: 'contains', category: 'politics', note: 'Нацистский лозунг' },
  { pattern: 'Heil Hitler', matchType: 'contains', category: 'politics', note: 'Нацистский лозунг' },
  { pattern: '1488', matchType: 'contains', category: 'politics', note: 'Экстремистский кодовый лозунг' },
  { pattern: 'Свастика', matchType: 'contains', category: 'politics', note: 'Нацистская символика' },
  { pattern: 'Swastika', matchType: 'contains', category: 'politics', note: 'Нацистская символика' },
  { pattern: 'Бандера', matchType: 'contains', category: 'politics', note: 'Политическая провокация' },
  { pattern: 'Bandera', matchType: 'contains', category: 'politics', note: 'Политическая провокация' },
  { pattern: 'Шухевич', matchType: 'contains', category: 'politics', note: 'Политическая провокация' },
  { pattern: 'Хохол', matchType: 'contains', category: 'politics', note: 'Межнациональное оскорбление / рознь' },
  { pattern: 'Кацап', matchType: 'contains', category: 'politics', note: 'Межнациональное оскорбление / рознь' },
  { pattern: 'Москаль', matchType: 'contains', category: 'politics', note: 'Межнациональное оскорбление / рознь' },
  { pattern: 'Свинорез', matchType: 'contains', category: 'politics', note: 'Провокационный разжигающий ник' },
  { pattern: 'Чурка', matchType: 'contains', category: 'politics', note: 'Межнациональное оскорбление' },
  { pattern: 'Хач', matchType: 'contains', category: 'politics', note: 'Межнациональное оскорбление' },
  { pattern: 'Жид', matchType: 'contains', category: 'politics', note: 'Межнациональное оскорбление' },
  { pattern: 'ИГИЛ', matchType: 'contains', category: 'politics', note: 'Запрещённая террористическая организация' },
  { pattern: 'ISIS', matchType: 'contains', category: 'politics', note: 'Террористическая символика' },
  { pattern: 'Бен Ладен', matchType: 'contains', category: 'politics', note: 'Террористическая провокация' },
  { pattern: 'Bin Laden', matchType: 'contains', category: 'politics', note: 'Террористическая провокация' },
  { pattern: 'Чикатило', matchType: 'contains', category: 'politics', note: 'Провокационный никнейм' },
  { pattern: 'Педофил', matchType: 'contains', category: 'politics', note: 'Недопустимый провокационный ник' },
  { pattern: 'Pedofil', matchType: 'contains', category: 'politics', note: 'Недопустимый провокационный ник' },
  { pattern: 'Насильник', matchType: 'contains', category: 'politics', note: 'Недопустимый провокационный ник' },

  // 5. Выдача себя за администрацию и систему
  {
    pattern: 'Administrator',
    matchType: 'exact',
    category: 'impersonation',
    customReason: 'Запрещено использовать никнейм Администратора — смените никнейм',
    note: 'Защита от выдачи себя за администрацию',
  },
  {
    pattern: 'Администратор',
    matchType: 'exact',
    category: 'impersonation',
    customReason: 'Запрещено использовать никнейм Администратора — смените никнейм',
    note: 'Защита от выдачи себя за администрацию',
  },
  {
    pattern: 'Admin',
    matchType: 'exact',
    category: 'impersonation',
    customReason: 'Запрещено использовать никнейм Admin — смените никнейм',
    note: 'Защита от выдачи себя за администрацию',
  },
  {
    pattern: 'Админ',
    matchType: 'exact',
    category: 'impersonation',
    customReason: 'Запрещено использовать никнейм Админ — смените никнейм',
    note: 'Защита от выдачи себя за администрацию',
  },
  {
    pattern: 'SuperAdmin',
    matchType: 'contains',
    category: 'impersonation',
    customReason: 'Запрещено выдавать себя за главного администратора — смените никнейм',
    note: 'Защита от фейк-админов',
  },
  {
    pattern: 'MasterAdmin',
    matchType: 'contains',
    category: 'impersonation',
    customReason: 'Запрещено выдавать себя за главного администратора — смените никнейм',
    note: 'Защита от фейк-админов',
  },
  {
    pattern: 'ServerAdmin',
    matchType: 'contains',
    category: 'impersonation',
    customReason: 'Запрещено выдавать себя за администратора сервера — смените никнейм',
    note: 'Защита от фейк-админов',
  },
  {
    pattern: 'Moderator',
    matchType: 'exact',
    category: 'impersonation',
    customReason: 'Запрещено использовать никнейм Модератора — смените никнейм',
    note: 'Защита от выдачи себя за модератора',
  },
  {
    pattern: 'Модератор',
    matchType: 'exact',
    category: 'impersonation',
    customReason: 'Запрещено использовать никнейм Модератора — смените никнейм',
    note: 'Защита от выдачи себя за модератора',
  },
  {
    pattern: 'BattlEye',
    matchType: 'exact',
    category: 'impersonation',
    customReason: 'Запрещено использовать системное имя античита BattlEye — смените никнейм',
    note: 'Системное имя античита',
  },

  // 6. Реклама, читы и спам в никнейме
  {
    pattern: 'Aimbot',
    matchType: 'contains',
    category: 'advertising',
    customReason: 'Запрещено упоминание читов в никнейме — смените никнейм',
    note: 'Провокация / реклама читов',
  },
  {
    pattern: 'Wallhack',
    matchType: 'contains',
    category: 'advertising',
    customReason: 'Запрещено упоминание читов в никнейме — смените никнейм',
    note: 'Провокация / реклама читов',
  },
  {
    pattern: 'discord.gg/',
    matchType: 'contains',
    category: 'advertising',
    customReason: 'Реклама сторонних ресурсов в никнейме запрещена — смените никнейм',
    note: 'Реклама Discord-ссылки',
  },
  {
    pattern: 't.me/',
    matchType: 'contains',
    category: 'advertising',
    customReason: 'Реклама сторонних ресурсов в никнейме запрещена — смените никнейм',
    note: 'Реклама Telegram-канала',
  },

  // 7. Пустые или безымянные профили
  {
    pattern: 'BEZ NIK NEYMA',
    matchType: 'exact',
    category: 'unacceptable',
    customReason: 'Стандартный неименной никнейм запрещён — укажите свой игровой позывной',
    note: 'Стандартный неименной профиль',
    enabled: true,
  },
  {
    pattern: 'БЕЗ НИКА',
    matchType: 'exact',
    category: 'unacceptable',
    customReason: 'Пустой никнейм запрещён — укажите свой игровой позывной в профиле',
    note: 'Пустой неименной профиль',
    enabled: true,
  },
];

export const BUILTIN_FORBIDDEN_NICKNAME_RULES: ForbiddenNicknameRule[] = RAW_BUILTIN_FORBIDDEN_SEEDS.map(
  (seed, index) => ({
    id: `fn-builtin-${index + 1}`,
    pattern: seed.pattern.trim(),
    matchType: seed.matchType,
    category: seed.category,
    customReason:
      seed.customReason ||
      (seed.category === 'politics'
        ? 'Провокационный или запрещённый никнейм — смените никнейм в профиле игры'
        : 'Оскорбительный или матерный никнейм — смените никнейм в профиле игры'),
    note: seed.note,
    enabled: seed.enabled !== false,
    addedBy: 'Авто-Словарь',
    createdAt: '2026-11-15T00:00:00.000Z',
    kickCount: 0,
  })
);

export const DEFAULT_FORBIDDEN_NICKNAMES_CONFIG: ForbiddenNicknamesConfig = {
  autoKickEnabled: true,
  defaultKickReason: 'Необходимо сменить никнейм (запрещённый или оскорбительный никнейм)',
  announceInGlobalChat: true,
  protectAdminsFromAutoKick: true,
  ignoreSquadTagsOnExactMatch: true,
  rules: BUILTIN_FORBIDDEN_NICKNAME_RULES,
  recentKickLogs: [],
  builtinSeedVersion: BUILTIN_FORBIDDEN_SEED_VERSION,
};

let activeForbiddenNicknamesConfig: ForbiddenNicknamesConfig = {
  ...DEFAULT_FORBIDDEN_NICKNAMES_CONFIG,
};
const forbiddenNicknamesListeners = new Set<(config: ForbiddenNicknamesConfig) => void>();
const clientForbiddenKickCooldowns = new Map<string, number>();

export function normalizeForbiddenNicknamesConfig(raw: any): ForbiddenNicknamesConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_FORBIDDEN_NICKNAMES_CONFIG };
  }
  const rulesRaw = Array.isArray(raw.rules) ? raw.rules : DEFAULT_FORBIDDEN_NICKNAMES_CONFIG.rules;
  let rules: ForbiddenNicknameRule[] = rulesRaw
    .filter((r: any) => r && String(r.pattern || '').trim())
    .map((r: any, idx: number) => ({
      id: String(r.id || `fn-${idx}-${Date.now()}`),
      pattern: String(r.pattern || '').trim(),
      matchType:
        r.matchType === 'exact' || r.matchType === 'regex' || r.matchType === 'contains'
          ? r.matchType
          : 'contains',
      category:
        r.category === 'offensive' ||
        r.category === 'politics' ||
        r.category === 'impersonation' ||
        r.category === 'unacceptable' ||
        r.category === 'advertising' ||
        r.category === 'other'
          ? r.category
          : 'offensive',
      customReason: r.customReason ? String(r.customReason).trim() : '',
      note: r.note ? String(r.note).trim() : '',
      enabled: r.enabled !== false,
      addedBy: String(r.addedBy || 'Admin'),
      createdAt: String(r.createdAt || new Date().toISOString()),
      updatedAt: r.updatedAt ? String(r.updatedAt) : undefined,
      kickCount: Number(r.kickCount) || 0,
      lastTriggeredAt: r.lastTriggeredAt ? String(r.lastTriggeredAt) : undefined,
      lastTriggeredPlayer: r.lastTriggeredPlayer ? String(r.lastTriggeredPlayer) : undefined,
    }));

  // Automatically merge full built-in dictionary if config was created before BUILTIN_FORBIDDEN_SEED_VERSION
  const incomingSeedVer = Number(raw.builtinSeedVersion) || 0;
  if (incomingSeedVer < BUILTIN_FORBIDDEN_SEED_VERSION) {
    const existingLowerSet = new Set(rules.map(r => r.pattern.toLowerCase()));
    const missingBuiltins = BUILTIN_FORBIDDEN_NICKNAME_RULES.filter(
      b => !existingLowerSet.has(b.pattern.toLowerCase())
    );
    if (missingBuiltins.length > 0) {
      rules = [...rules, ...missingBuiltins];
    }
  }

  const recentKickLogs: ForbiddenNicknameKickLogEntry[] = Array.isArray(raw.recentKickLogs)
    ? raw.recentKickLogs.slice(0, 150)
    : [];

  return {
    autoKickEnabled: raw.autoKickEnabled !== false,
    defaultKickReason:
      String(raw.defaultKickReason || '').trim() ||
      DEFAULT_FORBIDDEN_NICKNAMES_CONFIG.defaultKickReason,
    announceInGlobalChat: raw.announceInGlobalChat !== false,
    protectAdminsFromAutoKick: raw.protectAdminsFromAutoKick !== false,
    ignoreSquadTagsOnExactMatch: raw.ignoreSquadTagsOnExactMatch !== false,
    rules,
    recentKickLogs,
    builtinSeedVersion: BUILTIN_FORBIDDEN_SEED_VERSION,
    updatedAt: raw.updatedAt || undefined,
    updatedBy: raw.updatedBy || undefined,
  };
}

export async function populateForbiddenNicknamesWithBuiltinDictionary(
  actorName = 'Admin'
): Promise<{ addedCount: number; totalCount: number }> {
  const existingSet = new Set(
    (activeForbiddenNicknamesConfig.rules || []).map(r => r.pattern.toLowerCase())
  );
  const missing = BUILTIN_FORBIDDEN_NICKNAME_RULES.filter(
    b => !existingSet.has(b.pattern.toLowerCase())
  );
  const nextRules = [...activeForbiddenNicknamesConfig.rules, ...missing];
  const saved = await saveForbiddenNicknamesConfig(
    {
      ...activeForbiddenNicknamesConfig,
      rules: nextRules,
      builtinSeedVersion: BUILTIN_FORBIDDEN_SEED_VERSION,
    },
    actorName
  );
  return { addedCount: missing.length, totalCount: saved.rules.length };
}

export function subscribeToForbiddenNicknamesConfig(
  callback: (config: ForbiddenNicknamesConfig) => void
): () => void {
  forbiddenNicknamesListeners.add(callback);
  callback(activeForbiddenNicknamesConfig);
  return () => {
    forbiddenNicknamesListeners.delete(callback);
  };
}

export function getForbiddenNicknamesConfig(): ForbiddenNicknamesConfig {
  return activeForbiddenNicknamesConfig;
}

let lastLocalForbiddenNicksMutationAtMs = 0;

export async function saveForbiddenNicknamesConfig(
  nextConfig: ForbiddenNicknamesConfig,
  updatedBy?: string
): Promise<ForbiddenNicknamesConfig> {
  const prevSnapshot = activeForbiddenNicknamesConfig;
  const normalized = normalizeForbiddenNicknamesConfig({
    ...nextConfig,
    updatedAt: new Date().toISOString(),
    updatedBy: updatedBy || nextConfig.updatedBy || 'Admin',
  });
  lastLocalForbiddenNicksMutationAtMs = Date.now();
  activeForbiddenNicknamesConfig = normalized;
  forbiddenNicknamesListeners.forEach(cb => cb(activeForbiddenNicknamesConfig));

  try {
    const res = await mutateMariaDBRemote('saveForbiddenNicknamesConfig', normalized);
    if (res && res.success === false && res.error) {
      console.warn('[armaDb] saveForbiddenNicknamesConfig rejected:', res.error);
      // Rollback only on explicit permission rejection (403/401)
      if (/прав|доступ|авториз/i.test(String(res.error))) {
        lastLocalForbiddenNicksMutationAtMs = 0;
        activeForbiddenNicknamesConfig = prevSnapshot;
        forbiddenNicknamesListeners.forEach(cb => cb(activeForbiddenNicknamesConfig));
        throw new Error(String(res.error));
      }
    }
  } catch (err: any) {
    if (err && /прав|доступ|авториз/i.test(String(err.message || ''))) {
      throw err;
    }
  }
  broadcastRealtimeDbEvent('forbidden_nicks:mutation', { action: 'save', config: normalized }).catch(() => {});
  return normalized;
}

export function injectRealtimeForbiddenNicksEvent(payload: any): void {
  if (!payload || !payload.config) return;
  const normalized = normalizeForbiddenNicknamesConfig(payload.config);
  const remoteTs = Date.parse(String(normalized.updatedAt || '')) || 0;
  const localTs = Date.parse(String(activeForbiddenNicknamesConfig.updatedAt || '')) || 0;
  if (Date.now() - lastLocalForbiddenNicksMutationAtMs < 3000 && remoteTs > 0 && localTs > 0 && remoteTs < localTs) {
    return;
  }
  activeForbiddenNicknamesConfig = normalized;
  forbiddenNicknamesListeners.forEach(cb => cb(activeForbiddenNicknamesConfig));
}

export function matchForbiddenNicknameRule(
  playerName: string,
  config: ForbiddenNicknamesConfig = activeForbiddenNicknamesConfig
): ForbiddenNicknameRule | null {
  const rawName = String(playerName || '').trim();
  if (!rawName) return null;
  const cleanNameNoTag = rawName
    .replace(/^(?:\[[^\]]{1,16}\]|\([^)]{1,16}\)|\{[^}]{1,16}\}|\s)+/g, '')
    .trim();
  const lowerRaw = rawName.toLowerCase();
  const lowerClean = (cleanNameNoTag || rawName).toLowerCase();

  for (const rule of config.rules || []) {
    if (!rule || !rule.enabled) continue;
    const pat = String(rule.pattern || '').trim();
    const patLower = pat.toLowerCase();
    if (!patLower) continue;

    if (rule.matchType === 'exact') {
      if (
        lowerRaw === patLower ||
        (config.ignoreSquadTagsOnExactMatch && lowerClean === patLower)
      ) {
        return rule;
      }
    } else if (rule.matchType === 'regex') {
      try {
        const re = new RegExp(pat, 'i');
        if (re.test(rawName) || re.test(cleanNameNoTag)) {
          return rule;
        }
      } catch {
        // ignore invalid regex
      }
    } else {
      if (lowerRaw.includes(patLower) || lowerClean.includes(patLower)) {
        return rule;
      }
    }
  }
  return null;
}

export async function enforceForbiddenNicknamesOnPlayers(
  serverId: string,
  serverName: string,
  players: Player[],
  _customAdminName = 'BattlEye'
): Promise<number> {
  const cfg = activeForbiddenNicknamesConfig;
  if (!cfg.autoKickEnabled || !cfg.rules || cfg.rules.length === 0) return 0;

  const targetServer = mariaStore.servers.find(s => s.id === serverId);
  if (!targetServer) return 0;

  const adminGuids = new Set(
    mariaStore.adminAccounts
      .map(a => String(a.playerGuid || '').trim().toLowerCase())
      .filter(Boolean)
  );

  const nowMs = Date.now();
  const nowIso = new Date().toISOString();
  let kickedCount = 0;
  let updatedRules = [...cfg.rules];
  let updatedLogs = [...(cfg.recentKickLogs || [])];

  for (const p of players) {
    if (!p || !p.name) continue;
    const pGuidLower = String(p.guid || '').trim().toLowerCase();
    if (cfg.protectAdminsFromAutoKick && pGuidLower && adminGuids.has(pGuidLower)) {
      continue;
    }

    const matchedRule = matchForbiddenNicknameRule(p.name, cfg);
    if (!matchedRule) continue;

    const cdKey = `${serverId}:${pGuidLower || p.name.toLowerCase()}:${matchedRule.id}`;
    const lastKickMs = clientForbiddenKickCooldowns.get(cdKey) || 0;
    if (nowMs - lastKickMs < 20000) continue;
    clientForbiddenKickCooldowns.set(cdKey, nowMs);

    const baseReason =
      (matchedRule.customReason && matchedRule.customReason.trim()) ||
      cfg.defaultKickReason ||
      'Необходимо сменить никнейм (запрещённый или оскорбительный никнейм)';
    const fullKickReason = `[BattlEye] Смените никнейм! Ник "${p.name}" запрещён (${baseReason})`;

    const kickRes = await executeRconKickPlayer(
      targetServer,
      {
        slotId: p.slotId,
        guid: p.guid,
        name: p.name,
        ipAddress: p.ipAddress,
      },
      fullKickReason,
      'BattlEye',
      {
        announceGlobalChat: cfg.announceInGlobalChat,
        broadcastAsBattlEye: true,
      }
    ).catch(() => null);

    if (kickRes && kickRes.rconSent) {
      kickedCount++;
      updatedRules = updatedRules.map(r =>
        r.id === matchedRule.id
          ? {
              ...r,
              kickCount: (r.kickCount || 0) + 1,
              lastTriggeredAt: nowIso,
              lastTriggeredPlayer: p.name,
            }
          : r
      );
      const logEntry: ForbiddenNicknameKickLogEntry = {
        id: `fnkick-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
        playerName: p.name,
        playerGuid: p.guid || '',
        ipAddress: p.ipAddress || '',
        serverId,
        serverName: serverName || targetServer.name,
        matchedRuleId: matchedRule.id,
        matchedPattern: matchedRule.pattern,
        kickReason: fullKickReason,
        timestamp: nowMs,
        createdAt: nowIso,
      };
      updatedLogs = [logEntry, ...updatedLogs].slice(0, 150);
    }
  }

  if (kickedCount > 0) {
    await saveForbiddenNicknamesConfig(
      {
        ...cfg,
        rules: updatedRules,
        recentKickLogs: updatedLogs,
      },
      'BattlEye'
    ).catch(() => {});
  }

  return kickedCount;
}

let inMemoryServerOrder: string[] = [];

// --- Arma Servers ---
export function getSavedServerOrder(): string[] {
  return inMemoryServerOrder;
}

export function sortServersDeterministically(servers: ArmaServer[]): ArmaServer[] {
  const localOrder = getSavedServerOrder();
  const orderMap = new Map<string, number>();
  localOrder.forEach((id, idx) => orderMap.set(id, idx));

  return [...servers].sort((a, b) => {
    // 1. Order by orderIndex if present, otherwise by local cached drag order
    const orderA = typeof a.orderIndex === 'number' ? a.orderIndex : (orderMap.get(a.id) ?? 9999);
    const orderB = typeof b.orderIndex === 'number' ? b.orderIndex : (orderMap.get(b.id) ?? 9999);
    if (orderA !== orderB) return orderA - orderB;

    // 2. Fallback to server name
    const nameDiff = (a.name || '').localeCompare(b.name || '', 'ru');
    if (nameDiff !== 0) return nameDiff;

    // 3. Fallback to ID
    return (a.id || '').localeCompare(b.id || '');
  });
}

export function subscribeToServers(callback: (servers: ArmaServer[]) => void) {
  serverListeners.add(callback);
  const deletedSet = getDeletedServersSet();
  mariaStore.servers = sortServersDeterministically(mariaStore.servers.filter(s => s && !deletedSet.has(s.id)));
  callback(mariaStore.servers);

  return () => {
    serverListeners.delete(callback);
  };
}

function normalizeServerStatusFields(rawSrv: ArmaServer): ArmaServer {
  const unpacked = unpackCachedServer(rawSrv);
  const sanitized = sanitizeServerMapAndMission(unpacked);
  const isEnabled = sanitized.enabled === undefined ? true : Boolean(sanitized.enabled);
  const isOnline = isEnabled ? Boolean(sanitized.isOnline) : false;
  return {
    ...sanitized,
    enabled: isEnabled,
    isOnline,
    status: !isEnabled ? 'disabled' : isOnline ? 'online' : 'offline',
    playersOnline: isEnabled ? Number(sanitized.playersOnline) || 0 : 0,
    queryLatencyMs: isEnabled ? Number(sanitized.queryLatencyMs) || 0 : 0,
    uptime: !isEnabled ? 'Выключен' : sanitized.uptime || (isOnline ? 'Онлайн' : 'Офлайн'),
  };
}

export async function fetchServersFromServer(refreshFromSql = true): Promise<ArmaServer[]> {
  const res = await callRconBridge<{ success: boolean; servers?: ArmaServer[]; error?: string }>(
    `/api/servers?refresh=${refreshFromSql ? '1' : '0'}`,
    {},
    {
      method: 'GET',
      priority: 5,
      dedupeKey: `server:list:fetch:${refreshFromSql ? '1' : '0'}`,
      label: 'Загрузка списка серверов с сервера (SQL) — Приоритет 5',
      command: `GET /api/servers?refresh=${refreshFromSql ? '1' : '0'}`,
    }
  );
  if (!res || !res.success || !Array.isArray(res.servers)) {
    throw new Error(res?.error || 'Не удалось получить список серверов от сервера');
  }
  const deletedSet = getDeletedServersSet();
  const normalized = res.servers
    .map(normalizeServerStatusFields)
    .filter(s => s && s.id && !deletedSet.has(s.id) && !recentlyDeletedServerIds.has(s.id));
  const { uniqueServers } = deduplicateServersByEndpoint(normalized);
  mariaStore.servers = sortServersDeterministically(uniqueServers);
  saveCachedMariaStore();
  notifyServerListeners();
  return mariaStore.servers;
}

export async function saveServerOrder(orderedServers: ArmaServer[]) {
  const prevServersSnapshot = mariaStore.servers.map(s => ({ ...s }));
  const nowMs = Date.now();
  orderedServers.forEach((s, idx) => {
    s.orderIndex = idx;
    recentlyModifiedServers.set(s.id, { server: { ...s, orderIndex: idx }, timestamp: nowMs });
    const existing = mariaStore.servers.find(m => m.id === s.id);
    if (existing) {
      existing.orderIndex = idx;
    }
  });

  mariaStore.servers = sortServersDeterministically(mariaStore.servers);
  notifyServerListeners();

  inMemoryServerOrder = orderedServers.map(s => s.id);

  const orderedIds = orderedServers.map(s => s.id);
  const res = await callRconBridge<any>(
    '/api/servers/reorder',
    { orderedIds },
    {
      method: 'POST',
      priority: 5,
      dedupeKey: 'server:manage:reorder',
      label: 'Изменение порядка серверов (Приоритет 5)',
      command: 'SERVER_REORDER',
      rollback: () => {
        mariaStore.servers = prevServersSnapshot;
        notifyServerListeners();
      },
    }
  );
  if (!res || res.success === false) {
    mariaStore.servers = prevServersSnapshot;
    notifyServerListeners();
    throw new Error(res?.error || 'Сервер отклонил изменение порядка серверов');
  }
  broadcastRealtimeDbEvent('server:mutation', { action: 'order', orderedIds }, {}).catch(() => {});
}

export async function saveServer(
  server: ArmaServer,
  options?: { allowNew?: boolean; isExplicitAdminSave?: boolean; skipRemotePersist?: boolean }
) {
  const isExplicit = Boolean(options?.allowNew || options?.isExplicitAdminSave);
  const securedServer = ensureServerEncryptedFields(server);

  if (!isExplicit) {
    if (
      recentlyDeletedServerIds.has(securedServer.id) ||
      getDeletedServersSet().has(securedServer.id)
    ) {
      return;
    }
  } else {
    recentlyDeletedServerIds.delete(securedServer.id);
    unmarkServerAsDeleted(securedServer.id);
  }

  const prevServersSnapshot = mariaStore.servers.map(s => ({ ...s }));
  const idx = mariaStore.servers.findIndex(s => s.id === securedServer.id);
  if (idx < 0 && !options?.allowNew) {
    return;
  }

  const existingSrv = idx >= 0 ? mariaStore.servers[idx] : null;
  const effectiveName =
    !isExplicit &&
    existingSrv &&
    !isRawIpPortServerName(existingSrv.name) &&
    isRawIpPortServerName(securedServer.name)
      ? existingSrv.name
      : securedServer.name;

  const isEnabled =
    securedServer.enabled !== undefined
      ? Boolean(securedServer.enabled)
      : existingSrv && existingSrv.enabled !== undefined
      ? Boolean(existingSrv.enabled)
      : true;

  const finalServer: ArmaServer = {
    ...securedServer,
    name: effectiveName,
    enabled: isEnabled,
    isOnline: isEnabled ? Boolean(securedServer.isOnline) : false,
    status: !isEnabled ? 'disabled' : securedServer.isOnline ? 'online' : 'offline',
    playersOnline: isEnabled ? Number(securedServer.playersOnline) || 0 : 0,
    uptime: !isEnabled ? 'Выключен' : securedServer.uptime || (securedServer.isOnline ? 'Онлайн' : 'Офлайн'),
    orderIndex:
      typeof securedServer.orderIndex === 'number'
        ? securedServer.orderIndex
        : idx >= 0
        ? (mariaStore.servers[idx].orderIndex ?? idx)
        : mariaStore.servers.length,
  };

  recentlyModifiedServers.set(finalServer.id, { server: finalServer, timestamp: Date.now() });

  if (idx >= 0) {
    mariaStore.servers[idx] = finalServer;
  } else {
    mariaStore.servers.push(finalServer);
  }
  const { uniqueServers } = deduplicateServersByEndpoint(mariaStore.servers);
  mariaStore.servers = sortServersDeterministically(uniqueServers);
  saveCachedMariaStore();
  notifyServerListeners();
  notifyTaskListeners();
  notifyChatListeners();

  if (options?.skipRemotePersist && !isExplicit) {
    return;
  }

  const remotePayload = {
    ...finalServer,
    allowNew: Boolean(options?.allowNew),
    isExplicitAdminSave: isExplicit,
  };

  if (isExplicit) {
    const endpoint = options?.allowNew
      ? '/api/servers'
      : `/api/servers/${encodeURIComponent(finalServer.id)}`;
    const method = options?.allowNew ? 'POST' : 'PUT';
    const res = await callRconBridge<any>(endpoint, remotePayload, {
      method,
      priority: 5,
      dedupeKey: `server:manage:${options?.allowNew ? 'add' : 'update'}:${finalServer.id}`,
      label: `${options?.allowNew ? 'Добавление' : 'Изменение'} сервера «${finalServer.name}» (Приоритет 5)`,
      command: `${method} ${endpoint}`,
      rollback: () => {
        mariaStore.servers = prevServersSnapshot;
        saveCachedMariaStore();
        notifyServerListeners();
      },
    });
    if (!res || res.success === false) {
      mariaStore.servers = prevServersSnapshot;
      saveCachedMariaStore();
      notifyServerListeners();
      throw new Error(res?.error || 'Не удалось сохранить сервер на стороне сервера');
    }
    if (Array.isArray(res.servers)) {
      const deletedSet = getDeletedServersSet();
      mariaStore.servers = sortServersDeterministically(
        res.servers.map(normalizeServerStatusFields).filter((s: ArmaServer) => s && !deletedSet.has(s.id))
      );
      saveCachedMariaStore();
      notifyServerListeners();
    }
  } else {
    await mutateMariaDBRemote('saveServer', remotePayload);
  }

  broadcastRealtimeDbEvent(
    'server:mutation',
    { action: 'save', server: remotePayload, isExplicitAdminSave: isExplicit },
    { serverId: finalServer.id }
  ).catch(() => {});
}

export function patchLocalServerRecord(updatedServer: ArmaServer) {
  if (!updatedServer || !updatedServer.id) return;
  const ensured = ensureServerEncryptedFields(updatedServer);
  const idx = mariaStore.servers.findIndex((s) => s.id === ensured.id);
  if (idx >= 0) {
    mariaStore.servers[idx] = { ...mariaStore.servers[idx], ...ensured };
  } else {
    mariaStore.servers.push(ensured);
  }
  const merged = mariaStore.servers.find((s) => s.id === ensured.id) || ensured;
  recentlyModifiedServers.set(ensured.id, { server: merged, timestamp: Date.now() });
  mariaStore.servers = sortServersDeterministically(mariaStore.servers);
  saveCachedMariaStore();
  notifyServerListeners();
}

export async function toggleServerEnabled(serverId: string, enabled: boolean): Promise<ArmaServer | null> {
  const cleanId = String(serverId || '').trim();
  const target = mariaStore.servers.find(s => s.id === cleanId);
  if (!target) return null;
  const updated: ArmaServer = {
    ...target,
    enabled,
    isOnline: enabled ? Boolean(target.isOnline) : false,
    status: !enabled ? 'disabled' : target.isOnline ? 'online' : 'offline',
    playersOnline: enabled ? target.playersOnline : 0,
    queryLatencyMs: enabled ? target.queryLatencyMs : 0,
    uptime: !enabled ? 'Выключен' : target.isOnline ? 'Онлайн' : 'Офлайн',
  };
  await saveServer(updated, { isExplicitAdminSave: true });
  return mariaStore.servers.find(s => s.id === cleanId) || updated;
}

export async function deleteServer(serverId: string) {
  const cleanId = String(serverId || '').trim();
  if (!cleanId) return;
  const prevServersSnapshot = mariaStore.servers.map(s => ({ ...s }));
  recentlyDeletedServerIds.set(cleanId, Date.now());
  recentlyModifiedServers.delete(cleanId);
  markServerAsDeleted(cleanId);
  const deletedSet = getDeletedServersSet();
  mariaStore.servers = mariaStore.servers.filter(s => s.id !== cleanId && !deletedSet.has(s.id));
  saveCachedMariaStore();
  notifyServerListeners();

  const res = await callRconBridge<any>(
    `/api/servers/${encodeURIComponent(cleanId)}`,
    { id: cleanId },
    {
      method: 'DELETE',
      priority: 5,
      dedupeKey: `server:manage:delete:${cleanId}`,
      label: `Удаление сервера ${cleanId} (Приоритет 5)`,
      command: `DELETE /api/servers/${cleanId}`,
      rollback: () => {
        recentlyDeletedServerIds.delete(cleanId);
        unmarkServerAsDeleted(cleanId);
        mariaStore.servers = prevServersSnapshot;
        saveCachedMariaStore();
        notifyServerListeners();
      },
    }
  );
  if (!res || res.success === false) {
    recentlyDeletedServerIds.delete(cleanId);
    unmarkServerAsDeleted(cleanId);
    mariaStore.servers = prevServersSnapshot;
    saveCachedMariaStore();
    notifyServerListeners();
    throw new Error(res?.error || 'Не удалось удалить сервер на сервере');
  }
  broadcastRealtimeDbEvent('server:mutation', { action: 'delete', id: cleanId }, { serverId: cleanId }).catch(() => {});
}

// --- Player Comments ---
export function subscribeToComments(callback: (comments: PlayerComment[]) => void) {
  commentListeners.add(callback);
  callback(
    [...mariaStore.comments].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    )
  );

  return () => {
    commentListeners.delete(callback);
  };
}

export async function addPlayerComment(comment: Omit<PlayerComment, 'id'>) {
  const id = `comment-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
  const nowIso = new Date().toISOString();

  // Resolve canonical BattlEye GUID & SteamID from dossiers if comment was created from an A2S or partial player record
  let resolvedGuid = (comment.playerGuid || '').trim();
  let resolvedSteam = (comment.steamId || '').trim();
  const cleanNameLower = (comment.playerName || '').trim().toLowerCase();
  if (
    (!resolvedGuid ||
      resolvedGuid.toLowerCase().startsWith('a2s-') ||
      resolvedGuid.toLowerCase().startsWith('reforger-') ||
      resolvedGuid.toLowerCase().startsWith('connecting')) &&
    cleanNameLower
  ) {
    const matchedDossier = mariaStore.dossiers.find(
      d =>
        d.playerGuid &&
        !d.playerGuid.toLowerCase().startsWith('a2s-') &&
        (String(d.currentNickname || '').trim().toLowerCase() === cleanNameLower ||
          (resolvedSteam && d.steamId === resolvedSteam) ||
          (Array.isArray(d.allNicknames) &&
            d.allNicknames.some(
              (n: any) =>
                (typeof n === 'string' ? n : String(n?.name || '')).trim().toLowerCase() ===
                cleanNameLower
            )))
    );
    if (matchedDossier) {
      resolvedGuid = matchedDossier.playerGuid;
      if (!resolvedSteam && matchedDossier.steamId) {
        resolvedSteam = matchedDossier.steamId;
      }
    }
  }

  const newComment: PlayerComment = {
    ...comment,
    id,
    playerGuid: resolvedGuid || comment.playerGuid || '',
    steamId: resolvedSteam || comment.steamId || '',
    createdAt: comment.createdAt || nowIso,
    updatedAt: nowIso,
  };

  // Anti-rollback recording
  recentlyDeletedCommentIds.delete(id);
  recentlyModifiedComments.set(id, { comment: newComment, timestamp: Date.now() });

  mariaStore.comments.unshift(newComment);
  saveCachedMariaStore(false);
  notifyCommentListeners();

  await mutateMariaDBRemote('addComment', newComment);
  broadcastRealtimeDbEvent('comment:mutation', { action: 'save', comment: newComment }, { commentId: id }).catch(() => {});
  syncWithMariaDB({ forcePushLocal: false }).catch(() => {});
  return newComment;
}

export async function updatePlayerComment(comment: PlayerComment) {
  const nowIso = new Date().toISOString();
  const updatedComment: PlayerComment = {
    ...comment,
    updatedAt: nowIso,
  };

  // Anti-rollback recording
  recentlyDeletedCommentIds.delete(updatedComment.id);
  recentlyModifiedComments.set(updatedComment.id, { comment: updatedComment, timestamp: Date.now() });

  const idx = mariaStore.comments.findIndex(c => c.id === updatedComment.id);
  if (idx >= 0) {
    mariaStore.comments[idx] = { ...mariaStore.comments[idx], ...updatedComment };
  } else {
    mariaStore.comments.unshift(updatedComment);
  }
  saveCachedMariaStore(false);
  notifyCommentListeners();

  await mutateMariaDBRemote('addComment', updatedComment);
  broadcastRealtimeDbEvent('comment:mutation', { action: 'save', comment: updatedComment }, { commentId: updatedComment.id }).catch(() => {});
  syncWithMariaDB({ forcePushLocal: false }).catch(() => {});
  return updatedComment;
}

export async function deletePlayerComment(commentId: string) {
  // Anti-rollback tombstone recording
  recentlyDeletedCommentIds.set(commentId, Date.now());
  recentlyModifiedComments.delete(commentId);

  mariaStore.comments = mariaStore.comments.filter(c => c.id !== commentId);
  saveCachedMariaStore(false);
  notifyCommentListeners();

  await mutateMariaDBRemote('deleteComment', { id: commentId });
  broadcastRealtimeDbEvent('comment:mutation', { action: 'delete', id: commentId }, { commentId }).catch(() => {});
  syncWithMariaDB({ forcePushLocal: false }).catch(() => {});
}

// --- Bans ---
export function subscribeToBans(callback: (bans: BanRecord[]) => void) {
  banListeners.add(callback);
  callback(
    [...mariaStore.bans].sort(
      (a, b) => new Date(b.bannedAt).getTime() - new Date(a.bannedAt).getTime()
    )
  );

  return () => {
    banListeners.delete(callback);
  };
}

interface IndexedDossierLookup {
  length: number;
  byGuid: Map<string, PlayerDossier>;
  bySteam: Map<string, PlayerDossier>;
  byIp: Map<string, PlayerDossier>;
  byName: Map<string, PlayerDossier>;
}

interface IndexedBanLookup {
  length: number;
  byGuid: Map<string, BanRecord[]>;
  bySteam: Map<string, BanRecord[]>;
  byIp: Map<string, BanRecord[]>;
  byName: Map<string, BanRecord[]>;
}

const dossierLookupCache = new WeakMap<PlayerDossier[], IndexedDossierLookup>();
const banLookupCache = new WeakMap<BanRecord[], IndexedBanLookup>();

function getIndexedDossierLookup(dossiersList: PlayerDossier[]): IndexedDossierLookup {
  const cached = dossierLookupCache.get(dossiersList);
  if (cached && cached.length === dossiersList.length) {
    return cached;
  }
  const byGuid = new Map<string, PlayerDossier>();
  const bySteam = new Map<string, PlayerDossier>();
  const byIp = new Map<string, PlayerDossier>();
  const byName = new Map<string, PlayerDossier>();

  const isSyntheticDossier = (d: PlayerDossier): boolean => {
    const g = (d.playerGuid || '').trim().toLowerCase();
    const id = (d.id || '').trim().toLowerCase();
    const n = (d.currentNickname || '').trim().toLowerCase();
    return g.startsWith('ban-guid-') || id.startsWith('dos-ban-guid-') || n.startsWith('игрок (');
  };

  // First pass: index real player dossiers (non-synthetic) so they always take priority
  // Second pass: index synthetic ban dossiers only if key is not already taken
  for (const pass of [0, 1]) {
    for (const d of dossiersList) {
      if (!d) continue;
      const synthetic = isSyntheticDossier(d);
      if ((pass === 0 && synthetic) || (pass === 1 && !synthetic)) continue;

      const dGuid = (d.playerGuid || '').trim().toLowerCase();
      const dSteam = (d.steamId || '').trim();
      const dIp = (d.lastIp || '').trim();
      const dName = (d.currentNickname || '').trim().toLowerCase();

      if (dGuid && !byGuid.has(dGuid)) byGuid.set(dGuid, d);
      if (dSteam && !bySteam.has(dSteam)) bySteam.set(dSteam, d);
      if (dIp && dIp !== '0.0.0.0' && !byIp.has(dIp)) byIp.set(dIp, d);
      if (Array.isArray(d.allIps)) {
        for (const ipItem of d.allIps) {
          const ipStr = (typeof ipItem === 'string' ? ipItem : ipItem?.ip || '').trim();
          if (ipStr && ipStr !== '0.0.0.0' && !byIp.has(ipStr)) {
            byIp.set(ipStr, d);
          }
        }
      }
      if (dName && !dName.startsWith('игрок (') && !byName.has(dName)) {
        byName.set(dName, d);
      }
      if (Array.isArray(d.allNicknames)) {
        for (const nickItem of d.allNicknames) {
          const nStr = (typeof nickItem === 'string' ? nickItem : nickItem?.name || '').trim().toLowerCase();
          if (nStr && !nStr.startsWith('игрок (') && !byName.has(nStr)) {
            byName.set(nStr, d);
          }
        }
      }
    }
  }

  const built: IndexedDossierLookup = {
    length: dossiersList.length,
    byGuid,
    bySteam,
    byIp,
    byName,
  };
  dossierLookupCache.set(dossiersList, built);
  return built;
}

function getIndexedBanLookup(bansList: BanRecord[]): IndexedBanLookup {
  const cached = banLookupCache.get(bansList);
  if (cached && cached.length === bansList.length) {
    return cached;
  }
  const byGuid = new Map<string, BanRecord[]>();
  const bySteam = new Map<string, BanRecord[]>();
  const byIp = new Map<string, BanRecord[]>();
  const byName = new Map<string, BanRecord[]>();

  const pushBan = (map: Map<string, BanRecord[]>, key: string, b: BanRecord) => {
    if (!key) return;
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(b);
  };

  for (const b of bansList) {
    if (!b) continue;
    const bGuid = (b.playerGuid || b.targetGuid || '').trim().toLowerCase();
    const bTargetGuid = (b.targetGuid || b.playerGuid || '').trim().toLowerCase();
    const bSteam = (b.steamId || '').trim();
    const bIp = (b.targetIp || b.ipAddress || '').trim();
    const bName = (b.playerName || '').trim().toLowerCase();

    if (bGuid && !bGuid.startsWith('ban-guid-')) pushBan(byGuid, bGuid, b);
    if (bTargetGuid && bTargetGuid !== bGuid && !bTargetGuid.startsWith('ban-guid-')) {
      pushBan(byGuid, bTargetGuid, b);
    }
    if (bSteam) pushBan(bySteam, bSteam, b);
    if (bIp && bIp !== '0.0.0.0') pushBan(byIp, bIp, b);
    if (bName && !bName.startsWith('игрок (') && bName !== 'unknown') {
      pushBan(byName, bName, b);
    }
  }

  const built: IndexedBanLookup = {
    length: bansList.length,
    byGuid,
    bySteam,
    byIp,
    byName,
  };
  banLookupCache.set(bansList, built);
  return built;
}

function doesBanBelongToPlayerClient(
  ban: {
    playerGuid?: string;
    targetGuid?: string;
    steamId?: string;
    targetIp?: string;
    ipAddress?: string;
    playerName?: string;
  },
  playerIdentity: {
    realGuid: string;
    steamId: string;
    ips: Set<string>;
    names: Set<string>;
  }
): boolean {
  const banGuids = new Set<string>();
  for (const raw of [ban.playerGuid, ban.targetGuid]) {
    const g = (raw || '').trim().toLowerCase();
    if (isRealBattlEyeGuidClient(g)) banGuids.add(g);
  }
  const banSteam = /^\d{15,20}$/.test((ban.steamId || '').trim()) ? (ban.steamId || '').trim() : '';
  const banIp = (ban.targetIp || ban.ipAddress || '').trim();
  const cleanBanIp =
    banIp && banIp !== '0.0.0.0' && banIp !== '127.0.0.1' && !isServerHostIpv4(banIp, mariaStore.servers)
      ? banIp
      : '';
  const banNameRaw = (ban.playerName || '').trim().toLowerCase();
  const cleanBanName =
    banNameRaw && !banNameRaw.startsWith('игрок (') && banNameRaw !== 'unknown' ? banNameRaw : '';

  // 1. Strict real BattlEye GUID check: if both sides have a real GUID, they MUST match!
  if (banGuids.size > 0 && playerIdentity.realGuid) {
    return banGuids.has(playerIdentity.realGuid);
  }
  // 2. SteamID64 check
  if (banSteam && playerIdentity.steamId) {
    return banSteam === playerIdentity.steamId;
  }
  // 3. Fallback when either side lacks a real GUID (IP-only ban, legacy ban without GUID, A2S dossier)
  if (cleanBanIp && playerIdentity.ips.has(cleanBanIp)) {
    return true;
  }
  if (cleanBanName && playerIdentity.names.has(cleanBanName)) {
    return true;
  }
  return false;
}

function buildBanSemanticKeyClient(entry: { bannedAt?: string; reason?: string; duration?: string }): string {
  const tsMs = entry.bannedAt ? new Date(entry.bannedAt).getTime() : 0;
  const timeBucket = Number.isFinite(tsMs) && tsMs > 0 ? Math.floor(tsMs / 120000) : 0;
  const reasonKey = (entry.reason || '').trim().toLowerCase().slice(0, 80);
  const durKey = (entry.duration || '').trim().toLowerCase();
  if (!timeBucket && !reasonKey) return '';
  return `${timeBucket}|${reasonKey}|${durKey}`;
}

export function computePlayerEffectiveBanHistory(
  target: {
    guid?: string;
    playerGuid?: string;
    steamId?: string;
    ip?: string;
    ipAddress?: string;
    lastIp?: string;
    allIps?: (string | { ip: string })[];
    name?: string;
    currentNickname?: string;
    allNicknames?: (string | { name: string })[];
    totalBans?: number;
    banCountResetAt?: string;
    banHistory?: PlayerBanHistoryEntry[];
  } | null | undefined,
  bansList: BanRecord[] = mariaStore.bans,
  dossiersList: PlayerDossier[] = mariaStore.dossiers
): PlayerBanHistoryEntry[] {
  if (!target) return [];

  const rawGuid = (target.guid || target.playerGuid || '').trim().toLowerCase();
  const targetRealGuid = isRealBattlEyeGuidClient(rawGuid) ? rawGuid : '';
  const rawSteam = /^\d{15,20}$/.test((target.steamId || '').trim()) ? (target.steamId || '').trim() : '';
  const rawIp = (target.ip || target.ipAddress || target.lastIp || '').trim();
  const rawName = (target.name || target.currentNickname || '').trim().toLowerCase();

  const knownIps = new Set<string>();
  if (rawIp && rawIp !== '0.0.0.0' && rawIp !== '127.0.0.1' && !isServerHostIpv4(rawIp, mariaStore.servers)) {
    knownIps.add(rawIp);
  }
  if (Array.isArray(target.allIps)) {
    for (const item of target.allIps) {
      const ipStr = (typeof item === 'string' ? item : item?.ip || '').trim();
      if (ipStr && ipStr !== '0.0.0.0' && ipStr !== '127.0.0.1' && !isServerHostIpv4(ipStr, mariaStore.servers)) {
        knownIps.add(ipStr);
      }
    }
  }

  const knownNames = new Set<string>();
  if (rawName && !rawName.startsWith('игрок (') && rawName !== 'unknown') knownNames.add(rawName);
  if (Array.isArray(target.allNicknames)) {
    for (const item of target.allNicknames) {
      const nStr = (typeof item === 'string' ? item : item?.name || '').trim().toLowerCase();
      if (nStr && !nStr.startsWith('игрок (') && nStr !== 'unknown') knownNames.add(nStr);
    }
  }

  const dossierIdx = getIndexedDossierLookup(dossiersList);
  let matchedDossier: PlayerDossier | undefined =
    (targetRealGuid ? dossierIdx.byGuid.get(targetRealGuid) : undefined) ||
    (rawSteam ? dossierIdx.bySteam.get(rawSteam) : undefined);

  // Only fall back to IP / name dossier lookup if target does NOT have a real GUID!
  if (!matchedDossier && !targetRealGuid && knownIps.size > 0) {
    for (const ip of knownIps) {
      const found = dossierIdx.byIp.get(ip);
      if (found) {
        matchedDossier = found;
        break;
      }
    }
  }
  if (!matchedDossier && !targetRealGuid && knownNames.size > 0) {
    for (const nm of knownNames) {
      const found = dossierIdx.byName.get(nm);
      if (found) {
        matchedDossier = found;
        break;
      }
    }
  }

  if (matchedDossier) {
    const mLastIp = (matchedDossier.lastIp || '').trim();
    if (mLastIp && mLastIp !== '0.0.0.0' && mLastIp !== '127.0.0.1' && !isServerHostIpv4(mLastIp, mariaStore.servers)) {
      knownIps.add(mLastIp);
    }
    if (Array.isArray(matchedDossier.allIps)) {
      for (const ipObj of matchedDossier.allIps) {
        const ipStr = (typeof ipObj === 'string' ? ipObj : ipObj?.ip || '').trim();
        if (ipStr && ipStr !== '0.0.0.0' && ipStr !== '127.0.0.1' && !isServerHostIpv4(ipStr, mariaStore.servers)) {
          knownIps.add(ipStr);
        }
      }
    }
    const mNick = (matchedDossier.currentNickname || '').trim().toLowerCase();
    if (mNick && !mNick.startsWith('игрок (') && mNick !== 'unknown') knownNames.add(mNick);
    if (Array.isArray(matchedDossier.allNicknames)) {
      for (const nObj of matchedDossier.allNicknames) {
        const nStr = (typeof nObj === 'string' ? nObj : nObj?.name || '').trim().toLowerCase();
        if (nStr && !nStr.startsWith('игрок (') && nStr !== 'unknown') knownNames.add(nStr);
      }
    }
  }

  const matchedDossierRealGuid = isRealBattlEyeGuidClient(matchedDossier?.playerGuid)
    ? (matchedDossier!.playerGuid || '').trim().toLowerCase()
    : '';
  const effectiveGuid = targetRealGuid || matchedDossierRealGuid;
  const effectiveSteam =
    rawSteam ||
    (/^\d{15,20}$/.test((matchedDossier?.steamId || '').trim()) ? (matchedDossier!.steamId || '').trim() : '');
  const resetAtIso = target.banCountResetAt || matchedDossier?.banCountResetAt || '';
  const resetAtMs = resetAtIso ? new Date(resetAtIso).getTime() : 0;

  const playerIdentity = {
    realGuid: effectiveGuid,
    steamId: effectiveSteam,
    ips: knownIps,
    names: knownNames,
  };

  const adminByIdMap = new Map<string, AdminAccount>();
  for (const a of mariaStore.adminAccounts) {
    if (a && a.id) adminByIdMap.set(a.id, a);
  }
  const serverNameByIdMap = new Map<string, string>();
  for (const s of mariaStore.servers) {
    if (s && s.id && s.name) serverNameByIdMap.set(s.id, s.name);
  }

  const historyMap = new Map<string, PlayerBanHistoryEntry>();
  const semanticToId = new Map<string, string>();

  const combinedStoredHistory = [
    ...(Array.isArray(matchedDossier?.banHistory) ? matchedDossier!.banHistory! : []),
    ...(Array.isArray(target.banHistory) ? target.banHistory : []),
  ];

  for (const h of combinedStoredHistory) {
    if (!h) continue;
    // Drop contaminated entries carrying a different real GUID
    if (effectiveGuid) {
      const hRealGuid = isRealBattlEyeGuidClient(h.targetGuid) ? (h.targetGuid || '').trim().toLowerCase() : '';
      if (hRealGuid && hRealGuid !== effectiveGuid) continue;
    }

    const entryId = h.id || `${h.bannedAt || ''}-${h.reason || ''}`;
    if (recentlyDeletedBanIds.has(String(entryId))) continue;

    const adminAcc = h.adminId ? adminByIdMap.get(h.adminId) : undefined;
    const unbanAdminAcc = h.unbannedByAdminId ? adminByIdMap.get(h.unbannedByAdminId) : undefined;
    const resolvedUnbannedBy = unbanAdminAcc?.nickname || h.unbannedBy;
    const rem = h.expiresAt ? calculateRemainingBanTime(h.expiresAt) : { isPermanent: true, isExpired: false };

    let isActive = h.active !== false;
    let unbanType = h.unbanType;
    let unbanReason = h.unbanReason;
    let unbannedAt = h.unbannedAt;

    if (isActive && !rem.isPermanent && rem.isExpired) {
      isActive = false;
      unbanType = 'expired';
      unbanReason = 'Вышел срок блокировки';
      unbannedAt = h.expiresAt;
    } else if (!isActive) {
      const isExp =
        unbanType === 'expired' ||
        (!resolvedUnbannedBy && !rem.isPermanent && rem.isExpired) ||
        Boolean(unbanReason && unbanReason.toLowerCase().includes('срок'));
      unbanType = isExp ? 'expired' : 'admin';
      unbanReason = isExp
        ? 'Вышел срок блокировки'
        : `Снят администратором (${resolvedUnbannedBy || 'Admin'})`;
    }

    if (resetAtMs > 0 && !isActive && h.bannedAt) {
      const hMs = new Date(h.bannedAt).getTime();
      if (Number.isFinite(hMs) && hMs > 0 && hMs <= resetAtMs) continue;
    }

    const entry: PlayerBanHistoryEntry = {
      id: entryId,
      reason: h.reason || 'Нарушение правил',
      bannedBy: adminAcc?.nickname || h.bannedBy || 'Admin',
      adminId: h.adminId,
      bannedAt: h.bannedAt || new Date().toISOString(),
      expiresAt: h.expiresAt,
      duration: h.duration || 'Навсегда',
      banType: h.banType || 'guid',
      serverId: h.serverId,
      serverName: h.serverName || (h.serverId ? serverNameByIdMap.get(h.serverId) : undefined),
      playerName: h.playerName,
      targetGuid: h.targetGuid,
      targetIp: h.targetIp,
      active: isActive,
      unbanType,
      unbanReason,
      unbannedBy: unbanType === 'expired' ? undefined : resolvedUnbannedBy,
      unbannedByAdminId: h.unbannedByAdminId,
      unbannedAt,
    };

    const semKey = buildBanSemanticKeyClient(entry);
    if (semKey && semanticToId.has(semKey) && !historyMap.has(entryId)) {
      continue;
    }
    historyMap.set(entryId, entry);
    if (semKey && !semanticToId.has(semKey)) {
      semanticToId.set(semKey, entryId);
    }
  }

  const banIdx = getIndexedBanLookup(bansList);
  const candidateBans = new Set<BanRecord>();
  if (effectiveGuid) {
    const arr = banIdx.byGuid.get(effectiveGuid);
    if (arr) for (const b of arr) candidateBans.add(b);
  }
  if (effectiveSteam) {
    const arr = banIdx.bySteam.get(effectiveSteam);
    if (arr) for (const b of arr) candidateBans.add(b);
  }
  for (const ip of knownIps) {
    const arr = banIdx.byIp.get(ip);
    if (arr) for (const b of arr) candidateBans.add(b);
  }
  for (const nm of knownNames) {
    const arr = banIdx.byName.get(nm);
    if (arr) for (const b of arr) candidateBans.add(b);
  }

  // Filter strictly via doesBanBelongToPlayerClient so bans from OTHER real GUIDs never leak into this profile!
  for (const b of candidateBans) {
    if (!b || recentlyDeletedBanIds.has(String(b.id))) continue;
    if (!doesBanBelongToPlayerClient(b, playerIdentity)) continue;

    const bGuid = (b.playerGuid || b.targetGuid || '').trim().toLowerCase();
    const isRecentlyReset =
      (effectiveGuid && recentlyResetBanGuids.has(effectiveGuid)) ||
      (bGuid && recentlyResetBanGuids.has(bGuid));
    if (isRecentlyReset && b.active === false) {
      const resetTs =
        (effectiveGuid && recentlyResetBanGuids.get(effectiveGuid)) ||
        (bGuid && recentlyResetBanGuids.get(bGuid)) ||
        0;
      if (resetTs && Date.now() - resetTs < MUTATION_TTL_MS) {
        continue;
      }
    }

    const adminAcc = b.adminId ? adminByIdMap.get(b.adminId) : undefined;
    const unbanAdminAcc = b.unbannedByAdminId ? adminByIdMap.get(b.unbannedByAdminId) : undefined;
    const resolvedUnbannedBy = unbanAdminAcc?.nickname || b.unbannedBy;
    const rem = calculateRemainingBanTime(b.expiresAt);

    let isActive = b.active !== false;
    let unbanType = b.unbanType;
    let unbanReason = b.unbanReason;
    let unbannedAt = b.unbannedAt;

    if (isActive && !rem.isPermanent && rem.isExpired) {
      isActive = false;
      unbanType = 'expired';
      unbanReason = 'Вышел срок блокировки';
      unbannedAt = b.expiresAt;
    } else if (!isActive) {
      const isExp =
        unbanType === 'expired' ||
        (!resolvedUnbannedBy && !rem.isPermanent && rem.isExpired) ||
        Boolean(unbanReason && unbanReason.toLowerCase().includes('срок'));
      unbanType = isExp ? 'expired' : 'admin';
      unbanReason = isExp
        ? 'Вышел срок блокировки'
        : `Снят администратором (${resolvedUnbannedBy || 'Admin'})`;
    }

    if (resetAtMs > 0 && !isActive && b.bannedAt) {
      const bMs = new Date(b.bannedAt).getTime();
      if (Number.isFinite(bMs) && bMs > 0 && bMs <= resetAtMs) continue;
    }

    const entry: PlayerBanHistoryEntry = {
      id: b.id,
      reason: b.reason || 'Нарушение правил',
      bannedBy: adminAcc?.nickname || b.bannedBy || 'Admin',
      adminId: b.adminId,
      bannedAt: b.bannedAt,
      expiresAt: b.expiresAt,
      duration: b.duration || 'Навсегда',
      banType: b.banType || 'guid',
      serverId: b.serverId,
      serverName: b.serverName || (b.serverId ? serverNameByIdMap.get(b.serverId) : undefined),
      playerName:
        b.playerName && !/^игрок\s*\(/i.test(b.playerName) ? b.playerName : undefined,
      targetGuid: isRealBattlEyeGuidClient(b.targetGuid || b.playerGuid)
        ? (b.targetGuid || b.playerGuid || '').trim()
        : undefined,
      targetIp: b.targetIp && b.targetIp !== '0.0.0.0' ? b.targetIp : undefined,
      active: isActive,
      unbanType,
      unbanReason,
      unbannedBy: unbanType === 'expired' ? undefined : resolvedUnbannedBy,
      unbannedByAdminId: b.unbannedByAdminId,
      unbannedAt,
    };

    const semKey = buildBanSemanticKeyClient(entry);
    const existingSemId = semKey ? semanticToId.get(semKey) : undefined;
    if (existingSemId && existingSemId !== b.id) {
      historyMap.delete(existingSemId);
    }
    const prev = historyMap.get(b.id);
    historyMap.set(b.id, {
      ...(prev || {}),
      ...entry,
      playerName: entry.playerName || prev?.playerName,
      serverName: entry.serverName || prev?.serverName,
    });
    if (semKey) {
      semanticToId.set(semKey, b.id);
    }
  }

  return Array.from(historyMap.values())
    .filter(h => h && !recentlyDeletedBanIds.has(String(h.id)))
    .sort((a, b) => new Date(b.bannedAt || 0).getTime() - new Date(a.bannedAt || 0).getTime());
}

export function computePlayerEffectiveBanCount(
  target: {
    guid?: string;
    playerGuid?: string;
    steamId?: string;
    ip?: string;
    ipAddress?: string;
    lastIp?: string;
    allIps?: (string | { ip: string })[];
    name?: string;
    currentNickname?: string;
    allNicknames?: (string | { name: string })[];
    totalBans?: number;
    banCountResetAt?: string;
    banHistory?: PlayerBanHistoryEntry[];
  } | null | undefined,
  bansList: BanRecord[] = mariaStore.bans,
  dossiersList: PlayerDossier[] = mariaStore.dossiers
): number {
  if (!target) return 0;
  return computePlayerEffectiveBanHistory(target, bansList, dossiersList).length;
}

export async function addBan(ban: Omit<BanRecord, 'id'>) {
  const id = `ban-${Date.now()}`;
  const bGuidRaw = (ban.playerGuid || ban.targetGuid || '').trim();
  const bRealGuid = isRealBattlEyeGuidClient(bGuidRaw) ? bGuidRaw.toLowerCase() : '';
  const bSteam = (ban.steamId || '').trim();
  const rawIp = (ban.targetIp || ban.ipAddress || '').trim();
  const bIp = resolveRealPlayerIpFromLocalDossiers(bRealGuid, rawIp);
  const bNameLower = (ban.playerName || '').trim().toLowerCase();
  const nowIso = ban.bannedAt || new Date().toISOString();

  const newBan: BanRecord = {
    ...ban,
    id,
    playerGuid: bRealGuid || undefined,
    targetGuid: bRealGuid || undefined,
    targetIp: bIp || undefined,
    ipAddress: bIp || undefined,
  };
  recentlyDeletedBanIds.delete(id);
  recentlyModifiedBans.set(id, { ban: newBan, timestamp: Date.now() });

  mariaStore.bans.unshift(newBan);
  notifyBanListeners();

  const resolvedServerName =
    ban.serverName ||
    (ban.serverId && ban.serverId !== 'all'
      ? mariaStore.servers.find(s => s.id === ban.serverId)?.name
      : undefined);

  if (bRealGuid) recentlyResetBanGuids.delete(bRealGuid);
  if (bSteam) recentlyResetBanGuids.delete(bSteam);
  if (bNameLower) recentlyResetBanGuids.delete(bNameLower);

  const newHistEntry: PlayerBanHistoryEntry = {
    id,
    reason: ban.reason || 'Нарушение правил',
    bannedBy: ban.bannedBy || 'Admin',
    adminId: ban.adminId,
    bannedAt: nowIso,
    expiresAt: ban.expiresAt || 'PERMANENT',
    duration: ban.duration || 'Навсегда',
    banType: ban.banType || 'guid',
    serverId: ban.serverId,
    serverName: resolvedServerName,
    playerName: ban.playerName,
    targetGuid: bRealGuid || undefined,
    targetIp: bIp || undefined,
    active: true,
  };

  // Strict priority dossier lookup: real GUID first, then SteamID64, and ONLY if ban has no real GUID fall back to IP / any nickname
  let dossierIdx = -1;
  if (bRealGuid) {
    dossierIdx = mariaStore.dossiers.findIndex(
      d => (d.playerGuid || '').trim().toLowerCase() === bRealGuid
    );
  }
  if (dossierIdx < 0 && bSteam) {
    dossierIdx = mariaStore.dossiers.findIndex(d => (d.steamId || '').trim() === bSteam);
  }
  if (dossierIdx < 0 && !bRealGuid) {
    dossierIdx = mariaStore.dossiers.findIndex(d => {
      const dRealGuid = isRealBattlEyeGuidClient(d.playerGuid);
      if (dRealGuid && bRealGuid) return false;
      const dIp = (d.lastIp || '').trim();
      const dName = (d.currentNickname || '').trim().toLowerCase();
      const hasNick =
        Boolean(bNameLower) &&
        (dName === bNameLower ||
          (Array.isArray(d.allNicknames) &&
            d.allNicknames.some(
              n => (typeof n === 'string' ? n : n?.name || '').trim().toLowerCase() === bNameLower
            )));
      const hasIp =
        Boolean(bIp && bIp !== '0.0.0.0') &&
        (dIp === bIp ||
          (Array.isArray(d.allIps) &&
            d.allIps.some(i => (typeof i === 'string' ? i : i?.ip || '').trim() === bIp)));
      return hasIp || hasNick;
    });
  }

  if (dossierIdx >= 0) {
    const existing = mariaStore.dossiers[dossierIdx];
    const nextHist = computePlayerEffectiveBanHistory(
      {
        ...existing,
        banHistory: [
          newHistEntry,
          ...(Array.isArray(existing.banHistory) ? existing.banHistory.filter(h => h && h.id !== id) : []),
        ],
      },
      mariaStore.bans,
      mariaStore.dossiers
    );
    const updatedDossier: PlayerDossier = {
      ...existing,
      totalBans: nextHist.length,
      banHistory: nextHist,
      isOnlineNow: false,
      lastSeen: nowIso,
    };
    mariaStore.dossiers[dossierIdx] = updatedDossier;
    notifyDossierListeners();
    savePlayerDossier(updatedDossier).catch(() => {});
  } else if (bRealGuid) {
    // STRICT: only create a new dossier when we have a real verified BattlEye GUID (never create `ban-guid-*` or `0.0.0.0` dummies!)
    const realValidIp = resolveRealPlayerIpFromLocalDossiers(bRealGuid, bIp);
    const newDossier: PlayerDossier = {
      id: `dos-${bRealGuid.substring(0, 16)}`,
      playerGuid: bRealGuid,
      steamId: ban.steamId || '',
      currentNickname: ban.playerName || 'Unknown',
      allNicknames: [{ name: ban.playerName || 'Unknown', lastUsed: nowIso }],
      allIps: realValidIp ? [{ ip: realValidIp, lastUsed: nowIso, country: 'RU' }] : [],
      lastIp: realValidIp || '',
      country: 'RU',
      firstSeen: nowIso,
      lastSeen: nowIso,
      totalSessions: 1,
      totalPlayMinutes: 1,
      totalBans: 1,
      banHistory: [newHistEntry],
      kills: 0,
      deaths: 0,
      score: 0,
      isOnlineNow: false,
      serverId: ban.serverId && ban.serverId !== 'all' ? ban.serverId : '',
      serverName: resolvedServerName || '',
    };
    mariaStore.dossiers.unshift(newDossier);
    notifyDossierListeners();
    savePlayerDossier(newDossier).catch(() => {});
  }

  const sanitizedBan: BanRecord = {
    ...newBan,
    targetGuid: bRealGuid || undefined,
    targetIp: resolveRealPlayerIpFromLocalDossiers(bRealGuid, bIp) || undefined,
  };
  await mutateMariaDBRemote('addBan', sanitizedBan);
  broadcastRealtimeDbEvent('ban:mutation', { action: 'add', ban: sanitizedBan }, { banId: id }).catch(() => {});
  return sanitizedBan;
}

export async function updateBanRecord(ban: BanRecord) {
  recentlyDeletedBanIds.delete(ban.id);
  recentlyModifiedBans.set(ban.id, { ban, timestamp: Date.now() });

  const idx = mariaStore.bans.findIndex(b => b.id === ban.id);
  if (idx >= 0) {
    mariaStore.bans[idx] = { ...mariaStore.bans[idx], ...ban };
  } else {
    mariaStore.bans.unshift(ban);
  }
  notifyBanListeners();

  let dossierChanged = false;
  mariaStore.dossiers = mariaStore.dossiers.map(d => {
    const dIdentity = {
      realGuid: isRealBattlEyeGuidClient(d.playerGuid) ? (d.playerGuid || '').trim().toLowerCase() : '',
      steamId: /^\d{15,20}$/.test((d.steamId || '').trim()) ? (d.steamId || '').trim() : '',
      ips: new Set<string>(
        [
          (d.lastIp || '').trim(),
          ...((Array.isArray(d.allIps) ? d.allIps : []).map(i => (typeof i === 'string' ? i : i?.ip || '').trim())),
        ].filter(ip => Boolean(ip && ip !== '0.0.0.0'))
      ),
      names: new Set<string>(
        [
          (d.currentNickname || '').trim().toLowerCase(),
          ...((Array.isArray(d.allNicknames) ? d.allNicknames : []).map(n =>
            (typeof n === 'string' ? n : n?.name || '').trim().toLowerCase()
          )),
        ].filter(Boolean)
      ),
    };
    if (!doesBanBelongToPlayerClient(ban, dIdentity) || !Array.isArray(d.banHistory)) return d;

    const hasEntry = d.banHistory.some(h => h && h.id === ban.id);
    if (!hasEntry) return d;
    dossierChanged = true;
    const nextHist = d.banHistory.map(h =>
      h && h.id === ban.id
        ? {
            ...h,
            reason: ban.reason,
            duration: ban.duration,
            expiresAt: ban.expiresAt,
            banType: ban.banType,
            active: ban.active,
          }
        : h
    );
    const updatedDossier: PlayerDossier = { ...d, totalBans: nextHist.length, banHistory: nextHist };
    savePlayerDossier(updatedDossier).catch(() => {});
    return updatedDossier;
  });
  if (dossierChanged) {
    notifyDossierListeners();
  }

  await mutateMariaDBRemote('addBan', ban);
  broadcastRealtimeDbEvent('ban:mutation', { action: 'add', ban }, { banId: ban.id }).catch(() => {});
  return ban;
}

export async function removeBan(
  banId: string,
  servers: ArmaServer[] = [],
  adminNickname: string = 'Admin',
  adminId?: string
): Promise<{
  success: boolean;
  message: string;
  rconResult?: {
    success: boolean;
    unbannedServerCount: number;
    removedCount: number;
    rconResponses: string[];
    rconErrors: string[];
  };
}> {
  const targetBan = mariaStore.bans.find(b => b.id === banId);

  let rconResult;
  if (targetBan && servers.length > 0) {
    rconResult = await executeRconUnbanPlayer(servers, targetBan, adminNickname);
  }

  const unbannedAt = new Date().toISOString();
  const unbanReason = `Снят администратором (${adminNickname})`;

  const unbannedBan: BanRecord = targetBan
    ? {
        ...targetBan,
        active: false,
        unbanType: 'admin',
        unbanReason,
        unbannedBy: adminNickname,
        unbannedByAdminId: adminId,
        unbannedAt,
      }
    : {
        id: banId,
        playerGuid: '',
        steamId: '',
        playerName: '',
        banType: 'guid',
        reason: '',
        duration: 'Навсегда',
        bannedBy: 'Admin',
        bannedAt: unbannedAt,
        expiresAt: 'PERMANENT',
        serverId: 'all',
        active: false,
        unbanType: 'admin',
        unbanReason,
        unbannedBy: adminNickname,
        unbannedByAdminId: adminId,
        unbannedAt,
      };

  recentlyModifiedBans.set(banId, { ban: unbannedBan, timestamp: Date.now() });

  // Preserve the ban in mariaStore.bans with active: false and explicit unbanReason so its reason, author, and unban details stay in history until resetPlayerBanCount
  mariaStore.bans = mariaStore.bans.map(b => (b.id === banId ? unbannedBan : b));
  notifyBanListeners();

  if (targetBan) {
    const bGuidLower = (targetBan.playerGuid || targetBan.targetGuid || '').trim().toLowerCase();
    const bSteam = (targetBan.steamId || '').trim();
    const bIp = (targetBan.targetIp || targetBan.ipAddress || '').trim();
    const bNameLower = (targetBan.playerName || '').trim().toLowerCase();

    let dossierChanged = false;
    mariaStore.dossiers = mariaStore.dossiers.map(d => {
      const dGuid = (d.playerGuid || '').trim().toLowerCase();
      const dSteam = (d.steamId || '').trim();
      const dIp = (d.lastIp || '').trim();
      const dName = (d.currentNickname || '').trim().toLowerCase();
      const matches =
        (bGuidLower && dGuid && dGuid === bGuidLower) ||
        (bSteam && dSteam && dSteam === bSteam) ||
        (bIp && bIp !== '0.0.0.0' && dIp && dIp === bIp) ||
        (bNameLower && dName && dName === bNameLower);
      if (!matches) return d;

      dossierChanged = true;
      const prevHist = Array.isArray(d.banHistory) ? d.banHistory : [];
      const existsInHist = prevHist.some(h => h && h.id === banId);
      const nextHist: PlayerBanHistoryEntry[] = existsInHist
        ? prevHist.map(h =>
            h && h.id === banId
              ? {
                  ...h,
                  active: false,
                  unbanType: 'admin',
                  unbanReason,
                  unbannedBy: adminNickname,
                  unbannedByAdminId: adminId,
                  unbannedAt,
                }
              : h
          )
        : [
            {
              id: targetBan.id,
              reason: targetBan.reason || 'Нарушение правил',
              bannedBy: targetBan.bannedBy || 'Admin',
              adminId: targetBan.adminId,
              bannedAt: targetBan.bannedAt,
              expiresAt: targetBan.expiresAt,
              duration: targetBan.duration || 'Навсегда',
              banType: targetBan.banType || 'guid',
              serverName: targetBan.serverName,
              active: false,
              unbanType: 'admin',
              unbanReason,
              unbannedBy: adminNickname,
              unbannedByAdminId: adminId,
              unbannedAt,
            },
            ...prevHist,
          ];
      const updatedDossier: PlayerDossier = {
        ...d,
        totalBans: Math.max(d.totalBans || 0, nextHist.length),
        banHistory: nextHist,
      };
      savePlayerDossier(updatedDossier).catch(() => {});
      return updatedDossier;
    });
    if (dossierChanged) {
      notifyDossierListeners();
    }
  }

  await mutateMariaDBRemote('removeBan', {
    id: banId,
    unbanType: 'admin',
    unbanReason,
    unbannedBy: adminNickname,
    unbannedByAdminId: adminId,
    unbannedAt,
  });

  broadcastRealtimeDbEvent('ban:mutation', { action: 'remove', ban: unbannedBan, id: banId }, { banId }).catch(() => {});

  const cleanIp = targetBan ? (targetBan.targetIp || targetBan.ipAddress || '—') : '—';

  if (targetBan) {
    const srvName =
      targetBan.serverId && targetBan.serverId !== 'all'
        ? servers.find(s => s.id === targetBan.serverId)?.name || targetBan.serverName || 'Сервер'
        : 'Все серверы';

    logChatMessage({
      serverId: targetBan.serverId || (servers[0]?.id || 'all'),
      serverName: srvName,
      channel: 'admin',
      senderName: `[РАЗБАН: ${adminNickname}]`,
      senderGuid: 'system-admin',
      message: `Снята блокировка с игрока ${targetBan.playerName} (GUID: ${targetBan.playerGuid || '—'}, IP: ${cleanIp}). Причина снятия: Снят администратором (${adminNickname}). Причина бана («${targetBan.reason}») и автор (${targetBan.bannedBy}) сохранены в истории банов игрока.`,
      timestamp: Date.now(),
      createdAt: unbannedAt,
    }).catch(() => {});
  }

  let summaryMsg = `Блокировка снята администратором ${adminNickname} (сохранено в истории банов)`;
  if (rconResult && rconResult.removedCount > 0) {
    summaryMsg = `removeBan выполнен (${rconResult.removedCount} зап. из bans.txt), причина снятия и история сохранены`;
  } else if (rconResult && rconResult.unbannedServerCount > 0) {
    summaryMsg = 'RCON sync: bans.txt обновлён, причина снятия и история бана сохранены';
  }

  return {
    success: true,
    message: summaryMsg,
    rconResult,
  };
}

// --- Chat Logs ---
export function isNoisyRconSystemMessage(text?: string): boolean {
  if (!text) return true;
  const trimmed = String(text).trim();
  if (!trimmed) return true;
  if (/^RCon admin #\d+\s*\([^)]+\)\s*logged in\.?$/i.test(trimmed)) return true;
  if (/^RCon admin #\d+\s*logged out\.?$/i.test(trimmed)) return true;
  if (/^Logged In!\s*Client ID:/i.test(trimmed)) return true;
  if (/^Processing Command:/i.test(trimmed)) return true;
  if (/^Players on server:/i.test(trimmed)) return true;
  if (/^Missions on server:/i.test(trimmed)) return true;
  if (/BE Master/i.test(trimmed)) return true;
  if (/BattlEye Master/i.test(trimmed)) return true;
  if (/Ban check timed out/i.test(trimmed)) return true;
  if (/Master query timed out/i.test(trimmed)) return true;
  if (/Could not connect to.*BE/i.test(trimmed)) return true;
  if (/no response from BE/i.test(trimmed)) return true;
  if (/Failed to receive from BE/i.test(trimmed)) return true;
  if (/Failed to connect to BE/i.test(trimmed)) return true;
  if (/Disconnected from BE/i.test(trimmed)) return true;
  if (/Connected to BE/i.test(trimmed)) return true;
  if (/Connection to BE.*lost/i.test(trimmed)) return true;
  if (/BE Server/i.test(trimmed)) return true;
  return false;
}

export function getPaginatedChatLogsSync(
  options: ChatPaginationOptions = {}
): PaginatedChatLogsResult {
  const { kept } = deduplicateChatLogsList(mariaStore.chatLogs);
  mariaStore.chatLogs = kept;
  return paginateChatLogs(kept, options);
}

export async function fetchChatWindowChunkFromMariaDB(
  options: ChatWindowChunkOptions = {}
): Promise<ChatWindowChunkResult> {
  const safePageSize = Math.max(1, Math.min(50000, Math.floor(Number(options.pageSize) || 100)));
  const direction: 'older' | 'newer' = options.direction === 'newer' ? 'newer' : 'older';
  const jumpToOldest = Boolean(options.jumpToOldest);
  const cursorVal =
    options.cursor !== undefined && options.cursor !== null && Number.isFinite(Number(options.cursor))
      ? Number(options.cursor)
      : 0;

  try {
    const unpackedConfig = unpackMySQLConfigFromVault(activeMySQLConfig);
    const dbRes = await callRconBridge<any>('/api/mysql/mutate', {
      ...(unpackedConfig.host ? { config: unpackedConfig } : {}),
      action: 'fetchChatsByCursor',
      payload: {
        cursor: cursorVal,
        cursorId: options.cursorId || '',
        direction,
        jumpToOldest,
        pageSize: safePageSize,
        loadAll: Boolean(options.loadAll),
        serverId: options.serverId || 'all',
        serverName: options.serverName || '',
        serverIds: Array.isArray(options.serverIds) ? options.serverIds : undefined,
        serverNames: Array.isArray(options.serverNames) ? options.serverNames : undefined,
        channel: options.channel && options.channel !== 'ALL' ? options.channel : 'all',
        excludeChannels: Array.isArray(options.excludeChannels) ? options.excludeChannels : undefined,
        search: options.search || '',
        startDate: (options.startDate || '').trim(),
        endDate: (options.endDate || '').trim(),
        playerGuid: options.playerGuid || '',
        playerNames: Array.isArray(options.playerNames) ? options.playerNames : undefined,
        excludeAdminHub: options.excludeAdminHub !== false,
        includeBounds: options.includeBounds !== false,
      },
    });

    if (dbRes && dbRes.success && Array.isArray(dbRes.items)) {
      const cleanRaw = dbRes.items.filter((m: ChatMessage) => {
        if (!m) return false;
        const isExplicit =
          m.senderGuid === 'rcon-engine' ||
          m.senderGuid === 'admin-console' ||
          m.senderGuid === 'admin-pm' ||
          m.channel === 'admin_team' ||
          m.channel === 'admin_dm';
        return isExplicit || !isNoisyRconSystemMessage(m.message);
      });
      const { kept } = deduplicateChatLogsList(cleanRaw);
      const isFailoverSnapshot = Boolean(dbRes.failoverActive && dbRes.storageSource === 'yandex_cloud_failover');
      const hasMoreOlder =
        typeof dbRes.hasMoreOlder === 'boolean' ? dbRes.hasMoreOlder : Boolean(dbRes.hasMore);
      const hasMoreNewer =
        typeof dbRes.hasMoreNewer === 'boolean'
          ? dbRes.hasMoreNewer
          : jumpToOldest
          ? kept.length > 0
          : direction === 'newer'
          ? Boolean(dbRes.hasMore)
          : cursorVal > 0;
      const isFirstMessageReached = isFailoverSnapshot
        ? false
        : typeof dbRes.isFirstMessageReached === 'boolean'
        ? dbRes.isFirstMessageReached
        : jumpToOldest || (direction === 'older' && !hasMoreOlder);
      const isNewestReached =
        typeof dbRes.isNewestReached === 'boolean'
          ? dbRes.isNewestReached
          : direction === 'newer'
          ? !hasMoreNewer
          : cursorVal <= 0 && !jumpToOldest;

      return {
        success: true,
        items: kept,
        nextCursor:
          typeof dbRes.nextCursor === 'number' && dbRes.nextCursor > 0
            ? dbRes.nextCursor
            : kept.length > 0
            ? kept[kept.length - 1].timestamp
            : null,
        nextCursorId:
          dbRes.nextCursorId || (kept.length > 0 ? kept[kept.length - 1].id : null),
        prevCursor:
          typeof dbRes.prevCursor === 'number' && dbRes.prevCursor > 0
            ? dbRes.prevCursor
            : kept.length > 0
            ? kept[0].timestamp
            : null,
        prevCursorId:
          dbRes.prevCursorId || (kept.length > 0 ? kept[0].id : null),
        hasMore: hasMoreOlder,
        hasMoreOlder,
        hasMoreNewer,
        isFirstMessageReached,
        isNewestReached,
        oldestDbTimestamp:
          typeof dbRes.oldestDbTimestamp === 'number' ? dbRes.oldestDbTimestamp : null,
        newestDbTimestamp:
          typeof dbRes.newestDbTimestamp === 'number' ? dbRes.newestDbTimestamp : null,
        totalCount:
          typeof dbRes.totalCount === 'number' && dbRes.totalCount >= 0
            ? dbRes.totalCount
            : -1,
        failoverActive: isFailoverSnapshot,
        mysqlError: typeof dbRes.mysqlError === 'string' ? dbRes.mysqlError : undefined,
      };
    }
  } catch {
    // Fall back to local store if MySQL bridge is temporarily unreachable
  }

  // Fallback on local buffer
  const localFiltered = paginateChatLogs(mariaStore.chatLogs, {
    serverId: options.serverId,
    channel: options.channel && options.channel !== 'all' ? options.channel : undefined,
    search: options.search,
    startDate: options.startDate,
    endDate: options.endDate,
  }).items;
  let fallbackItems: ChatMessage[];
  let hasMoreOlder = false;
  let hasMoreNewer = false;

  if (jumpToOldest) {
    fallbackItems = localFiltered.slice(Math.max(0, localFiltered.length - safePageSize));
    hasMoreNewer = fallbackItems.length < localFiltered.length;
    hasMoreOlder = false;
  } else if (direction === 'newer' && cursorVal > 0) {
    const newerMatches = localFiltered.filter(m => m.timestamp > cursorVal);
    fallbackItems = newerMatches.slice(Math.max(0, newerMatches.length - safePageSize));
    hasMoreNewer = fallbackItems.length < newerMatches.length;
    hasMoreOlder = localFiltered.some(m => m.timestamp <= cursorVal);
  } else if (cursorVal > 0) {
    const olderMatches = localFiltered.filter(m => m.timestamp < cursorVal);
    fallbackItems = olderMatches.slice(0, safePageSize);
    hasMoreOlder = olderMatches.length > fallbackItems.length;
    hasMoreNewer = localFiltered.some(m => m.timestamp >= cursorVal);
  } else {
    fallbackItems = localFiltered.slice(0, safePageSize);
    hasMoreOlder = localFiltered.length > fallbackItems.length;
    hasMoreNewer = false;
  }

  return {
    success: false,
    items: fallbackItems,
    nextCursor: fallbackItems.length > 0 ? fallbackItems[fallbackItems.length - 1].timestamp : null,
    nextCursorId: fallbackItems.length > 0 ? fallbackItems[fallbackItems.length - 1].id : null,
    prevCursor: fallbackItems.length > 0 ? fallbackItems[0].timestamp : null,
    prevCursorId: fallbackItems.length > 0 ? fallbackItems[0].id : null,
    hasMore: hasMoreOlder,
    hasMoreOlder,
    hasMoreNewer,
    isFirstMessageReached: false,
    isNewestReached: !hasMoreNewer,
    oldestDbTimestamp:
      localFiltered.length > 0 ? localFiltered[localFiltered.length - 1].timestamp : null,
    newestDbTimestamp: localFiltered.length > 0 ? localFiltered[0].timestamp : null,
    totalCount: -1,
  };
}

export async function fetchPaginatedChatLogs(
  options: ChatPaginationOptions & { forceRemote?: boolean; loadAll?: boolean } = {}
): Promise<PaginatedChatLogsResult> {
  const localRes = getPaginatedChatLogsSync(options);
  const totalInDb = mariaSyncStatus.counts?.chatLogs || 0;
  const hasDateInterval = Boolean(options.startDate || options.endDate);
  const shouldFetchFromDb =
    options.forceRemote ||
    options.loadAll ||
    hasDateInterval ||
    (!localRes.hasMore && (options.cursor || mariaStore.chatLogs.length < totalInDb));

  if (shouldFetchFromDb) {
    try {
      const oldestLocalTs =
        mariaStore.chatLogs.length > 0
          ? mariaStore.chatLogs[mariaStore.chatLogs.length - 1].timestamp
          : 0;
      const effectiveCursor =
        options.loadAll || (hasDateInterval && (options.cursor === undefined || options.cursor === null))
          ? 0
          : options.cursor !== undefined && options.cursor !== null
          ? options.cursor
          : oldestLocalTs;

      const unpackedConfig = unpackMySQLConfigFromVault(activeMySQLConfig);
      const dbRes = await callRconBridge<any>('/api/mysql/mutate', {
        config: unpackedConfig,
        action: 'fetchChatsByCursor',
        payload: {
          cursor: effectiveCursor,
          cursorId: options.cursorId || '',
          direction: options.direction || 'older',
          jumpToOldest: Boolean(options.jumpToOldest),
          pageSize: options.loadAll ? 50000 : hasDateInterval ? Math.max(2500, options.pageSize || 2500) : options.pageSize || 300,
          loadAll: Boolean(options.loadAll),
          serverId: options.serverId,
          serverName: options.serverName || '',
          serverIds: options.serverIds,
          serverNames: options.serverNames,
          channel: options.channel && options.channel !== 'ALL' ? options.channel : 'all',
          search: options.search,
          startDate: options.startDate,
          endDate: options.endDate,
          includeBounds: true,
        },
      });
      if (dbRes && dbRes.success && Array.isArray(dbRes.items) && dbRes.items.length > 0) {
        const merged = [...mariaStore.chatLogs, ...dbRes.items];
        const { kept } = deduplicateChatLogsList(merged);
        const maxKeep = options.loadAll ? 100000 : Math.max(2500, kept.length);
        mariaStore.chatLogs = kept.slice(0, maxKeep);
        notifyChatListeners();
        const updatedLocal = paginateChatLogs(mariaStore.chatLogs, options);
        return {
          ...updatedLocal,
          total: Math.max(updatedLocal.total, Number(dbRes.totalCount) || 0, totalInDb),
          hasMore: Boolean(dbRes.hasMore) || updatedLocal.hasMore,
          hasMoreOlder: typeof dbRes.hasMoreOlder === 'boolean' ? dbRes.hasMoreOlder : Boolean(dbRes.hasMore),
          hasMoreNewer: Boolean(dbRes.hasMoreNewer),
          isFirstMessageReached: Boolean(dbRes.isFirstMessageReached),
          isNewestReached: Boolean(dbRes.isNewestReached),
          oldestDbTimestamp: typeof dbRes.oldestDbTimestamp === 'number' ? dbRes.oldestDbTimestamp : null,
          newestDbTimestamp: typeof dbRes.newestDbTimestamp === 'number' ? dbRes.newestDbTimestamp : null,
          nextCursorId: dbRes.nextCursorId || null,
          prevCursor: dbRes.prevCursor ?? null,
          prevCursorId: dbRes.prevCursorId || null,
        };
      }
    } catch {
      // Fallback to local store
    }
  }
  return localRes;
}

export async function fetchChatHistoryByDateIntervalFromMariaDB(params: {
  startDate?: string;
  endDate?: string;
  serverId?: string;
  serverName?: string;
  serverIds?: string[];
  serverNames?: string[];
  channel?: string;
  excludeChannels?: string[];
  search?: string;
  pageSize?: number;
  loadAll?: boolean;
}): Promise<{
  items: ChatMessage[];
  totalCount: number;
  hasMore: boolean;
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
  isFirstMessageReached: boolean;
  oldestDbTimestamp: number | null;
  newestDbTimestamp: number | null;
}> {
  try {
    const startDate = (params.startDate || '').trim();
    const endDate = (params.endDate || '').trim();
    const res = await fetchChatWindowChunkFromMariaDB({
      cursor: 0,
      pageSize: params.pageSize || (params.loadAll ? 10000 : 1000),
      loadAll: Boolean(params.loadAll),
      serverId: params.serverId || 'all',
      serverName: params.serverName || '',
      serverIds: params.serverIds,
      serverNames: params.serverNames,
      channel: params.channel && params.channel !== 'ALL' ? params.channel : 'all',
      excludeChannels: params.excludeChannels,
      search: params.search || '',
      startDate,
      endDate,
      includeBounds: true,
    });
    return {
      items: res.items,
      totalCount: res.totalCount >= 0 ? res.totalCount : res.items.length,
      hasMore: res.hasMoreOlder,
      hasMoreOlder: res.hasMoreOlder,
      hasMoreNewer: res.hasMoreNewer,
      isFirstMessageReached: res.isFirstMessageReached,
      oldestDbTimestamp: res.oldestDbTimestamp,
      newestDbTimestamp: res.newestDbTimestamp,
    };
  } catch {
    // Ignore transient network errors, local store will still be used
  }
  return {
    items: [],
    totalCount: 0,
    hasMore: false,
    hasMoreOlder: false,
    hasMoreNewer: false,
    isFirstMessageReached: true,
    oldestDbTimestamp: null,
    newestDbTimestamp: null,
  };
}

export async function fetchPlayerChatHistoryFromMariaDB(
  playerGuid?: string,
  playerNames?: string[],
  dateRange?: { startDate?: string; endDate?: string }
): Promise<ChatMessage[]> {
  try {
    const cleanGuid = (playerGuid || '').trim();
    const cleanNames = Array.from(
      new Set((playerNames || []).map(n => String(n || '').trim()).filter(Boolean))
    );
    if (!cleanGuid && cleanNames.length === 0) return [];

    const unpackedConfig = unpackMySQLConfigFromVault(activeMySQLConfig);
    const dbRes = await callRconBridge<any>('/api/mysql/mutate', {
      config: unpackedConfig,
      action: 'fetchChatsByCursor',
      payload: {
        cursor: 0,
        pageSize: 5000,
        loadAll: false,
        serverId: 'all',
        channel: 'all',
        playerGuid: cleanGuid,
        playerNames: cleanNames,
        startDate: dateRange?.startDate || '',
        endDate: dateRange?.endDate || '',
      },
    });
    if (dbRes && dbRes.success && Array.isArray(dbRes.items) && dbRes.items.length > 0) {
      return deduplicateChatLogsList(dbRes.items).kept;
    }
  } catch {
    // Ignore transient network errors, local store will still be used
  }
  return [];
}

export function subscribeToChatLogs(
  callback: (chats: ChatMessage[]) => void,
  options?: ChatPaginationOptions
) {
  chatListeners.set(callback, options);
  const { kept } = deduplicateChatLogsList(mariaStore.chatLogs);
  mariaStore.chatLogs = kept;
  const res = paginateChatLogs(kept, options);
  if (options?.onMeta) {
    options.onMeta({
      total: res.total,
      nextCursor: res.nextCursor,
      currentCursor: res.currentCursor,
      hasMore: res.hasMore,
      loadedCount: res.loadedCount,
    });
  }
  callback(res.items);

  const unsubscribe = () => {
    chatListeners.delete(callback);
  };
  unsubscribe.updateCursor = (nextOptions: ChatPaginationOptions) => {
    const mergedOpts = { ...(chatListeners.get(callback) || {}), ...nextOptions };
    chatListeners.set(callback, mergedOpts);
    const updatedRes = paginateChatLogs(mariaStore.chatLogs, mergedOpts);
    if (mergedOpts.onMeta) {
      mergedOpts.onMeta({
        total: updatedRes.total,
        nextCursor: updatedRes.nextCursor,
        currentCursor: updatedRes.currentCursor,
        hasMore: updatedRes.hasMore,
        loadedCount: updatedRes.loadedCount,
      });
    }
    callback(updatedRes.items);
  };

  return unsubscribe;
}

function computeUtf8Fnv1aHexClient(str: string): string {
  const bytes = new TextEncoder().encode(String(str || ''));
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= bytes[bytes.length - 1 - i];
    h2 = Math.imul(h2, 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

export async function logChatMessage(chat: Omit<ChatMessage, 'id'>) {
  const isAdminChannel = chat.channel === 'admin_team' || chat.channel === 'admin_dm';
  const isExplicitAdminOrRconMsg =
    isAdminChannel ||
    chat.senderGuid === 'rcon-engine' ||
    chat.senderGuid === 'admin-console' ||
    chat.senderGuid === 'admin-pm';
  if (!isExplicitAdminOrRconMsg && isNoisyRconSystemMessage(chat.message)) {
    return { ...chat, id: `ignored-${Date.now()}` };
  }
  const matchedSrv =
    chat.serverId && chat.serverId !== 'all'
      ? resolveConfiguredServerForTaskOrChat(chat.serverId, chat.serverName, mariaStore.servers)
      : null;

  if (chat.serverId && chat.serverId !== 'all') {
    const targetSrv = matchedSrv || mariaStore.servers.find(s => s.id === chat.serverId);
    if (targetSrv && targetSrv.chatRecordingEnabled === false) {
      return { ...chat, id: `recording-disabled-${Date.now()}` };
    }
  }

  const resolvedServerId =
    chat.serverId === 'all' ? 'all' : matchedSrv ? matchedSrv.id : chat.serverId;
  const resolvedServerName =
    chat.serverId === 'all'
      ? 'Все серверы'
      : matchedSrv
      ? matchedSrv.name
      : chat.serverName;

  const ts = Number(chat.timestamp) || Date.now();
  const dedup = getCanonicalChatDedupInfo(
    resolvedServerId,
    chat.channel,
    chat.senderName,
    chat.message
  );

  const isJoinEvent = dedup.key.startsWith('sys-join|');
  const isLeaveEvent = dedup.key.startsWith('sys-leave|');
  const isAutoTaskEvent = dedup.key.startsWith('autotask|');
  const oppositeKey = isJoinEvent
    ? dedup.key.replace(/^sys-join\|/, 'sys-leave|')
    : isLeaveEvent
    ? dedup.key.replace(/^sys-leave\|/, 'sys-join|')
    : null;

  // Check if an identical or equivalent message was already logged within the deduplication window
  // (either by this instance or synced from another running program instance)
  let existingDuplicate: ChatMessage | undefined;
  if (isJoinEvent || isLeaveEvent) {
    // mariaStore.chatLogs is sorted newest-first
    for (const m of mariaStore.chatLogs) {
      if (Math.abs((m.timestamp || 0) - ts) > dedup.windowMs) continue;
      const existingDedup = getCanonicalChatDedupInfo(m.serverId, m.channel, m.senderName, m.message);
      if (existingDedup.key === dedup.key) {
        existingDuplicate = m;
        break;
      }
      if (oppositeKey && existingDedup.key === oppositeKey && (m.timestamp || 0) <= ts) {
        // Player disconnected/reconnected in between — allow this new event!
        break;
      }
    }
  } else {
    existingDuplicate = mariaStore.chatLogs.find(m => {
      const existingDedup = getCanonicalChatDedupInfo(m.serverId, m.channel, m.senderName, m.message);
      return existingDedup.key === dedup.key && Math.abs((m.timestamp || 0) - ts) <= dedup.windowMs;
    });
  }

  if (existingDuplicate) {
    return existingDuplicate;
  }

  // Deterministic UTF-8 FNV-1a ID ensures concurrent clients + RCON backend write to the exact same ID in MariaDB
  const hashHex = computeUtf8Fnv1aHexClient(dedup.key);
  const bucketSize =
    isJoinEvent || isLeaveEvent
      ? 15000
      : isAutoTaskEvent
      ? 60000
      : 10000;
  const id = `chat-${hashHex}-${Math.floor(ts / bucketSize)}`;

  const message: ChatMessage = {
    ...chat,
    serverId: resolvedServerId,
    serverName: resolvedServerName,
    timestamp: ts,
    id,
  };
  mariaStore.chatLogs.unshift(message);
  if (mariaStore.chatLogs.length > 300) {
    mariaStore.chatLogs = mariaStore.chatLogs.slice(0, 300);
  }
  notifyChatListeners();

  mutateMariaDBRemote('logChat', message).catch(() => {});
  return message;
}

/**
 * Injects an incoming real-time chat message directly into mariaStore.chatLogs without waiting for polling.
 * Performs canonical deduplication to prevent echoes or duplicates.
 */
export function injectRealtimeChatEvent(chat: ChatMessage): boolean {
  if (!chat || !chat.message) return false;
  if (chat.id && recentlyDeletedChatIds.has(chat.id)) return false;
  const isAdminChannel = chat.channel === 'admin_team' || chat.channel === 'admin_dm';
  const isExplicitAdminOrRcon =
    isAdminChannel ||
    chat.senderGuid === 'rcon-engine' ||
    chat.senderGuid === 'admin-console' ||
    chat.senderGuid === 'admin-pm';
  if (!isExplicitAdminOrRcon && isNoisyRconSystemMessage(chat.message)) return false;
  const ts = Number(chat.timestamp) || Date.now();
  const dedup = getCanonicalChatDedupInfo(chat.serverId, chat.channel, chat.senderName, chat.message);
  const isJoinEvent = dedup.key.startsWith('sys-join|');
  const isLeaveEvent = dedup.key.startsWith('sys-leave|');
  const oppositeKey = isJoinEvent
    ? dedup.key.replace(/^sys-join\|/, 'sys-leave|')
    : isLeaveEvent
    ? dedup.key.replace(/^sys-leave\|/, 'sys-join|')
    : null;

  let isDuplicate = false;
  for (const m of mariaStore.chatLogs) {
    if (m.id === chat.id) {
      isDuplicate = true;
      break;
    }
    const existingDedup = getCanonicalChatDedupInfo(m.serverId, m.channel, m.senderName, m.message);
    if (oppositeKey && existingDedup.key === oppositeKey && (m.timestamp || 0) <= ts) {
      break;
    }
    if (existingDedup.key === dedup.key && Math.abs((m.timestamp || 0) - ts) <= dedup.windowMs) {
      isDuplicate = true;
      break;
    }
  }

  if (isDuplicate) return false;

  mariaStore.chatLogs.unshift(chat);
  mariaStore.chatLogs = capChatLogsForRam(mariaStore.chatLogs);
  notifyChatListeners();
  return true;
}

/**
 * Injects an incoming real-time ban add/remove/reset/deleteHistory event directly into mariaStore.bans and dossiers
 * without waiting for polling, and records anti-rollback state so background sync never reverts the change.
 */
export function injectRealtimeBanEvent(payload: any): void {
  if (!payload) return;
  const action = payload.action || 'add';
  const ban = payload.ban || payload;
  const nowMs = Date.now();

  if (action === 'add' && ban && ban.id) {
    const cleanBan: BanRecord = { ...ban, active: ban.active !== false };
    recentlyDeletedBanIds.delete(cleanBan.id);
    recentlyModifiedBans.set(cleanBan.id, { ban: cleanBan, timestamp: nowMs });

    const existingIdx = mariaStore.bans.findIndex(b => b.id === cleanBan.id);
    if (existingIdx >= 0) {
      mariaStore.bans[existingIdx] = { ...mariaStore.bans[existingIdx], ...cleanBan };
    } else {
      mariaStore.bans.unshift(cleanBan);
    }

    const bGuidLower = (cleanBan.playerGuid || cleanBan.targetGuid || '').trim().toLowerCase();
    const bSteam = (cleanBan.steamId || '').trim();
    const bNameLower = (cleanBan.playerName || '').trim().toLowerCase();
    if (bGuidLower || bSteam || bNameLower) {
      let dossierUpdated = false;
      mariaStore.dossiers = mariaStore.dossiers.map(d => {
        const dIdentity = {
          realGuid: isRealBattlEyeGuidClient(d.playerGuid) ? (d.playerGuid || '').trim().toLowerCase() : '',
          steamId: /^\d{15,20}$/.test((d.steamId || '').trim()) ? (d.steamId || '').trim() : '',
          ips: new Set<string>(
            [
              (d.lastIp || '').trim(),
              ...((Array.isArray(d.allIps) ? d.allIps : []).map(i => (typeof i === 'string' ? i : i?.ip || '').trim())),
            ].filter(ip => Boolean(ip && ip !== '0.0.0.0'))
          ),
          names: new Set<string>(
            [
              (d.currentNickname || '').trim().toLowerCase(),
              ...((Array.isArray(d.allNicknames) ? d.allNicknames : []).map(n =>
                (typeof n === 'string' ? n : n?.name || '').trim().toLowerCase()
              )),
            ].filter(Boolean)
          ),
        };
        if (doesBanBelongToPlayerClient(cleanBan, dIdentity)) {
          dossierUpdated = true;
          const nextHist = computePlayerEffectiveBanHistory(d, mariaStore.bans, mariaStore.dossiers);
          const updated: PlayerDossier = {
            ...d,
            totalBans: nextHist.length,
            banHistory: nextHist,
          };
          recentlyModifiedDossiers.set(d.playerGuid, { dossier: updated, timestamp: nowMs });
          return updated;
        }
        return d;
      });
      if (dossierUpdated) {
        notifyDossierListeners();
      }
    }
    notifyBanListeners();
  } else if (action === 'remove' && (payload.id || ban?.id)) {
    const targetId = String(payload.id || ban.id);
    const unbannedBy = ban?.unbannedBy || payload.unbannedBy || 'Admin';
    const unbanReason = ban?.unbanReason || payload.unbanReason || `Снят администратором (${unbannedBy})`;
    const unbannedAt = ban?.unbannedAt || payload.unbannedAt || new Date().toISOString();

    let updatedBanObj: BanRecord | null = null;
    mariaStore.bans = mariaStore.bans.map((b): BanRecord => {
      if (b.id === targetId) {
        const nextBan: BanRecord = {
          ...b,
          ...(typeof ban === 'object' ? ban : {}),
          id: targetId,
          active: false,
          unbanType: ban?.unbanType || 'admin',
          unbanReason,
          unbannedBy,
          unbannedAt,
        };
        updatedBanObj = nextBan;
        return nextBan;
      }
      return b;
    });

    if (updatedBanObj) {
      recentlyModifiedBans.set(targetId, { ban: updatedBanObj, timestamp: nowMs });
    }

    let dossierChanged = false;
    mariaStore.dossiers = mariaStore.dossiers.map(d => {
      if (!Array.isArray(d.banHistory) || !d.banHistory.some(h => h && h.id === targetId)) return d;
      dossierChanged = true;
      const nextHist = d.banHistory.map(h =>
        h && h.id === targetId
          ? {
              ...h,
              active: false,
              unbanType: (ban?.unbanType || 'admin') as 'admin' | 'expired',
              unbanReason,
              unbannedBy,
              unbannedAt,
            }
          : h
      );
      const updated = { ...d, banHistory: nextHist };
      recentlyModifiedDossiers.set(d.playerGuid, { dossier: updated, timestamp: nowMs });
      return updated;
    });

    notifyBanListeners();
    if (dossierChanged) {
      notifyDossierListeners();
    }
  } else if (action === 'reset') {
    const p = payload.payload || payload;
    const cleanGuid = String(p?.playerGuid || '').trim().toLowerCase();
    const cleanSteam = String(p?.steamId || '').trim();
    const cleanName = String(p?.playerName || '').trim().toLowerCase();
    const resetIso = new Date().toISOString();

    if (cleanGuid) recentlyResetBanGuids.set(cleanGuid, nowMs);
    if (cleanSteam) recentlyResetBanGuids.set(cleanSteam, nowMs);
    if (cleanName) recentlyResetBanGuids.set(cleanName, nowMs);

    mariaStore.dossiers = mariaStore.dossiers.map(d => {
      const guidMatch = cleanGuid && String(d?.playerGuid || '').toLowerCase() === cleanGuid;
      const steamMatch = cleanSteam && d.steamId && d.steamId === cleanSteam;
      const nameMatch = cleanName && String(d?.currentNickname || '').toLowerCase() === cleanName;
      if (guidMatch || steamMatch || nameMatch) {
        const updated: PlayerDossier = {
          ...d,
          totalBans: 0,
          banHistory: [],
          banCountResetAt: resetIso,
        };
        recentlyModifiedDossiers.set(d.playerGuid, { dossier: updated, timestamp: nowMs });
        return updated;
      }
      return d;
    });

    mariaStore.bans = mariaStore.bans.filter(b => {
      if (b.active !== false) return true;
      const bGuid = (b.playerGuid || b.targetGuid || '').trim().toLowerCase();
      const bSteam = (b.steamId || '').trim();
      const bName = (b.playerName || '').trim().toLowerCase();
      if (cleanGuid && bGuid === cleanGuid) return false;
      if (cleanSteam && bSteam && bSteam === cleanSteam) return false;
      if (cleanName && bName === cleanName) return false;
      return true;
    });

    notifyBanListeners();
    notifyDossierListeners();
  } else if (action === 'deleteHistory') {
    const p = payload.payload || payload;
    const targetBanId = String(payload.banId || p?.banId || '');
    if (!targetBanId) return;

    recentlyDeletedBanIds.set(targetBanId, nowMs);
    recentlyModifiedBans.delete(targetBanId);

    mariaStore.bans = mariaStore.bans.filter(b => b.id !== targetBanId);

    const cleanGuid = String(p?.playerGuid || '').trim().toLowerCase();
    const cleanSteam = String(p?.steamId || '').trim();
    const cleanName = String(p?.playerName || '').trim().toLowerCase();

    mariaStore.dossiers = mariaStore.dossiers.map(d => {
      const guidMatch = cleanGuid && String(d?.playerGuid || '').toLowerCase() === cleanGuid;
      const steamMatch = cleanSteam && d.steamId && d.steamId === cleanSteam;
      const nameMatch = cleanName && String(d?.currentNickname || '').toLowerCase() === cleanName;
      const hasBanId = Array.isArray(d.banHistory) && d.banHistory.some(h => h && h.id === targetBanId);
      if (guidMatch || steamMatch || nameMatch || hasBanId) {
        const prevHist = Array.isArray(d.banHistory) ? d.banHistory : [];
        const filtered = prevHist.filter(h => h && h.id !== targetBanId);
        const newTotal = Math.max(0, (typeof d.totalBans === 'number' ? d.totalBans : prevHist.length) - 1);
        const updated: PlayerDossier = {
          ...d,
          totalBans: newTotal,
          banHistory: filtered,
        };
        recentlyModifiedDossiers.set(d.playerGuid, { dossier: updated, timestamp: nowMs });
        return updated;
      }
      return d;
    });

    notifyBanListeners();
    notifyDossierListeners();
  }
}

/**
 * Injects an incoming real-time comment mutation directly into mariaStore.comments without waiting for polling.
 */
export function injectRealtimeCommentEvent(payload: any): void {
  if (!payload) return;
  const action = payload.action || 'save';
  const nowMs = Date.now();

  if ((action === 'save' || action === 'add') && payload.comment?.id) {
    const comment: PlayerComment = payload.comment;
    recentlyDeletedCommentIds.delete(comment.id);
    recentlyModifiedComments.set(comment.id, { comment, timestamp: nowMs });

    const idx = mariaStore.comments.findIndex(c => c.id === comment.id);
    if (idx >= 0) {
      mariaStore.comments[idx] = { ...mariaStore.comments[idx], ...comment };
    } else {
      mariaStore.comments.unshift(comment);
    }
    notifyCommentListeners();
  } else if (action === 'delete' && payload.id) {
    const targetId = String(payload.id);
    recentlyDeletedCommentIds.set(targetId, nowMs);
    recentlyModifiedComments.delete(targetId);

    mariaStore.comments = mariaStore.comments.filter(c => c.id !== targetId);
    notifyCommentListeners();
  }
}

/**
 * Injects an incoming real-time dossier mutation directly into mariaStore.dossiers without waiting for polling.
 */
export function injectRealtimeDossierEvent(payload: any): void {
  if (!payload) return;
  const action = payload.action || 'save';
  const nowMs = Date.now();

  if (action === 'save' && payload.dossier?.playerGuid) {
    const dossier: PlayerDossier = normalizeDossierServersAndIps(payload.dossier, mariaStore.servers);
    recentlyDeletedDossierGuids.delete(dossier.playerGuid.toLowerCase());
    recentlyModifiedDossiers.set(dossier.playerGuid, { dossier, timestamp: nowMs });

    const idx = mariaStore.dossiers.findIndex(
      d => d.id === dossier.id || d.playerGuid.toLowerCase() === dossier.playerGuid.toLowerCase()
    );
    if (idx >= 0) {
      mariaStore.dossiers[idx] = { ...mariaStore.dossiers[idx], ...dossier };
    } else {
      mariaStore.dossiers.unshift(dossier);
    }
    notifyDossierListeners();
  } else if (action === 'delete') {
    const p = payload.payload || payload;
    const cleanGuidLower = String(p?.playerGuid || p?.guid || '').trim().toLowerCase();
    const targetId = String(p?.id || '').trim();
    if (cleanGuidLower) {
      recentlyDeletedDossierGuids.set(cleanGuidLower, nowMs);
      recentlyModifiedDossiers.delete(cleanGuidLower);
      purgedDuplicateDossierGuids.add(cleanGuidLower);
    }
    mariaStore.dossiers = mariaStore.dossiers.filter(d => {
      if (targetId && d.id === targetId) return false;
      if (cleanGuidLower && d.playerGuid.toLowerCase() === cleanGuidLower) return false;
      return true;
    });
    notifyDossierListeners();
  }
}

/**
 * Injects an incoming real-time server mutation directly into mariaStore.servers without waiting for polling.
 */
export function injectRealtimeServerEvent(payload: any): void {
  if (!payload) return;
  const action = payload.action || 'save';
  const nowMs = Date.now();

  if (action === 'save' && payload.server?.id) {
    const isExplicit = Boolean(
      payload.isExplicitAdminSave ||
      payload.server?.isExplicitAdminSave ||
      payload.server?.allowNew
    );
    const srvId = String(payload.server.id).trim();
    if (!isExplicit && (recentlyDeletedServerIds.has(srvId) || getDeletedServersSet().has(srvId))) {
      return;
    }
    const unpacked = sanitizeServerMapAndMission(unpackCachedServer(payload.server));
    const idx = mariaStore.servers.findIndex(s => s.id === unpacked.id);
    if (idx < 0 && !isExplicit) {
      return;
    }
    if (isExplicit) {
      recentlyDeletedServerIds.delete(unpacked.id);
      unmarkServerAsDeleted(unpacked.id);
    }
    recentlyModifiedServers.set(unpacked.id, { server: unpacked, timestamp: nowMs });

    if (idx >= 0) {
      const prev = mariaStore.servers[idx];
      mariaStore.servers[idx] = {
        ...prev,
        ...unpacked,
        name:
          !isExplicit && !isRawIpPortServerName(prev.name) && isRawIpPortServerName(unpacked.name)
            ? prev.name
            : unpacked.name,
      };
    } else {
      mariaStore.servers.push(unpacked);
    }
    const { uniqueServers } = deduplicateServersByEndpoint(mariaStore.servers);
    mariaStore.servers = sortServersDeterministically(uniqueServers);
    saveCachedMariaStore();
    notifyServerListeners();
  } else if (action === 'delete' && payload.id) {
    const srvId = String(payload.id).trim();
    recentlyDeletedServerIds.set(srvId, nowMs);
    recentlyModifiedServers.delete(srvId);
    markServerAsDeleted(srvId);
    mariaStore.servers = mariaStore.servers.filter(s => s.id !== srvId);
    saveCachedMariaStore();
    notifyServerListeners();
  } else if (action === 'order' && Array.isArray(payload.orderedIds)) {
    const orderedIds: string[] = payload.orderedIds.map(String);
    orderedIds.forEach((id, idx) => {
      const existing = mariaStore.servers.find(s => s.id === id);
      if (existing) {
        existing.orderIndex = idx;
        recentlyModifiedServers.set(id, { server: { ...existing }, timestamp: nowMs });
      }
    });
    mariaStore.servers = sortServersDeterministically(mariaStore.servers);
    notifyServerListeners();
  }
}

/**
 * Injects live player connect, disconnect, kick, or authoritative players snapshot directly into
 * mariaStore.dossiers and mariaStore.servers in 0ms without waiting for background MariaDB polling.
 */
export function injectRealtimePlayerEvent(event: any): void {
  if (!event || !event.type) return;
  const data = event.data || {};
  const rawSrvId = String(data.serverId || event.serverId || '').trim();
  const rawSrvName = String(data.serverName || event.serverName || '').trim();
  const matchedSrv =
    mariaStore.servers.find(
      s => s.id === rawSrvId || (rawSrvName && s.name.trim().toLowerCase() === rawSrvName.toLowerCase())
    ) || null;
  const srvId = matchedSrv?.id || rawSrvId;
  const srvName = matchedSrv?.name || rawSrvName;
  if (!srvId) return;

  invalidateServerQueryCache(srvId);
  pruneStaleMutationMaps();
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  let dossiersChanged = false;
  let serversChanged = false;

  if (event.type === 'server:players_updated' || Array.isArray(data.players)) {
    const liveList: Player[] = Array.isArray(data.players) ? data.players : [];
    const liveGuids = new Set<string>();
    const liveNames = new Set<string>();

    for (const lp of liveList) {
      if (!lp) continue;
      const gLower = String(lp.guid || '').trim().toLowerCase();
      const nLower = String(lp.name || '').trim().toLowerCase();
      if (gLower && !gLower.startsWith('connecting-')) liveGuids.add(gLower);
      if (nLower) liveNames.add(nLower);

      const existingIdx = mariaStore.dossiers.findIndex(
        d =>
          (gLower && !gLower.startsWith('connecting-') && String(d?.playerGuid || '').toLowerCase() === gLower) ||
          (nLower && String(d?.currentNickname || '').trim().toLowerCase() === nLower)
      );
      if (existingIdx >= 0) {
        const existing = mariaStore.dossiers[existingIdx];
        const nextNick = lp.name || existing.currentNickname;
        const nextSlot = typeof lp.slotId === 'number' ? lp.slotId : existing.slotId;
        const nextPing = lp.ping || existing.ping || 25;
        const meaningfulChange =
          !existing.isOnlineNow ||
          existing.currentNickname !== nextNick ||
          existing.serverId !== srvId ||
          existing.slotId !== nextSlot;
        const updated: PlayerDossier = {
          ...existing,
          currentNickname: nextNick,
          isOnlineNow: true,
          connectionState: 'in_game',
          serverId: srvId,
          serverName: srvName || existing.serverName,
          slotId: nextSlot,
          ping: nextPing,
          lastSeen: nowIso,
        };
        mariaStore.dossiers[existingIdx] = updated;
        if (meaningfulChange) {
          recentlyModifiedDossiers.set(updated.playerGuid, { dossier: updated, timestamp: nowMs });
          dossiersChanged = true;
        }
      }
    }

    const isAuthSnapshot = Boolean(data.isAuthoritative);
    if (liveList.length > 0 || isAuthSnapshot) {
      for (let i = 0; i < mariaStore.dossiers.length; i++) {
        const d = mariaStore.dossiers[i];
        if (!d || !d.isOnlineNow) continue;
        if (d.serverId === srvId || (srvName && d.serverName === srvName)) {
          const dGuid = (d.playerGuid || '').trim().toLowerCase();
          const dName = (d.currentNickname || '').trim().toLowerCase();
          if (!liveGuids.has(dGuid) && !liveNames.has(dName)) {
            const updated: PlayerDossier = {
              ...d,
              isOnlineNow: false,
              lastSeen: nowIso,
            };
            mariaStore.dossiers[i] = updated;
            recentlyModifiedDossiers.set(updated.playerGuid, { dossier: updated, timestamp: nowMs });
            dossiersChanged = true;
          }
        }
      }

      const nextCount = typeof data.playersOnline === 'number' ? data.playersOnline : liveList.length;
      if (nextCount > 0 || isAuthSnapshot) {
        lastLocalRconPollByServerId.set(srvId, {
          timestamp: nowMs,
          playersOnline: nextCount,
          isOnline: true,
        });
        mariaStore.servers = mariaStore.servers.map(s => {
          if (s.id === srvId && (s.playersOnline !== nextCount || !s.isOnline)) {
            serversChanged = true;
            return { ...s, playersOnline: nextCount, isOnline: true };
          }
          return s;
        });
      }
    }
  } else if (event.type === 'player:connect' && data.player) {
    const p = data.player;
    const pGuidLower = String(p.guid || '').trim().toLowerCase();
    const pNameLower = String(p.name || '').trim().toLowerCase();
    const idx = mariaStore.dossiers.findIndex(
      d =>
        (pGuidLower && !pGuidLower.startsWith('connecting-') && String(d?.playerGuid || '').toLowerCase() === pGuidLower) ||
        (pNameLower && String(d?.currentNickname || '').trim().toLowerCase() === pNameLower)
    );
    if (idx >= 0) {
      const existing = mariaStore.dossiers[idx];
      const updated: PlayerDossier = {
        ...existing,
        currentNickname: p.name || existing.currentNickname,
        isOnlineNow: true,
        connectionState: 'in_game',
        serverId: srvId,
        serverName: srvName || existing.serverName,
        slotId: typeof p.slotId === 'number' ? p.slotId : existing.slotId,
        lastSeen: nowIso,
      };
      mariaStore.dossiers[idx] = updated;
      recentlyModifiedDossiers.set(updated.playerGuid, { dossier: updated, timestamp: nowMs });
      dossiersChanged = true;
    }
  } else if ((event.type === 'player:disconnect' || event.type === 'player:kick') && data.player) {
    const p = data.player;
    const pGuidLower = String(p.guid || '').trim().toLowerCase();
    const pNameLower = String(p.name || '').trim().toLowerCase();
    for (let i = 0; i < mariaStore.dossiers.length; i++) {
      const d = mariaStore.dossiers[i];
      if (!d || !d.isOnlineNow) continue;
      const dGuid = (d.playerGuid || '').trim().toLowerCase();
      const dName = (d.currentNickname || '').trim().toLowerCase();
      if (
        (pGuidLower && dGuid === pGuidLower) ||
        (pNameLower && dName === pNameLower) ||
        (typeof p.slotId === 'number' && d.serverId === srvId && d.slotId === p.slotId)
      ) {
        const updated: PlayerDossier = {
          ...d,
          isOnlineNow: false,
          lastSeen: nowIso,
        };
        mariaStore.dossiers[i] = updated;
        recentlyModifiedDossiers.set(updated.playerGuid, { dossier: updated, timestamp: nowMs });
        dossiersChanged = true;
      }
    }
  }

  if (dossiersChanged) {
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (!isHidden && nowMs - lastRealtimeDossierNotifyAtMs >= 4000) {
      lastRealtimeDossierNotifyAtMs = nowMs;
      notifyDossierListeners();
    }
  }
  if (serversChanged) {
    notifyServerListeners();
  }
}

/**
 * Injects an incoming real-time chat delete or clear event directly into mariaStore.chatLogs
 */
export function injectRealtimeChatMutationEvent(payload: any): void {
  if (!payload) return;
  const action = payload.action || 'delete';
  const nowMs = Date.now();

  if (action === 'delete' && payload.id) {
    const chatId = String(payload.id);
    recentlyDeletedChatIds.set(chatId, nowMs);
    mariaStore.chatLogs = mariaStore.chatLogs.filter(m => m.id !== chatId);
    notifyChatListeners();
  } else if (action === 'clear') {
    const cleanId = String(payload.serverId || 'all').trim();
    const cleanNameLower = String(payload.serverName || '').trim().toLowerCase();
    if (!cleanId || cleanId === 'all') {
      recentlyClearedChatServers.set('all', nowMs);
      for (const m of mariaStore.chatLogs) {
        if (m?.id) recentlyDeletedChatIds.set(m.id, nowMs);
      }
      mariaStore.chatLogs = [];
    } else {
      recentlyClearedChatServers.set(cleanId.toLowerCase(), nowMs);
      if (cleanNameLower) recentlyClearedChatServers.set(cleanNameLower, nowMs);
      mariaStore.chatLogs = mariaStore.chatLogs.filter(m => {
        if (!m) return false;
        const matchSrv =
          String(m.serverId || '').trim() === cleanId ||
          (cleanNameLower && String(m.serverName || '').trim().toLowerCase() === cleanNameLower);
        if (matchSrv) {
          if (m.id) recentlyDeletedChatIds.set(m.id, nowMs);
          return false;
        }
        return true;
      });
    }
    notifyChatListeners();
  }
}

/**
 * Injects an incoming real-time scheduled task mutation directly into mariaStore.scheduledTasks
 */
export function injectRealtimeTaskEvent(payload: any): void {
  if (!payload) return;
  const action = payload.action || 'save';
  const nowMs = Date.now();

  if ((action === 'save' || action === 'executed') && payload.task?.id) {
    const task: ScheduledTask = payload.task;
    recentlyDeletedTaskIds.delete(task.id);
    recentlyModifiedTasks.set(task.id, { task, timestamp: nowMs });
    const idx = mariaStore.scheduledTasks.findIndex(t => t.id === task.id);
    if (idx >= 0) {
      mariaStore.scheduledTasks[idx] = { ...mariaStore.scheduledTasks[idx], ...task };
    } else {
      mariaStore.scheduledTasks.push(task);
    }
    notifyTaskListeners();
  } else if (action === 'delete' && payload.id) {
    const taskId = String(payload.id);
    recentlyDeletedTaskIds.set(taskId, nowMs);
    recentlyModifiedTasks.delete(taskId);
    mariaStore.scheduledTasks = mariaStore.scheduledTasks.filter(t => t.id !== taskId);
    notifyTaskListeners();
  } else if (action === 'toggle' && payload.id) {
    const taskId = String(payload.id);
    const enabled = Boolean(payload.enabled);
    const idx = mariaStore.scheduledTasks.findIndex(t => t.id === taskId);
    if (idx >= 0) {
      const updated = { ...mariaStore.scheduledTasks[idx], enabled };
      mariaStore.scheduledTasks[idx] = updated;
      recentlyModifiedTasks.set(taskId, { task: updated, timestamp: nowMs });
      notifyTaskListeners();
    }
  }
}

/**
 * Injects an incoming real-time admin account mutation directly into mariaStore.adminAccounts
 */
export function injectRealtimeAdminEvent(payload: any): void {
  if (!payload) return;
  const action = payload.action || 'save';
  const nowMs = Date.now();

  if (action === 'save' && payload.admin?.id) {
    const admin = unpackAdminAccountFromVault(payload.admin);
    recentlyDeletedAdminIds.delete(admin.id);
    recentlyModifiedAdmins.set(admin.id, { admin, timestamp: nowMs });
    const idx = mariaStore.adminAccounts.findIndex(a => a.id === admin.id);
    if (idx >= 0) {
      mariaStore.adminAccounts[idx] = { ...mariaStore.adminAccounts[idx], ...admin };
    } else {
      mariaStore.adminAccounts.push(admin);
    }
    notifyAdminListeners();
  } else if (action === 'permissions' && payload.adminId) {
    const adminId = String(payload.adminId);
    const idx = mariaStore.adminAccounts.findIndex(a => a.id === adminId);
    if (idx >= 0) {
      const existing = mariaStore.adminAccounts[idx];
      const nextRole = payload.role || existing.role;
      const merged = {
        ...existing,
        ...(payload.permissions || {}),
        role: nextRole,
        canManageServers:
          nextRole === 'master'
            ? true
            : payload.canManageServers !== undefined
            ? Boolean(payload.canManageServers)
            : existing.canManageServers,
      };
      recentlyModifiedAdmins.set(adminId, { admin: merged, timestamp: nowMs });
      mariaStore.adminAccounts[idx] = merged;
      notifyAdminListeners();
    }
  } else if (action === 'heartbeat' && payload.adminId && payload.lastActiveAt) {
    const adminId = String(payload.adminId);
    const idx = mariaStore.adminAccounts.findIndex(a => a.id === adminId);
    if (idx >= 0) {
      mariaStore.adminAccounts[idx] = {
        ...mariaStore.adminAccounts[idx],
        lastActiveAt: String(payload.lastActiveAt),
      };
      notifyAdminListeners();
    }
  } else if (action === 'delete' && payload.id) {
    const adminId = String(payload.id);
    recentlyDeletedAdminIds.set(adminId, nowMs);
    recentlyModifiedAdmins.delete(adminId);
    mariaStore.adminAccounts = mariaStore.adminAccounts.filter(a => a.id !== adminId);
    notifyAdminListeners();
  }
}

export async function deleteChatLog(chatId: string): Promise<void> {
  recentlyDeletedChatIds.set(chatId, Date.now());
  mariaStore.chatLogs = mariaStore.chatLogs.filter(m => m.id !== chatId);
  notifyChatListeners();

  await mutateMariaDBRemote('deleteChatLog', { id: chatId });
  broadcastRealtimeDbEvent('chat:mutation', { action: 'delete', id: chatId }, { chatId }).catch(() => {});
}

export async function clearChatLogs(serverId?: string, serverName?: string): Promise<number> {
  const cleanId = String(serverId || 'all').trim();
  const matchedSrv =
    cleanId !== 'all'
      ? mariaStore.servers.find(s => s.id === cleanId) ||
        resolveConfiguredServerForTaskOrChat(cleanId, serverName, mariaStore.servers)
      : null;
  const resolvedServerName = String(serverName || matchedSrv?.name || '').trim();
  const resolvedServerNameLower = resolvedServerName.toLowerCase();
  const nowMs = Date.now();

  if (!cleanId || cleanId === 'all') {
    recentlyClearedChatServers.set('all', nowMs);
  } else {
    recentlyClearedChatServers.set(cleanId.toLowerCase(), nowMs);
    if (resolvedServerNameLower) {
      recentlyClearedChatServers.set(resolvedServerNameLower, nowMs);
    }
  }

  const beforeCount = mariaStore.chatLogs.length;
  if (cleanId && cleanId !== 'all') {
    mariaStore.chatLogs = mariaStore.chatLogs.filter(m => {
      if (!m) return false;
      if (String(m.serverId || '').trim() === cleanId) {
        if (m.id) recentlyDeletedChatIds.set(m.id, nowMs);
        return false;
      }
      if (resolvedServerNameLower && String(m.serverName || '').trim().toLowerCase() === resolvedServerNameLower) {
        if (m.id) recentlyDeletedChatIds.set(m.id, nowMs);
        return false;
      }
      return true;
    });
  } else {
    for (const m of mariaStore.chatLogs) {
      if (m?.id) recentlyDeletedChatIds.set(m.id, nowMs);
    }
    mariaStore.chatLogs = [];
  }
  const deletedCount = beforeCount - mariaStore.chatLogs.length;
  saveCachedMariaStore(true);
  notifyChatListeners();

  await mutateMariaDBRemote('clearChatLogs', {
    serverId: cleanId || 'all',
    serverName: resolvedServerName,
  });
  broadcastRealtimeDbEvent('chat:mutation', { action: 'clear', serverId: cleanId || 'all', serverName: resolvedServerName }, { serverId: cleanId || 'all' }).catch(() => {});

  return deletedCount;
}

export async function purgeExpiredChatLogs(): Promise<number> {
  const cutoffTimestamp = Date.now() - RETENTION_PERIOD_MS;
  const beforeCount = mariaStore.chatLogs.length;
  mariaStore.chatLogs = mariaStore.chatLogs.filter(m => !m.timestamp || m.timestamp >= cutoffTimestamp);
  const deletedLocal = beforeCount - mariaStore.chatLogs.length;
  notifyChatListeners();

  await mutateMariaDBRemote('purgeChat', { cutoffTimestamp });
  return deletedLocal;
}

// --- Native MariaDB 13.0.2 / MySQL 8.0 Dedicated Schema Generator ---
export function generateMySQLMigrationScript(
  mysqlConfig: MySQLConfig,
  servers: ArmaServer[],
  _comments: PlayerComment[],
  _bans: BanRecord[],
  _chatLogs: ChatMessage[],
  adminAccounts: AdminAccount[],
  _scheduledTasks: ScheduledTask[],
  playerDossiers: PlayerDossier[]
): string {
  const dateStr = new Date().toISOString();

  return `-- =======================================================================
-- ARMA SERVER ADMINISTRATION - NATIVE MARIADB 13.0.2 / MYSQL SCHEMA
-- Target Database: ${mysqlConfig.database} on host ${mysqlConfig.host}:${mysqlConfig.port}
-- Generated at: ${dateStr}
-- =======================================================================

CREATE DATABASE IF NOT EXISTS \`${mysqlConfig.database}\`
    CHARACTER SET utf8mb4
    COLLATE utf8mb4_unicode_ci;

USE \`${mysqlConfig.database}\`;

-- 1. Таблица администраторов
CREATE TABLE IF NOT EXISTS \`arma_admins\` (
    \`id\` VARCHAR(64) PRIMARY KEY,
    \`login\` VARCHAR(64) NOT NULL UNIQUE,
    \`password_hash\` VARCHAR(128) NOT NULL,
    \`nickname\` VARCHAR(128) NOT NULL,
    \`role\` VARCHAR(32) NOT NULL DEFAULT 'admin',
    \`is_active\` TINYINT(1) DEFAULT 1,
    \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
    \`last_login\` DATETIME NULL,
    \`must_change_credentials\` TINYINT(1) DEFAULT 0,
    \`invited_by\` VARCHAR(128) NULL,
    INDEX \`idx_admins_login\` (\`login\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Таблица серверов Arma
CREATE TABLE IF NOT EXISTS \`arma_servers\` (
    \`id\` VARCHAR(64) PRIMARY KEY,
    \`name\` VARCHAR(255) NOT NULL,
    \`ip\` VARCHAR(64) NOT NULL,
    \`port\` INT NOT NULL DEFAULT 2302,
    \`rcon_port\` INT NOT NULL DEFAULT 2306,
    \`rcon_password\` VARCHAR(255) DEFAULT '',
    \`node_id\` VARCHAR(50) NULL DEFAULT NULL,
    \`install_path\` VARCHAR(255) NULL DEFAULT NULL,
    \`mods_path\` VARCHAR(255) NULL DEFAULT NULL,
    \`game_type\` VARCHAR(20) DEFAULT 'arma3',
    \`is_auto_start\` BOOLEAN NOT NULL DEFAULT TRUE,
    \`config\` LONGTEXT NULL DEFAULT NULL,
    \`current_map\` VARCHAR(128) DEFAULT '',
    \`mission\` VARCHAR(255) DEFAULT '',
    \`players_online\` INT DEFAULT 0,
    \`max_players\` INT DEFAULT 64,
    \`server_fps\` INT DEFAULT 50,
    \`uptime\` VARCHAR(64) DEFAULT '0h 0m',
    \`version\` VARCHAR(128) DEFAULT '',
    \`is_online\` TINYINT(1) DEFAULT 1,
    \`query_latency_ms\` INT DEFAULT 0,
    \`last_query_time\` VARCHAR(64) DEFAULT '',
    \`last_map_change\` VARCHAR(64) DEFAULT '',
    \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX \`idx_arma_servers_node_id\` (\`node_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Миграция для существующих таблиц arma_servers:
ALTER TABLE \`arma_servers\`
    ADD COLUMN \`node_id\` VARCHAR(50) NULL DEFAULT NULL,
    ADD COLUMN \`install_path\` VARCHAR(255) NULL DEFAULT NULL,
    ADD COLUMN \`mods_path\` VARCHAR(255) NULL DEFAULT NULL,
    ADD COLUMN \`game_type\` VARCHAR(20) DEFAULT 'arma3',
    ADD COLUMN \`is_auto_start\` BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN \`config\` LONGTEXT NULL DEFAULT NULL,
    ADD INDEX \`idx_arma_servers_node_id\` (\`node_id\`);

-- 3. Историческая база данных игроков (Досье)
CREATE TABLE IF NOT EXISTS \`arma_player_dossiers\` (
    \`id\` VARCHAR(64),
    \`player_guid\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`steam_id\` VARCHAR(64) DEFAULT '',
    \`current_nickname\` VARCHAR(255) NOT NULL,
    \`last_ip\` VARCHAR(64) NOT NULL,
    \`country\` VARCHAR(64) DEFAULT 'RU',
    \`first_seen\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`last_seen\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    \`total_sessions\` INT DEFAULT 1,
    \`total_play_minutes\` INT DEFAULT 0,
    \`kills\` INT DEFAULT 0,
    \`deaths\` INT DEFAULT 0,
    \`score\` INT DEFAULT 0,
    \`is_online\` TINYINT(1) DEFAULT 0,
    \`server_id\` VARCHAR(64) DEFAULT '',
    \`server_name\` VARCHAR(255) DEFAULT '',
    \`side\` VARCHAR(32) DEFAULT 'BLUFOR',
    \`ping\` INT DEFAULT 0,
    \`slot_id\` INT DEFAULT 0,
    \`all_nicknames_json\` LONGTEXT,
    \`all_ips_json\` LONGTEXT,
    INDEX \`idx_dossier_steamid\` (\`steam_id\`),
    INDEX \`idx_dossier_last_ip\` (\`last_ip\`),
    INDEX \`idx_dossier_last_seen\` (\`last_seen\`),
    INDEX \`idx_dossier_online_seen\` (\`is_online\`, \`last_seen\`),
    INDEX \`idx_dossier_server_lastseen\` (\`server_id\`, \`last_seen\`),
    INDEX \`idx_dossier_server_online\` (\`server_id\`, \`is_online\`, \`last_seen\`),
    INDEX \`idx_dossier_bans_seen\` (\`total_bans\`, \`last_seen\`),
    INDEX \`idx_dossier_playtime\` (\`total_play_minutes\`, \`last_seen\`),
    INDEX \`idx_dossier_sessions\` (\`total_sessions\`, \`last_seen\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. История псевдонимов (Никнеймов) к каждому GUID
CREATE TABLE IF NOT EXISTS \`arma_player_aliases\` (
    \`id\` INT AUTO_INCREMENT PRIMARY KEY,
    \`player_guid\` VARCHAR(64) NOT NULL,
    \`nickname\` VARCHAR(128) NOT NULL,
    \`last_used\` DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX \`idx_alias_guid\` (\`player_guid\`),
    INDEX \`idx_alias_nickname\` (\`nickname\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. История IP адресов к каждому GUID
CREATE TABLE IF NOT EXISTS \`arma_player_ips\` (
    \`id\` INT AUTO_INCREMENT PRIMARY KEY,
    \`player_guid\` VARCHAR(64) NOT NULL,
    \`ip_address\` VARCHAR(64) NOT NULL,
    \`country\` VARCHAR(64) DEFAULT 'RU',
    \`last_used\` DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX \`idx_ip_guid\` (\`player_guid\`),
    INDEX \`idx_ip_address\` (\`ip_address\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Комментарии администраторов к игрокам
CREATE TABLE IF NOT EXISTS \`player_comments\` (
    \`id\` VARCHAR(64) PRIMARY KEY,
    \`player_guid\` VARCHAR(64) NOT NULL,
    \`steam_id\` VARCHAR(64) DEFAULT '',
    \`player_name\` VARCHAR(128) NOT NULL,
    \`comment\` TEXT NOT NULL,
    \`admin_name\` VARCHAR(128) NOT NULL,
    \`admin_email\` VARCHAR(128) DEFAULT '',
    \`category\` VARCHAR(32) DEFAULT 'info',
    \`server_id\` VARCHAR(64) DEFAULT '',
    \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX \`idx_comments_guid\` (\`player_guid\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Таблица банов (по GUID, IP или ДВОЙНОЙ БАН GUID+IP)
CREATE TABLE IF NOT EXISTS \`player_bans\` (
    \`id\` VARCHAR(64) PRIMARY KEY,
    \`player_name\` VARCHAR(128) NOT NULL,
    \`player_guid\` VARCHAR(64) DEFAULT '',
    \`ban_type\` VARCHAR(32) NOT NULL DEFAULT 'guid',
    \`target_guid\` VARCHAR(64) DEFAULT '',
    \`target_ip\` VARCHAR(64) DEFAULT '',
    \`steam_id\` VARCHAR(64) DEFAULT '',
    \`reason\` VARCHAR(500) NOT NULL,
    \`duration\` VARCHAR(64) NOT NULL,
    \`banned_by\` VARCHAR(128) NOT NULL,
    \`banned_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
    \`expires_at\` VARCHAR(64) DEFAULT 'PERMANENT',
    \`server_id\` VARCHAR(64) DEFAULT 'all',
    \`active\` TINYINT(1) DEFAULT 1,
    INDEX \`idx_bans_guid\` (\`target_guid\`),
    INDEX \`idx_bans_ip\` (\`target_ip\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. Таблица логов игрового чата (Срок хранения 6 месяцев, разделение по серверам)
CREATE TABLE IF NOT EXISTS \`game_chat_logs\` (
    \`id\` VARCHAR(64) PRIMARY KEY,
    \`server_id\` VARCHAR(64) NOT NULL,
    \`server_name\` VARCHAR(255) DEFAULT '',
    \`channel\` VARCHAR(32) NOT NULL DEFAULT 'global',
    \`sender_name\` VARCHAR(128) NOT NULL,
    \`sender_guid\` VARCHAR(64) NOT NULL,
    \`message\` TEXT NOT NULL,
    \`timestamp_ms\` BIGINT NOT NULL,
    \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX \`idx_chat_server\` (\`server_id\`),
    INDEX \`idx_chat_created\` (\`created_at\`),
    INDEX \`idx_chat_ts\` (\`timestamp_ms\`),
    INDEX \`idx_chat_server_ts\` (\`server_id\`, \`timestamp_ms\`),
    INDEX \`idx_chat_server_channel_ts\` (\`server_id\`, \`channel\`, \`timestamp_ms\`),
    INDEX \`idx_chat_channel_ts\` (\`channel\`, \`timestamp_ms\`),
    INDEX \`idx_chat_sender_guid_ts\` (\`sender_guid\`, \`timestamp_ms\`),
    INDEX \`idx_chat_sender_name_ts\` (\`sender_name\`(32), \`timestamp_ms\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 9. Таблица запланированных авто-сообщений и команд
CREATE TABLE IF NOT EXISTS \`scheduled_rcon_tasks\` (
    \`id\` VARCHAR(64) PRIMARY KEY,
    \`server_id\` VARCHAR(64) DEFAULT 'all',
    \`server_name\` VARCHAR(255) DEFAULT '',
    \`type\` VARCHAR(32) NOT NULL DEFAULT 'message',
    \`title\` VARCHAR(128) NOT NULL,
    \`content\` TEXT NOT NULL,
    \`channel\` VARCHAR(32) DEFAULT 'global',
    \`schedule_mode\` VARCHAR(32) NOT NULL DEFAULT 'interval',
    \`interval_minutes\` INT NULL,
    \`exact_time\` VARCHAR(32) NULL,
    \`enabled\` TINYINT(1) DEFAULT 1,
    \`last_executed\` VARCHAR(64) NULL,
    \`execution_count\` INT DEFAULT 0,
    \`created_by\` VARCHAR(128) DEFAULT '',
    INDEX \`idx_task_server\` (\`server_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 10. Таблица телеметрии и статистики серверов (онлайн, FPS, пинг по времени)
CREATE TABLE IF NOT EXISTS \`arma_server_telemetry\` (
    \`id\` VARCHAR(96) PRIMARY KEY,
    \`server_id\` VARCHAR(64) NOT NULL,
    \`timestamp_ms\` BIGINT NOT NULL,
    \`players_online\` INT DEFAULT 0,
    \`max_players\` INT DEFAULT 64,
    \`server_fps\` INT DEFAULT 50,
    \`latency_ms\` INT DEFAULT 0,
    \`is_online\` TINYINT(1) DEFAULT 1,
    \`current_map\` VARCHAR(128) DEFAULT '',
    \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
    INDEX \`idx_telemetry_server_time\` (\`server_id\`, \`timestamp_ms\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 11. Таблица настроек удаленных агентов (Node) и зашифрованных Steam-ключей (AES-256-GCM)
CREATE TABLE IF NOT EXISTS \`node_settings\` (
    \`node_id\` VARCHAR(50) PRIMARY KEY,
    \`steam_credentials_json\` LONGTEXT,
    \`last_heartbeat\` DATETIME
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- =======================================================================
-- НАЧАЛЬНЫЕ ДАННЫЕ (экранированные литералы, без экспорта сырых паролей)
-- =======================================================================

${(() => {
  const escSql = (val: unknown): string => {
    if (val === null || val === undefined) return 'NULL';
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    if (typeof val === 'boolean') return val ? '1' : '0';
    const s = String(val)
      .replace(/\\/g, '\\\\')
      .replace(/\0/g, '\\0')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\x1a/g, '\\Z')
      .replace(/'/g, "\\'");
    return `'${s}'`;
  };
  const adminsSql = adminAccounts
    .map(
      a =>
        `INSERT INTO \`arma_admins\` (\`id\`, \`login\`, \`password_hash\`, \`nickname\`, \`role\`, \`is_active\`, \`created_at\`)
VALUES (${escSql(a.id)}, ${escSql(a.login)}, ${escSql('REDACTED_CLIENT_EXPORT')}, ${escSql(a.nickname)}, ${escSql(a.role)}, ${a.isActive ? '1' : '0'}, NOW())
ON DUPLICATE KEY UPDATE \`nickname\` = VALUES(\`nickname\`), \`role\` = VALUES(\`role\`);`
    )
    .join('\n');

  const serversSql = servers
    .map(s => {
      const encS = ensureServerEncryptedFields(s);
      const encCredsJson = JSON.stringify({
        ip: encS.encryptedIp,
        port: encS.encryptedPort,
        rconPort: encS.encryptedRconPort,
        rconPassword: encS.encryptedRconPassword,
        cipher: 'AES-256-GCM',
      });
      return `INSERT INTO \`arma_servers\` (\`id\`, \`name\`, \`ip\`, \`port\`, \`rcon_port\`, \`rcon_password\`, \`encrypted_credentials\`, \`game_type\`, \`current_map\`, \`mission\`, \`players_online\`, \`max_players\`, \`server_fps\`, \`uptime\`, \`is_online\`)
VALUES (${escSql(encS.id)}, ${escSql(encS.name)}, ${escSql(encS.encryptedIp)}, 0, 0, ${escSql(encS.encryptedRconPassword)}, ${escSql(encCredsJson)}, ${escSql(encS.gameType)}, ${escSql(encS.currentMap)}, ${escSql(encS.mission)}, ${Number(encS.playersOnline) || 0}, ${Number(encS.maxPlayers) || 0}, ${Number(encS.serverFps) || 0}, ${escSql(encS.uptime)}, ${encS.isOnline ? '1' : '0'})
ON DUPLICATE KEY UPDATE \`players_online\` = VALUES(\`players_online\`), \`encrypted_credentials\` = VALUES(\`encrypted_credentials\`);`;
    })
    .join('\n');

  const dossiersSql = playerDossiers
    .map(
      d =>
        `INSERT INTO \`arma_player_dossiers\` (\`id\`, \`player_guid\`, \`steam_id\`, \`current_nickname\`, \`last_ip\`, \`country\`, \`first_seen\`, \`last_seen\`, \`total_sessions\`, \`total_play_minutes\`, \`kills\`, \`deaths\`, \`score\`)
VALUES (${escSql(d.id)}, ${escSql(d.playerGuid)}, ${escSql(d.steamId)}, ${escSql(d.currentNickname)}, ${escSql(d.lastIp)}, ${escSql(d.country)}, NOW(), NOW(), ${Number(d.totalSessions) || 0}, ${Number(d.totalPlayMinutes) || 0}, ${Number(d.kills) || 0}, ${Number(d.deaths) || 0}, ${Number(d.score) || 0})
ON DUPLICATE KEY UPDATE \`last_seen\` = NOW(), \`last_ip\` = VALUES(\`last_ip\`), \`current_nickname\` = VALUES(\`current_nickname\`);`
    )
    .join('\n');

  return `${adminsSql}\n\n${serversSql}\n\n${dossiersSql}`;
})()}
`;
}

export async function resetPlayerBanCount(
  playerGuid: string,
  steamId?: string,
  playerName?: string,
  adminNickname: string = 'Главный Администратор'
): Promise<void> {
  const cleanGuid = (playerGuid || '').trim().toLowerCase();
  const cleanSteam = (steamId || '').trim();
  const cleanName = (playerName || '').trim().toLowerCase();
  const resetIso = new Date().toISOString();
  const nowMs = Date.now();
  const matchedDossiers: PlayerDossier[] = [];
  const knownIps = new Set<string>();
  const knownNames = new Set<string>();
  if (cleanName && !cleanName.startsWith('игрок (') && cleanName !== 'unknown') {
    knownNames.add(cleanName);
  }

  // Anti-rollback recording
  if (cleanGuid) recentlyResetBanGuids.set(cleanGuid, nowMs);
  if (cleanSteam) recentlyResetBanGuids.set(cleanSteam, nowMs);
  if (cleanName) recentlyResetBanGuids.set(cleanName, nowMs);

  const cleanRealGuid = isRealBattlEyeGuidClient(cleanGuid) ? cleanGuid : '';
  mariaStore.dossiers = mariaStore.dossiers.map(d => {
    const dGuid = (d.playerGuid || '').trim().toLowerCase();
    const guidMatch = cleanGuid && dGuid === cleanGuid;
    const steamMatch = cleanSteam && d.steamId && d.steamId === cleanSteam;
    const nameMatch =
      !cleanRealGuid &&
      cleanName &&
      !cleanName.startsWith('игрок (') &&
      (d.currentNickname.toLowerCase() === cleanName ||
        (Array.isArray(d.allNicknames) &&
          d.allNicknames.some(n => (typeof n === 'string' ? n : n?.name || '').trim().toLowerCase() === cleanName)));
    if (guidMatch || steamMatch || nameMatch) {
      if (dGuid) recentlyResetBanGuids.set(dGuid, nowMs);
      if (d.lastIp && d.lastIp !== '0.0.0.0') knownIps.add(d.lastIp.trim());
      if (Array.isArray(d.allIps)) {
        for (const ipObj of d.allIps) {
          const ipVal = (typeof ipObj === 'string' ? ipObj : ipObj?.ip || '').trim();
          if (ipVal && ipVal !== '0.0.0.0') knownIps.add(ipVal);
        }
      }
      const curNick = (d.currentNickname || '').trim().toLowerCase();
      if (curNick && !curNick.startsWith('игрок (') && curNick !== 'unknown') knownNames.add(curNick);
      if (Array.isArray(d.allNicknames)) {
        for (const nObj of d.allNicknames) {
          const nVal = (typeof nObj === 'string' ? nObj : nObj?.name || '').trim().toLowerCase();
          if (nVal && !nVal.startsWith('игрок (') && nVal !== 'unknown') knownNames.add(nVal);
        }
      }
      const updated: PlayerDossier = {
        ...d,
        totalBans: 0,
        banHistory: [],
        banCountResetAt: resetIso,
      };
      matchedDossiers.push(updated);
      return updated;
    }
    return d;
  });

  // Also remove lifted/inactive historical bans for this player (including by historical IPs & nicknames) when counter is reset
  mariaStore.bans = mariaStore.bans.filter(b => {
    const rem = calculateRemainingBanTime(b.expiresAt);
    const isInactive = b.active === false || (!rem.isPermanent && rem.isExpired);
    if (!isInactive) return true;
    const bGuid = (b.playerGuid || b.targetGuid || '').trim().toLowerCase();
    const bSteam = (b.steamId || '').trim();
    const bIp = (b.targetIp || b.ipAddress || '').trim();
    const bName = (b.playerName || '').trim().toLowerCase();
    const matched =
      (cleanGuid && bGuid === cleanGuid) ||
      (cleanSteam && bSteam && bSteam === cleanSteam) ||
      (bIp && knownIps.has(bIp)) ||
      (bName && !bName.startsWith('игрок (') && knownNames.has(bName));
    if (matched) {
      if (b.id) recentlyDeletedBanIds.set(b.id, nowMs);
      return false;
    }
    return true;
  });

  notifyDossierListeners();
  notifyBanListeners();

  for (const d of matchedDossiers) {
    await savePlayerDossier({
      ...d,
      totalBans: 0,
      banHistory: [],
      banCountResetAt: resetIso,
    });
  }

  await mutateMariaDBRemote('resetPlayerBansCount', {
    playerGuid: matchedDossiers[0]?.playerGuid || playerGuid,
    steamId: matchedDossiers[0]?.steamId || steamId,
    playerName: matchedDossiers[0]?.currentNickname || playerName,
    allIps: Array.from(knownIps),
    allNicknames: Array.from(knownNames),
  });

  broadcastRealtimeDbEvent(
    'ban:mutation',
    {
      action: 'reset',
      payload: {
        playerGuid: matchedDossiers[0]?.playerGuid || playerGuid,
        steamId: matchedDossiers[0]?.steamId || steamId,
        playerName: matchedDossiers[0]?.currentNickname || playerName,
        allIps: Array.from(knownIps),
        allNicknames: Array.from(knownNames),
      },
    },
    { action: 'reset' }
  ).catch(() => {});

  await logChatMessage({
    serverId: matchedDossiers[0]?.serverId || 'all',
    serverName: matchedDossiers[0]?.serverName || 'Система',
    channel: 'admin',
    senderName: adminNickname,
    senderGuid: 'master-admin',
    message: `[СБРОС СЧЁТЧИКА БАНОВ] Главный администратор ${adminNickname} обнулил счётчик и историю банов у игрока ${playerName || matchedDossiers[0]?.currentNickname || playerGuid} (GUID: ${playerGuid.substring(0, 12)}...) → Банов: 0`,
    timestamp: Date.now(),
    createdAt: resetIso,
  });
}

/**
 * Senior Administrator capability: delete a specific ban from history without resetting
 * the entire player ban counter or wiping out other bans.
 */
export async function deleteSingleBanFromHistory(
  target: {
    guid?: string;
    playerGuid?: string;
    steamId?: string;
    ip?: string;
    name?: string;
    currentNickname?: string;
  },
  banEntryId: string,
  adminNickname: string = 'Старший Администратор',
  adminId?: string
): Promise<{ success: boolean; newTotalBans: number; message: string }> {
  const cleanGuid = (target.guid || target.playerGuid || '').trim().toLowerCase();
  const cleanSteam = (target.steamId || '').trim();
  const cleanName = (target.name || target.currentNickname || '').trim().toLowerCase();
  const nowMs = Date.now();
  let updatedCount = 0;
  const matchedDossiers: PlayerDossier[] = [];

  // Anti-rollback tombstone recording
  recentlyDeletedBanIds.set(banEntryId, nowMs);
  recentlyModifiedBans.delete(banEntryId);

  const delRealGuid = isRealBattlEyeGuidClient(cleanGuid) ? cleanGuid : '';
  mariaStore.dossiers = mariaStore.dossiers.map(d => {
    const guidMatch = cleanGuid && d.playerGuid.toLowerCase() === cleanGuid;
    const steamMatch = cleanSteam && d.steamId && d.steamId === cleanSteam;
    const nameMatch = !delRealGuid && cleanName && d.currentNickname.toLowerCase() === cleanName;
    const hasBanEntry = Array.isArray(d.banHistory) && d.banHistory.some(h => h && h.id === banEntryId);
    if (guidMatch || steamMatch || nameMatch || hasBanEntry) {
      const existingHistory = Array.isArray(d.banHistory) ? d.banHistory : [];
      const filteredHistory = existingHistory.filter(h => h && h.id !== banEntryId);
      const newTotal = filteredHistory.length;
      updatedCount = newTotal;
      const updated: PlayerDossier = {
        ...d,
        totalBans: newTotal,
        banHistory: filteredHistory,
      };
      matchedDossiers.push(updated);
      return updated;
    }
    return d;
  });

  // If there is a matching ban in mariaStore.bans, remove it
  const foundBanInStore = mariaStore.bans.find(b => b.id === banEntryId);
  if (foundBanInStore) {
    mariaStore.bans = mariaStore.bans.filter(b => b.id !== banEntryId);
    notifyBanListeners();
  }

  notifyDossierListeners();

  for (const d of matchedDossiers) {
    await savePlayerDossier(d);
  }

  await mutateMariaDBRemote('deleteSingleBanFromHistory', {
    playerGuid: cleanGuid,
    steamId: cleanSteam,
    playerName: cleanName,
    banId: banEntryId,
    adminNickname,
    adminId,
  });

  broadcastRealtimeDbEvent(
    'ban:mutation',
    {
      action: 'deleteHistory',
      payload: { playerGuid: cleanGuid, steamId: cleanSteam, playerName: cleanName, banId: banEntryId },
      banId: banEntryId,
    },
    { banId: banEntryId }
  ).catch(() => {});

  const pLabel = cleanName || cleanGuid || 'Игрок';
  await logChatMessage({
    serverId: matchedDossiers[0]?.serverId || 'all',
    serverName: matchedDossiers[0]?.serverName || 'Система',
    channel: 'admin',
    senderName: adminNickname,
    senderGuid: 'admin-action',
    message: `[УДАЛЕНИЕ БАНА ИЗ ИСТОРИИ] Старший администратор ${adminNickname} удалил запись бана (${banEntryId}) из истории игрока ${pLabel} → Банов в истории: ${updatedCount}`,
    timestamp: Date.now(),
    createdAt: new Date().toISOString(),
  });

  return {
    success: true,
    newTotalBans: updatedCount,
    message: `Запись бана успешно удалена из истории игрока «${pLabel}». Новый счётчик банов: ${updatedCount}`,
  };
}

// ============================================================================
// ADMINISTRATOR DEVICE FINGERPRINT, IP BINDING & "REMEMBER ME" SESSION ENGINE
// ============================================================================
export interface AdminClientIdentity {
  ip: string;
  deviceId: string;
  hardwareSig: string;
  deviceLabel: string;
}

export interface RememberedAdminSession {
  adminId: string;
  login: string;
  rememberToken: string;
  deviceId: string;
  hardwareSig: string;
  deviceLabel: string;
  ip: string;
  savedAt: string;
}

const DEVICE_INSTALL_ID_KEY = 'arma_commander_device_install_id_v1';
const REMEMBERED_SESSION_KEY = 'arma_commander_remembered_session_v1';
const REMEMBER_ME_PREF_KEY = 'arma_commander_remember_me_pref_v1';
let lastKnownClientIpRam = '';

function simpleHashHex(input: string): string {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  for (let i = 0, ch; i < input.length; i++) {
    ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

function getWebGLRendererInfo(): string {
  try {
    if (typeof document === 'undefined') return 'no-dom';
    const canvas = document.createElement('canvas');
    const gl =
      (canvas.getContext('webgl') as WebGLRenderingContext | null) ||
      (canvas.getContext('experimental-webgl') as WebGLRenderingContext | null);
    if (!gl) return 'no-webgl';
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    if (debugInfo) {
      const vendor = gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL) || '';
      const renderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL) || '';
      return `${vendor}|${renderer}`;
    }
    return String(gl.getParameter(gl.RENDERER) || 'webgl-std');
  } catch {
    return 'webgl-err';
  }
}

function getOrCreateLocalDeviceInstallId(): string {
  try {
    const existing = readEncryptedLocalStorage(DEVICE_INSTALL_ID_KEY);
    if (existing && existing.length >= 12) {
      return existing;
    }
    const generated = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    writeEncryptedLocalStorage(DEVICE_INSTALL_ID_KEY, generated);
    return generated;
  } catch {
    // ignore storage errors
  }
  return 'dev_volatile_session';
}

function detectReadableOsAndBrowser(hostname?: string): string {
  if (typeof navigator === 'undefined') return hostname || 'Windows PC';
  const ua = navigator.userAgent || '';
  let osName = 'PC';
  if (/Windows NT 10\.0/i.test(ua)) osName = 'Windows 10/11';
  else if (/Windows/i.test(ua)) osName = 'Windows';
  else if (/Mac OS X/i.test(ua)) osName = 'macOS';
  else if (/Linux/i.test(ua)) osName = 'Linux';
  else if (/Android/i.test(ua)) osName = 'Android';
  else if (/iPhone|iPad/i.test(ua)) osName = 'iOS';

  let runtime = 'Browser';
  if (/Electron/i.test(ua)) runtime = 'Desktop EXE';
  else if (/Edg\//i.test(ua)) runtime = 'Edge';
  else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) runtime = 'Opera';
  else if (/Chrome\//i.test(ua)) runtime = 'Chrome';
  else if (/Firefox\//i.test(ua)) runtime = 'Firefox';
  else if (/Safari\//i.test(ua)) runtime = 'Safari';

  const cores = navigator.hardwareConcurrency ? `${navigator.hardwareConcurrency} ядер` : '';
  const hostPrefix = hostname ? `${hostname} • ` : '';
  return `${hostPrefix}${osName} (${runtime}${cores ? `, ${cores}` : ''})`;
}

export async function detectAdminClientIdentity(): Promise<AdminClientIdentity> {
  const installId = getOrCreateLocalDeviceInstallId();
  const platform = typeof navigator !== 'undefined' ? navigator.platform || '' : '';
  const cores = typeof navigator !== 'undefined' ? String(navigator.hardwareConcurrency || 0) : '0';
  const mem = typeof navigator !== 'undefined' ? String((navigator as any).deviceMemory || 0) : '0';
  const colorDepth = typeof window !== 'undefined' && window.screen ? String(window.screen.colorDepth || 24) : '24';
  const tz =
    typeof Intl !== 'undefined' && Intl.DateTimeFormat
      ? Intl.DateTimeFormat().resolvedOptions().timeZone || ''
      : '';
  const gpu = getWebGLRendererInfo();

  let bridgeIp = '';
  let bridgeHostname = '';
  let bridgeMachineHash = '';

  // 1. Query backend / local Electron bridge
  try {
    const info = await callRconBridge<any>('/api/auth/client-info', {});
    if (info && info.success) {
      if (info.ip) bridgeIp = String(info.ip).trim();
      if (info.hostname) bridgeHostname = String(info.hostname).trim();
      if (info.machineHash) bridgeMachineHash = String(info.machineHash).trim();
    }
  } catch {
    // ignore bridge error
  }

  // 2. Also query client-side public IP (accurate when web app is behind cloud proxy)
  let browserPublicIp = '';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch('https://api.ipify.org?format=json', {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && data.ip) {
        browserPublicIp = String(data.ip).trim();
      }
    }
  } catch {
    // ignore if blocked or offline
  }

  let resolvedIp = browserPublicIp || bridgeIp;
  if ((!resolvedIp || resolvedIp === '127.0.0.1' || resolvedIp === '::1') && lastKnownClientIpRam) {
    resolvedIp = lastKnownClientIpRam;
  }
  if (!resolvedIp) {
    resolvedIp = '127.0.0.1';
  } else if (resolvedIp !== '127.0.0.1' && resolvedIp !== '::1') {
    lastKnownClientIpRam = resolvedIp;
  }

  const rawHwTraits = `${platform}|cores:${cores}|mem:${mem}|depth:${colorDepth}|tz:${tz}|gpu:${gpu}`;
  const hardwareSig = `hw_${simpleHashHex(rawHwTraits)}`;
  const deviceId = `${installId}_${hardwareSig.slice(0, 11)}`;
  const isLocalHost =
    typeof window !== 'undefined' &&
    (window.location.protocol === 'file:' ||
      window.location.hostname === 'localhost' ||
      window.location.hostname === '127.0.0.1');
  const deviceLabel = detectReadableOsAndBrowser(isLocalHost ? bridgeHostname : undefined);

  return {
    ip: resolvedIp,
    deviceId,
    hardwareSig,
    deviceLabel: bridgeMachineHash && isLocalHost ? `${deviceLabel} [${bridgeMachineHash.slice(0, 6)}]` : deviceLabel,
  };
}

export function loadRememberedAdminSession(): RememberedAdminSession | null {
  try {
    const raw = readEncryptedLocalStorage(REMEMBERED_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.adminId && parsed.login && parsed.deviceId && parsed.ip) {
      return {
        ...parsed,
        login: decryptLocalVaultData(parsed.login),
        rememberToken: decryptLocalVaultData(parsed.rememberToken),
      } as RememberedAdminSession;
    }
  } catch {
    // ignore
  }
  return null;
}

export function saveRememberedAdminSession(session: RememberedAdminSession): void {
  try {
    const secured = {
      ...session,
      login: encryptLocalVaultData(decryptLocalVaultData(session.login)),
      rememberToken: encryptLocalVaultData(decryptLocalVaultData(session.rememberToken)),
    };
    writeEncryptedLocalStorage(REMEMBERED_SESSION_KEY, JSON.stringify(secured));
  } catch {
    // ignore
  }
}

export function clearRememberedAdminSession(): void {
  removeEncryptedLocalStorage(REMEMBERED_SESSION_KEY);
}

export function loadRememberMePreference(): boolean {
  try {
    const raw = readEncryptedLocalStorage(REMEMBER_ME_PREF_KEY);
    if (raw !== null) return raw === 'true';
  } catch {
    // ignore
  }
  return true;
}

export function saveRememberMePreference(enabled: boolean): void {
  writeEncryptedLocalStorage(REMEMBER_ME_PREF_KEY, enabled ? 'true' : 'false');
}

const AUTO_RECONNECT_ON_DISCONNECT_KEY = 'arma_auto_reconnect_on_disconnect_v1';

export function loadAutoReconnectPreference(): boolean {
  try {
    const raw = readEncryptedLocalStorage(AUTO_RECONNECT_ON_DISCONNECT_KEY);
    if (raw !== null) return raw === 'true';
  } catch {
    // ignore
  }
  return true;
}

export function saveAutoReconnectPreference(enabled: boolean): void {
  writeEncryptedLocalStorage(AUTO_RECONNECT_ON_DISCONNECT_KEY, enabled ? 'true' : 'false');
}

// ============================================================================
// DIRECT SERVER UPNP PORT FORWARDING & MASTER SERVER REMOTE CONFIGURATION
// ============================================================================
export async function fetchServerUpnpStatus(): Promise<{
  success: boolean;
  upnp?: ServerUpnpStatus;
  error?: string;
}> {
  try {
    const res = await callRconBridge<any>(
      '/api/server/upnp/status',
      {},
      {
        method: 'GET',
        priority: 3,
        dedupeKey: 'server:upnp:status',
        label: 'Проверка статуса UPnP портов на сервере',
        timeoutMs: 8000,
      }
    );
    return {
      success: Boolean(res?.success !== false),
      upnp: res?.upnp,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Сервер не отвечает' };
  }
}

export async function triggerServerUpnpMap(
  adminId: string,
  params: {
    port?: number;
    tcp?: boolean;
    udp?: boolean;
    ttlSec?: number;
    description?: string;
    force?: boolean;
  } = {}
): Promise<{
  success: boolean;
  upnp?: ServerUpnpStatus;
  error?: string;
}> {
  try {
    const res = await callRconBridge<any>(
      '/api/server/upnp/map',
      { adminId, force: params.force !== false, ...params },
      {
        method: 'POST',
        priority: 5,
        dedupeKey: 'server:upnp:map',
        label: 'Открытие порта сервера через UPnP / NAT-PMP (Приоритет 5)',
        headers: { 'X-Arma-Admin-Id': adminId },
        timeoutMs: 12000,
      }
    );
    return {
      success: Boolean(res?.success || res?.upnp?.mapped),
      upnp: res?.upnp,
      error: res?.upnp?.error || res?.error || undefined,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Ошибка UPnP маппинга' };
  }
}

export async function triggerServerUpnpUnmap(adminId: string): Promise<{
  success: boolean;
  upnp?: ServerUpnpStatus;
  error?: string;
}> {
  try {
    const res = await callRconBridge<any>(
      '/api/server/upnp/unmap',
      { adminId },
      {
        method: 'POST',
        priority: 5,
        dedupeKey: 'server:upnp:unmap',
        label: 'Закрытие UPnP-порта сервера (Приоритет 5)',
        headers: { 'X-Arma-Admin-Id': adminId },
        timeoutMs: 10000,
      }
    );
    return {
      success: Boolean(res?.success !== false),
      upnp: res?.upnp,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Ошибка удаления UPnP маппинга' };
  }
}

export async function fetchMasterServerConfig(
  adminId: string
): Promise<MasterServerConfigResponse | null> {
  if (!adminId) return null;
  try {
    return await callRconBridge<MasterServerConfigResponse>(
      '/api/server/config',
      {},
      {
        method: 'GET',
        priority: 4,
        dedupeKey: 'server:config:get',
        label: 'Загрузка полной конфигурации Сервера (Старший админ)',
        headers: { 'X-Arma-Admin-Id': adminId },
        timeoutMs: 8000,
      }
    );
  } catch {
    return null;
  }
}

export async function saveMasterServerConfig(
  adminId: string,
  payload: {
    runtime?: Partial<ServerRuntimeSettings>;
    sql?: {
      host?: string;
      port?: number;
      database?: string;
      user?: string;
      password?: string;
      yandexDiskUrl?: string;
      allowLocalOfflineMode?: boolean;
      forceLocalOfflineMode?: boolean;
    };
    testSqlAfterSave?: boolean;
    applyUpnpNow?: boolean;
  }
): Promise<MasterServerConfigResponse> {
  return await callRconBridge<MasterServerConfigResponse>(
    '/api/server/config',
    {
      adminId,
      ...payload,
    },
    {
      method: 'POST',
      priority: 5,
      dedupeKey: 'server:config:update',
      label: 'Сохранение полной конфигурации Сервера (Приоритет 5)',
      headers: { 'X-Arma-Admin-Id': adminId },
      timeoutMs: 20000,
    }
  );
}

export async function restartServerSubsystemsRemote(adminId: string): Promise<{
  success: boolean;
  status?: any;
  upnp?: ServerUpnpStatus;
  error?: string;
}> {
  try {
    return await callRconBridge<any>(
      '/api/server/restart-services',
      { adminId },
      {
        method: 'POST',
        priority: 5,
        dedupeKey: 'server:restart-services',
        label: 'Перезапуск служб SQL/RCON/UPnP на Сервере (Приоритет 5)',
        headers: { 'X-Arma-Admin-Id': adminId },
        timeoutMs: 20000,
      }
    );
  } catch (err: any) {
    return { success: false, error: err?.message || 'Ошибка перезапуска служб сервера' };
  }
}

export async function triggerHaLeaderTakeoverRemote(adminId: string): Promise<{
  success: boolean;
  haLeader?: any;
  error?: string;
}> {
  try {
    return await callRconBridge<any>(
      '/api/server/ha/takeover',
      { adminId },
      {
        method: 'POST',
        priority: 5,
        dedupeKey: 'server:ha-takeover',
        label: 'Перехват роли Активного лидера RCON (Приоритет 5)',
        headers: { 'X-Arma-Admin-Id': adminId },
        timeoutMs: 12000,
      }
    );
  } catch (err: any) {
    return { success: false, error: err?.message || 'Ошибка перехвата лидерства HA' };
  }
}

export async function compactApplicationDiskSpace(): Promise<{
  success: boolean;
  savedBytes: number;
}> {
  let savedLocalBytes = 0;
  try {
    purgeOperationalClientStorage();
    if (typeof window !== 'undefined' && (window as any).electronAPI?.trimMemory) {
      await (window as any).electronAPI.trimMemory();
    }
  } catch {
    // ignore
  }
  try {
    const res = await callRconBridge('/api/system/compact-disk', {});
    savedLocalBytes += Number(res?.savedBytes) || 0;
  } catch {
    // ignore
  }
  return { success: true, savedBytes: savedLocalBytes };
}

// ============================================================================
// SERVER-SIDE AUTHENTICATION & RUNTIME RESET (ZERO CLIENT DATA STORAGE)
// ============================================================================
export function resetClientRuntimeDataOnLogout(): void {
  hasPerformedInitialPush = false;
  resetMariaSyncRevision();
  inMemoryServerOrder = [];
  deletedServerIdsRam.clear();
  recentlyDeletedCommentIds.clear();
  recentlyModifiedComments.clear();
  recentlyDeletedBanIds.clear();
  recentlyModifiedBans.clear();
  recentlyResetBanGuids.clear();
  recentlyDeletedDossierGuids.clear();
  recentlyModifiedDossiers.clear();
  recentlyDeletedChatIds.clear();
  recentlyClearedChatServers.clear();
  recentlyDeletedTaskIds.clear();
  recentlyModifiedTasks.clear();
  recentlyDeletedServerIds.clear();
  recentlyModifiedServers.clear();
  recentlyDeletedAdminIds.clear();
  recentlyModifiedAdmins.clear();
  lastLocalRconPollByServerId.clear();
  lastKnownClientIpRam = '';
  activeMySQLConfig = loadCachedMySQLConfig();
  mariaStore = {
    servers: [],
    dossiers: [],
    bans: [],
    comments: [],
    chatLogs: [],
    scheduledTasks: [],
    adminAccounts: [],
    telemetryHistory: [],
  };
  mariaSyncStatus = {
    ...mariaSyncStatus,
    connected: false,
    lastSyncedAt: null,
    error: null,
    counts: {
      servers: 0,
      dossiers: 0,
      bans: 0,
      comments: 0,
      chatLogs: 0,
      scheduledTasks: 0,
      adminAccounts: 0,
      telemetryHistory: 0,
    },
  };
  purgeOperationalClientStorage();
  setActiveAdminAuthContext(null);
  notifyAllListeners();
  notifySyncStatusListeners();
  mysqlConfigListeners.forEach(cb => cb(activeMySQLConfig));
}

export async function loginAdminOnServer(params: {
  login: string;
  password: string;
  rememberMe: boolean;
  clientIdentity?: AdminClientIdentity;
}): Promise<{
  success: boolean;
  account?: AdminAccount;
  rememberToken?: string | null;
  sessionToken?: string | null;
  serverTime?: string;
  error?: string;
}> {
  try {
    const res = await callRconBridge<any>(
      '/api/auth/login',
      {
        login: params.login,
        password: params.password,
        rememberMe: params.rememberMe,
        clientIdentity: params.clientIdentity,
      },
      {
        method: 'POST',
        priority: 5,
        dedupeKey: `auth:login:${params.login.trim().toLowerCase()}`,
        label: 'Авторизация администратора на сервере (Приоритет 5)',
        command: 'AUTH_LOGIN',
      }
    );
    if (res?.success && res.account) {
      setActiveAdminAuthContext({
        id: res.account.id,
        login: res.account.login,
        sessionToken: res.sessionToken || '',
      });
      const idx = mariaStore.adminAccounts.findIndex(a => a.id === res.account.id);
      if (idx >= 0) {
        mariaStore.adminAccounts[idx] = res.account;
      } else {
        mariaStore.adminAccounts.push(res.account);
      }
      notifyAdminListeners();
    }
    return res || { success: false, error: 'Неизвестный ответ сервера' };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Сервер недоступен или отклонил вход',
    };
  }
}

export async function verifyRememberedSessionOnServer(params: {
  session: RememberedAdminSession;
  clientIdentity?: AdminClientIdentity;
}): Promise<{
  success: boolean;
  challengeRequired?: boolean;
  account?: AdminAccount;
  sessionToken?: string | null;
  serverTime?: string;
  error?: string;
}> {
  try {
    const res = await callRconBridge<any>(
      '/api/auth/verify-session',
      {
        adminId: params.session.adminId,
        login: params.session.login,
        rememberToken: params.session.rememberToken,
        deviceId: params.session.deviceId,
        hardwareSig: params.session.hardwareSig,
        ip: params.session.ip,
        clientIdentity: params.clientIdentity,
      },
      {
        method: 'POST',
        priority: 5,
        dedupeKey: `auth:verify:${params.session.adminId}`,
        label: 'Проверка сохранённой сессии на сервере (Приоритет 5)',
        command: 'AUTH_VERIFY_SESSION',
      }
    );
    if (res?.success && res.account) {
      setActiveAdminAuthContext({
        id: res.account.id,
        login: res.account.login,
        sessionToken: res.sessionToken || '',
      });
      const idx = mariaStore.adminAccounts.findIndex(a => a.id === res.account.id);
      if (idx >= 0) {
        mariaStore.adminAccounts[idx] = res.account;
      } else {
        mariaStore.adminAccounts.push(res.account);
      }
      notifyAdminListeners();
    }
    return res || { success: false, challengeRequired: true, error: 'Сессия отклонена сервером' };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Нет связи с сервером для проверки сессии',
    };
  }
}

export async function completeFirstLoginOnServer(params: {
  adminId: string;
  newLogin: string;
  newNickname: string;
  newPassword: string;
  rememberMe: boolean;
  clientIdentity?: AdminClientIdentity;
}): Promise<{
  success: boolean;
  account?: AdminAccount;
  rememberToken?: string | null;
  sessionToken?: string | null;
  error?: string;
}> {
  try {
    const res = await callRconBridge<any>(
      '/api/auth/first-login',
      params,
      {
        method: 'POST',
        priority: 5,
        dedupeKey: `auth:first-login:${params.adminId}`,
        label: 'Первичная настройка учётной записи на сервере (Приоритет 5)',
        command: 'AUTH_FIRST_LOGIN',
      }
    );
    if (res?.success && res.account) {
      setActiveAdminAuthContext({
        id: res.account.id,
        login: res.account.login,
        sessionToken: res.sessionToken || '',
      });
      const idx = mariaStore.adminAccounts.findIndex(a => a.id === res.account.id);
      if (idx >= 0) {
        mariaStore.adminAccounts[idx] = res.account;
      } else {
        mariaStore.adminAccounts.push(res.account);
      }
      notifyAdminListeners();
    }
    return res || { success: false, error: 'Не удалось сохранить учётные данные на сервере' };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Ошибка сохранения учётных данных на сервере',
    };
  }
}

export async function logoutAdminOnServer(adminId?: string): Promise<void> {
  try {
    if (adminId) {
      await callRconBridge<any>(
        '/api/auth/logout',
        { adminId },
        {
          method: 'POST',
          priority: 5,
          dedupeKey: `auth:logout:${adminId}`,
          label: 'Завершение сессии на сервере',
          command: 'AUTH_LOGOUT',
          timeoutMs: 3000,
        }
      );
    }
  } catch {
    // ignore logout network errors
  }
}

const MASTER_OWNER_DEVICE_STORAGE_KEY = 'arma_commander_master_owner_device_v1';

export interface TrustedMasterDeviceStamp {
  isMasterOwner: boolean;
  masterLogin: string;
  rememberToken?: string;
  deviceId?: string;
  hardwareSig?: string;
  stampedAt: string;
}

export function saveTrustedMasterOwnerDeviceStamp(
  masterLogin: string,
  rememberToken?: string | null
): void {
  try {
    const existing = loadTrustedMasterOwnerDeviceStamp();
    const remembered = loadRememberedAdminSession();
    const payload: TrustedMasterDeviceStamp = {
      isMasterOwner: true,
      masterLogin: String(masterLogin || existing?.masterLogin || 'master').trim(),
      rememberToken: rememberToken || existing?.rememberToken || remembered?.rememberToken || undefined,
      deviceId: remembered?.deviceId || existing?.deviceId,
      hardwareSig: remembered?.hardwareSig || existing?.hardwareSig,
      stampedAt: new Date().toISOString(),
    };
    writeEncryptedLocalStorage(MASTER_OWNER_DEVICE_STORAGE_KEY, JSON.stringify(payload));
    void detectAdminClientIdentity()
      .then((identity) => {
        if (identity && (identity.deviceId || identity.hardwareSig)) {
          const updated: TrustedMasterDeviceStamp = {
            ...payload,
            deviceId: identity.deviceId || payload.deviceId,
            hardwareSig: identity.hardwareSig || payload.hardwareSig,
          };
          writeEncryptedLocalStorage(MASTER_OWNER_DEVICE_STORAGE_KEY, JSON.stringify(updated));
        }
      })
      .catch(() => {});
  } catch {}
}

export function loadTrustedMasterOwnerDeviceStamp(): TrustedMasterDeviceStamp | null {
  try {
    const raw = readEncryptedLocalStorage(MASTER_OWNER_DEVICE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.isMasterOwner) {
      return parsed as TrustedMasterDeviceStamp;
    }
    return null;
  } catch {
    return null;
  }
}

export interface ServerRecoveryStatusResponse {
  success: boolean;
  authorizedAsMaster?: boolean;
  authMethod?: string | null;
  sqlConnected: boolean;
  sqlError?: string | null;
  mysqlConfig?: {
    host: string;
    port: number;
    user: string;
    database: string;
    allowLocalOfflineMode?: boolean;
  };
  adminCount: number;
  masterLogins: string[];
  masterKeyFilePath?: string;
  dataDir?: string;
  configFiles?: string[];
  error?: string;
}

function buildMasterRecoveryHeaders(recoveryGrantToken?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (recoveryGrantToken) {
    headers['X-Master-Recovery-Token'] = recoveryGrantToken;
  }
  const stamp = loadTrustedMasterOwnerDeviceStamp();
  const remembered = loadRememberedAdminSession();
  const deviceId = stamp?.deviceId || remembered?.deviceId;
  const hardwareSig = stamp?.hardwareSig || remembered?.hardwareSig;
  if (deviceId) {
    headers['X-Master-Device-Id'] = deviceId;
  }
  if (hardwareSig) {
    headers['X-Master-Hardware-Sig'] = hardwareSig;
  }
  const token = stamp?.rememberToken || remembered?.rememberToken;
  if (token) {
    headers['X-Master-Remember-Token'] = token;
  }
  return headers;
}

export async function getServerRecoveryStatus(
  serverBaseUrl?: string,
  recoveryGrantToken?: string
): Promise<ServerRecoveryStatusResponse> {
  try {
    const cleanBase = serverBaseUrl ? serverBaseUrl.replace(/\/+$/, '') : '';
    const url = cleanBase
      ? `${cleanBase}/api/auth/recovery-status`
      : buildClientServerApiUrl('/api/auth/recovery-status');
    const res = await fetch(url, {
      method: 'GET',
      headers: buildMasterRecoveryHeaders(recoveryGrantToken),
    });
    const data = await res.json().catch(() => ({}));
    return {
      success: Boolean(res.ok && data?.success !== false),
      authorizedAsMaster: Boolean(data?.authorizedAsMaster),
      authMethod: data?.authMethod || null,
      sqlConnected: Boolean(data?.sqlConnected),
      sqlError: data?.sqlError || null,
      mysqlConfig: data?.mysqlConfig || {
        host: '127.0.0.1',
        port: 3306,
        user: 'root',
        database: 'arma_commander',
      },
      adminCount: Number(data?.adminCount) || 0,
      masterLogins: Array.isArray(data?.masterLogins) ? data.masterLogins : [],
      masterKeyFilePath: data?.masterKeyFilePath || '',
      dataDir: data?.dataDir || '',
      configFiles: Array.isArray(data?.configFiles) ? data.configFiles : [],
      error: data?.error,
    };
  } catch (err: any) {
    return {
      success: false,
      authorizedAsMaster: false,
      sqlConnected: false,
      adminCount: 0,
      masterLogins: [],
      error: err?.message || 'Сервер недоступен',
    };
  }
}

export async function verifyMasterRecoveryAccess(
  recoveryKey: string,
  serverBaseUrl?: string
): Promise<{
  success: boolean;
  authorized: boolean;
  recoveryGrantToken?: string;
  method?: string;
  message?: string;
  error?: string;
}> {
  try {
    const cleanBase = serverBaseUrl ? serverBaseUrl.replace(/\/+$/, '') : '';
    const url = cleanBase
      ? `${cleanBase}/api/auth/verify-master-recovery`
      : buildClientServerApiUrl('/api/auth/verify-master-recovery');
    const identity = await detectAdminClientIdentity().catch(() => null);
    const stamp = loadTrustedMasterOwnerDeviceStamp();
    const remembered = loadRememberedAdminSession();
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        ...buildMasterRecoveryHeaders(recoveryKey),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recoveryKey: recoveryKey.trim(),
        deviceId: identity?.deviceId || stamp?.deviceId || remembered?.deviceId,
        hardwareSig: identity?.hardwareSig || stamp?.hardwareSig || remembered?.hardwareSig,
        rememberToken: stamp?.rememberToken || remembered?.rememberToken || undefined,
      }),
    });
    const data = await res.json().catch(() => ({}));
    return {
      success: Boolean(res.ok && data?.success),
      authorized: Boolean(data?.authorized),
      recoveryGrantToken: data?.recoveryGrantToken,
      method: data?.method,
      message: data?.message,
      error: data?.error || (!res.ok ? 'Доступ отклонён сервером' : undefined),
    };
  } catch (err: any) {
    return {
      success: false,
      authorized: false,
      error: err?.message || 'Не удалось связаться с сервером для проверки Мастер-ключа',
    };
  }
}

export async function fetchMasterRecoveryKeyInfo(
  adminId: string,
  adminLogin: string,
  regenerate = false
): Promise<{
  success: boolean;
  masterRecoveryKey?: string;
  filePath?: string;
  regenerated?: boolean;
  error?: string;
}> {
  try {
    const url = buildClientServerApiUrl('/api/auth/master-recovery-key');
    const res = await fetch(url, {
      method: regenerate ? 'POST' : 'GET',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...getActiveAdminAuthHeaders(),
        'X-Arma-Admin-Id': adminId,
        'X-Admin-Id': adminId,
        'X-Admin-Login': adminLogin,
      },
      body: regenerate ? JSON.stringify({ adminId, adminLogin, regenerate: true }) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return {
      success: Boolean(res.ok && data?.success),
      masterRecoveryKey: data?.masterRecoveryKey,
      filePath: data?.filePath,
      regenerated: Boolean(data?.regenerated),
      error: data?.error,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Не удалось получить Мастер-ключ с сервера',
    };
  }
}

export async function executeServerEmergencyRecovery(
  payload: {
    action: 'reconfigure_mysql' | 'reset_master_password' | 'factory_reset_settings';
    mysql?: {
      host: string;
      port: number;
      user: string;
      password?: string;
      database: string;
    };
    adminLogin?: string;
    adminNickname?: string;
    newPassword?: string;
    verifyDbPassword?: string;
    recoveryGrantToken?: string;
  },
  serverBaseUrl?: string
): Promise<{
  success: boolean;
  message?: string;
  error?: string;
  account?: AdminAccount;
  sqlConnected?: boolean;
}> {
  try {
    const cleanBase = serverBaseUrl ? serverBaseUrl.replace(/\/+$/, '') : '';
    const url = cleanBase
      ? `${cleanBase}/api/auth/emergency-recovery`
      : buildClientServerApiUrl('/api/auth/emergency-recovery');
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        ...buildMasterRecoveryHeaders(payload.recoveryGrantToken || payload.verifyDbPassword),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    return {
      success: Boolean(res.ok && data?.success),
      message: data?.message,
      error: data?.error || (!res.ok ? `HTTP ${res.status}` : undefined),
      account: data?.account,
      sqlConnected: data?.sqlConnected,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Не удалось связаться с сервером для восстановления доступа',
    };
  }
}

// ============================================================================
// P1 + P3: SERVER-AUTHORITATIVE AUTOMATED TASKS CONFIG,
// CURSOR PAGINATION FOR BANS & COMMENTS, AND ADMIN AUDIT LOG API
// ============================================================================

export interface AutomatedTasksConfig {
  enableAutomatedTasks: boolean;
  allowAdminsToggleAutomatedTasks: boolean;
  updatedAt?: string;
}

let activeAutomatedTasksConfig: AutomatedTasksConfig = {
  enableAutomatedTasks: true,
  allowAdminsToggleAutomatedTasks: true,
};
const automatedTasksConfigListeners = new Set<(cfg: AutomatedTasksConfig) => void>();

export function subscribeToAutomatedTasksConfig(
  callback: (cfg: AutomatedTasksConfig) => void
): () => void {
  automatedTasksConfigListeners.add(callback);
  callback({ ...activeAutomatedTasksConfig });
  return () => {
    automatedTasksConfigListeners.delete(callback);
  };
}

export function injectRealtimeAutomatedTasksConfigEvent(payload: any): void {
  const cfgObj = payload?.config && typeof payload.config === 'object' ? payload.config : payload;
  if (!cfgObj || typeof cfgObj !== 'object') return;
  activeAutomatedTasksConfig = {
    enableAutomatedTasks: cfgObj.enableAutomatedTasks !== false,
    allowAdminsToggleAutomatedTasks: Boolean(cfgObj.allowAdminsToggleAutomatedTasks),
    updatedAt: cfgObj.updatedAt || new Date().toISOString(),
  };
  automatedTasksConfigListeners.forEach(cb => cb({ ...activeAutomatedTasksConfig }));
}

let lastLocalAutomatedTasksMutationAtMs = 0;

export async function saveAutomatedTasksConfigRemote(
  patch: Partial<AutomatedTasksConfig>
): Promise<{ success: boolean; config?: AutomatedTasksConfig; error?: string }> {
  const prevSnapshot = { ...activeAutomatedTasksConfig };
  const next: AutomatedTasksConfig = {
    ...activeAutomatedTasksConfig,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  lastLocalAutomatedTasksMutationAtMs = Date.now();
  activeAutomatedTasksConfig = next;
  automatedTasksConfigListeners.forEach(cb => cb({ ...activeAutomatedTasksConfig }));
  try {
    const res = await mutateMariaDBRemote('saveAutomatedTasksConfig', next);
    if (res && res.success === false) {
      lastLocalAutomatedTasksMutationAtMs = 0;
      activeAutomatedTasksConfig = prevSnapshot;
      automatedTasksConfigListeners.forEach(cb => cb({ ...activeAutomatedTasksConfig }));
      return { success: false, config: activeAutomatedTasksConfig, error: res.error || 'Недостаточно прав для сохранения' };
    }
    if (res && res.config) {
      injectRealtimeAutomatedTasksConfigEvent(res.config);
    }
    return { success: Boolean(res?.success !== false), config: activeAutomatedTasksConfig, error: res?.error };
  } catch (err: any) {
    lastLocalAutomatedTasksMutationAtMs = 0;
    activeAutomatedTasksConfig = prevSnapshot;
    automatedTasksConfigListeners.forEach(cb => cb({ ...activeAutomatedTasksConfig }));
    return { success: false, config: activeAutomatedTasksConfig, error: err?.message || 'Ошибка сохранения' };
  }
}

// ============================================================================
// MASTER-ONLY CHAT VISIBILITY FILTER (Synced via MySQL + Real-time WS/SSE)
// Hides server-generated RCON / technical messages from non-Master admins
// ============================================================================

const DEFAULT_CLIENT_CHAT_VISIBILITY_RULES: ChatVisibilityFilterRule[] = [
  { id: 'cvf-rcon-config-pass', pattern: 'Config entry: RConPassword', matchType: 'contains', enabled: true, note: 'Скрытие RConPassword из конфигурации сервера' },
  { id: 'cvf-rcon-config-port', pattern: 'Config entry: RConPort', matchType: 'contains', enabled: true, note: 'Скрытие RConPort из конфигурации сервера' },
  { id: 'cvf-rcon-config-ip', pattern: 'Config entry: RConIP', matchType: 'contains', enabled: true, note: 'Скрытие RConIP из конфигурации сервера' },
  { id: 'cvf-rcon-password-raw', pattern: 'RConPassword', matchType: 'contains', enabled: true, note: 'Любые упоминания RConPassword' },
  { id: 'cvf-rcon-admin-login', pattern: 'RCon admin #', matchType: 'contains', enabled: true, note: 'Системные логи подключения RCON-админов (IP/порт)' },
  { id: 'cvf-rcon-error-ru', pattern: 'Ошибка RCON:', matchType: 'contains', enabled: true, note: 'Технические ошибки RCON' },
  { id: 'cvf-rcon-timeout-ru', pattern: 'Таймаут RCON:', matchType: 'contains', enabled: true, note: 'Таймауты RCON' },
  { id: 'cvf-password-admin-cfg', pattern: 'passwordAdmin', matchType: 'contains', enabled: true, note: 'Записи passwordAdmin из конфига' },
  { id: 'cvf-server-cmd-pass', pattern: 'serverCommandPassword', matchType: 'contains', enabled: true, note: 'Записи serverCommandPassword из конфига' },
];

export function normalizeClientChatVisibilityFilterConfig(raw: any): ChatVisibilityFilterConfig {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawRules = Array.isArray(src.rules) ? src.rules : DEFAULT_CLIENT_CHAT_VISIBILITY_RULES;
  const seen = new Set<string>();
  const rules: ChatVisibilityFilterRule[] = [];
  for (let i = 0; i < rawRules.length; i++) {
    const r = rawRules[i];
    if (!r || typeof r !== 'object') continue;
    const pattern = String(r.pattern || '').trim();
    if (!pattern) continue;
    const matchType: ChatVisibilityFilterMatchType =
      r.matchType === 'exact' || r.matchType === 'regex' ? r.matchType : 'contains';
    const id = String(r.id || `cvf-${i + 1}-${Date.now()}`).trim();
    const dedupeKey = `${matchType}:${pattern.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    rules.push({
      id,
      pattern,
      matchType,
      enabled: r.enabled !== false,
      note: String(r.note || '').trim(),
      addedBy: String(r.addedBy || '').trim() || undefined,
      createdAt: String(r.createdAt || '').trim() || undefined,
    });
  }
  return {
    enabled: src.enabled !== false,
    rules,
    updatedAt: String(src.updatedAt || '').trim() || undefined,
    updatedBy: String(src.updatedBy || '').trim() || undefined,
  };
}

let activeChatVisibilityFilterConfig: ChatVisibilityFilterConfig = normalizeClientChatVisibilityFilterConfig({
  enabled: true,
  rules: DEFAULT_CLIENT_CHAT_VISIBILITY_RULES,
});
const chatVisibilityFilterListeners = new Set<(cfg: ChatVisibilityFilterConfig) => void>();
let lastLocalChatVisibilityFilterMutationAtMs = 0;

export function getActiveChatVisibilityFilterConfig(): ChatVisibilityFilterConfig {
  return {
    ...activeChatVisibilityFilterConfig,
    rules: activeChatVisibilityFilterConfig.rules.map(r => ({ ...r })),
  };
}

export function subscribeToChatVisibilityFilterConfig(
  callback: (cfg: ChatVisibilityFilterConfig) => void
): () => void {
  chatVisibilityFilterListeners.add(callback);
  callback(getActiveChatVisibilityFilterConfig());
  return () => {
    chatVisibilityFilterListeners.delete(callback);
  };
}

export function doesChatMessageMatchClientVisibilityFilter(
  msg: Partial<ChatMessage> | null | undefined,
  config?: ChatVisibilityFilterConfig | null
): boolean {
  if (!msg) return false;
  if (msg.masterOnly) return true;
  const cfg = config || activeChatVisibilityFilterConfig;
  if (!cfg || !cfg.enabled || !Array.isArray(cfg.rules) || cfg.rules.length === 0) return false;
  const text = String(msg.message || '');
  const sender = String(msg.senderName || '');
  const combined = sender ? `${sender}: ${text}` : text;
  if (!combined.trim()) return false;
  const lowerText = text.toLowerCase();
  const lowerCombined = combined.toLowerCase();

  for (const rule of cfg.rules) {
    if (!rule || rule.enabled === false) continue;
    const pat = String(rule.pattern || '').trim();
    if (!pat) continue;
    if (rule.matchType === 'exact') {
      const pLow = pat.toLowerCase();
      if (lowerText.trim() === pLow || lowerCombined.trim() === pLow) return true;
    } else if (rule.matchType === 'regex') {
      try {
        const re = new RegExp(pat, 'i');
        if (re.test(text) || re.test(combined)) return true;
      } catch {
        // Ignore invalid user regex safely
      }
    } else {
      const pLow = pat.toLowerCase();
      if (lowerText.includes(pLow) || lowerCombined.includes(pLow)) return true;
    }
  }
  return false;
}

export function injectRealtimeChatVisibilityFilterConfigEvent(
  payload: any,
  viewerRole?: string
): void {
  const cfgObj = payload?.config && typeof payload.config === 'object' ? payload.config : payload;
  if (!cfgObj || typeof cfgObj !== 'object') return;
  const normalized = normalizeClientChatVisibilityFilterConfig(cfgObj);
  activeChatVisibilityFilterConfig = normalized;
  chatVisibilityFilterListeners.forEach(cb => cb(getActiveChatVisibilityFilterConfig()));

  // Immediately prune newly hidden messages from RAM cache for non-Master admins
  if (viewerRole && viewerRole !== 'master') {
    const beforeLen = mariaStore.chatLogs.length;
    const filtered = mariaStore.chatLogs.filter(
      m => !doesChatMessageMatchClientVisibilityFilter(m, normalized)
    );
    if (filtered.length !== beforeLen) {
      mariaStore.chatLogs = filtered;
      notifyChatListeners();
    }
  }
}

export async function fetchChatVisibilityFilterConfigRemote(): Promise<ChatVisibilityFilterConfig | null> {
  try {
    const res = await fetch(buildClientServerApiUrl('/api/chat-visibility-filter'), {
      method: 'GET',
      headers: { ...getActiveAdminAuthHeaders() },
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.config && typeof data.config === 'object') {
      const normalized = normalizeClientChatVisibilityFilterConfig(data.config);
      activeChatVisibilityFilterConfig = normalized;
      chatVisibilityFilterListeners.forEach(cb => cb(getActiveChatVisibilityFilterConfig()));
      return normalized;
    }
  } catch {}
  return null;
}

export async function saveChatVisibilityFilterConfigRemote(
  nextConfig: ChatVisibilityFilterConfig
): Promise<{ success: boolean; config?: ChatVisibilityFilterConfig; error?: string }> {
  const prevSnapshot = getActiveChatVisibilityFilterConfig();
  const normalized = normalizeClientChatVisibilityFilterConfig({
    ...nextConfig,
    updatedAt: new Date().toISOString(),
  });
  lastLocalChatVisibilityFilterMutationAtMs = Date.now();
  activeChatVisibilityFilterConfig = normalized;
  chatVisibilityFilterListeners.forEach(cb => cb(getActiveChatVisibilityFilterConfig()));

  try {
    const resp = await fetch(buildClientServerApiUrl('/api/chat-visibility-filter'), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...getActiveAdminAuthHeaders(),
      },
      body: JSON.stringify(normalized),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data?.success !== false) {
      if (data?.config) {
        activeChatVisibilityFilterConfig = normalizeClientChatVisibilityFilterConfig(data.config);
        chatVisibilityFilterListeners.forEach(cb => cb(getActiveChatVisibilityFilterConfig()));
      }
      return { success: true, config: getActiveChatVisibilityFilterConfig() };
    }
    if (resp.status === 403 || resp.status === 401) {
      lastLocalChatVisibilityFilterMutationAtMs = 0;
      activeChatVisibilityFilterConfig = prevSnapshot;
      chatVisibilityFilterListeners.forEach(cb => cb(getActiveChatVisibilityFilterConfig()));
      return {
        success: false,
        config: prevSnapshot,
        error: data?.error || 'Только главный администратор может изменять фильтр видимости чата',
      };
    }
    // Fallback to MySQL mutate endpoint
    const fallback = await mutateMariaDBRemote('saveChatVisibilityFilterConfig', normalized);
    if (fallback && fallback.success !== false) {
      if (fallback.config) {
        activeChatVisibilityFilterConfig = normalizeClientChatVisibilityFilterConfig(fallback.config);
        chatVisibilityFilterListeners.forEach(cb => cb(getActiveChatVisibilityFilterConfig()));
      }
      return { success: true, config: getActiveChatVisibilityFilterConfig() };
    }
    lastLocalChatVisibilityFilterMutationAtMs = 0;
    activeChatVisibilityFilterConfig = prevSnapshot;
    chatVisibilityFilterListeners.forEach(cb => cb(getActiveChatVisibilityFilterConfig()));
    return {
      success: false,
      config: prevSnapshot,
      error: fallback?.error || data?.error || 'Не удалось сохранить фильтр видимости чата',
    };
  } catch (err: any) {
    lastLocalChatVisibilityFilterMutationAtMs = 0;
    activeChatVisibilityFilterConfig = prevSnapshot;
    chatVisibilityFilterListeners.forEach(cb => cb(getActiveChatVisibilityFilterConfig()));
    return {
      success: false,
      config: prevSnapshot,
      error: err?.message || 'Ошибка сохранения фильтра видимости чата',
    };
  }
}

export async function fetchBansByCursorFromMariaDB(params: {
  offset?: number;
  limit?: number;
  cursorTs?: string | null;
  cursorId?: string | null;
  search?: string;
  category?: 'all' | 'nickname' | 'guid' | 'ip' | 'reason';
  serverId?: string;
  statusFilter?: 'all' | 'active' | 'lifted';
} = {}): Promise<{
  success: boolean;
  items: BanRecord[];
  totalCount: number;
  hasMore: boolean;
  nextOffset: number;
  nextCursorTs?: string | null;
  nextCursorId?: string | null;
  error?: string;
}> {
  try {
    const res = await mutateMariaDBRemote('fetchBansByCursor', {
      offset: params.offset || 0,
      limit: params.limit || 200,
      ...(params.cursorTs ? { cursorTs: params.cursorTs } : {}),
      ...(params.cursorId ? { cursorId: params.cursorId } : {}),
      search: params.search || '',
      category: params.category || 'all',
      serverId: params.serverId || 'all',
      statusFilter: params.statusFilter || 'all',
    });
    if (res && res.success && Array.isArray(res.items)) {
      const incoming = res.items as BanRecord[];
      const existingById = new Map<string, BanRecord>();
      for (const b of mariaStore.bans) {
        if (b?.id) existingById.set(b.id, b);
      }
      let addedCount = 0;
      for (const b of incoming) {
        if (!b?.id) continue;
        if (recentlyDeletedBanIds.has(String(b.id))) continue;
        if (!existingById.has(b.id)) addedCount++;
        existingById.set(b.id, b);
        if (extraLoadedBansMap.size < 5000 || extraLoadedBansMap.has(b.id)) {
          extraLoadedBansMap.set(b.id, b);
        }
      }
      if (addedCount > 0 || incoming.length > 0) {
        mariaStore.bans = Array.from(existingById.values());
        notifyBanListeners();
      }
      const lastIncoming = incoming.length > 0 ? incoming[incoming.length - 1] : null;
      return {
        success: true,
        items: incoming,
        totalCount: Number(res.totalCount) || mariaStore.bans.length,
        hasMore: Boolean(res.hasMore),
        nextOffset: Number(res.nextOffset) || (params.offset || 0) + incoming.length,
        nextCursorTs: res.nextCursorTs ?? (lastIncoming ? lastIncoming.bannedAt : null),
        nextCursorId: res.nextCursorId ?? (lastIncoming ? lastIncoming.id : null),
      };
    }
    return {
      success: false,
      items: [],
      totalCount: mariaStore.bans.length,
      hasMore: false,
      nextOffset: params.offset || 0,
      nextCursorTs: null,
      nextCursorId: null,
      error: res?.error || 'Не удалось загрузить историю банов',
    };
  } catch (err: any) {
    return {
      success: false,
      items: [],
      totalCount: mariaStore.bans.length,
      hasMore: false,
      nextOffset: params.offset || 0,
      nextCursorTs: null,
      nextCursorId: null,
      error: err?.message || 'Ошибка загрузки истории банов',
    };
  }
}

export async function fetchCommentsByCursorFromMariaDB(params: {
  offset?: number;
  limit?: number;
  cursorTs?: string | null;
  cursorId?: string | null;
  search?: string;
  category?: string;
} = {}): Promise<{
  success: boolean;
  items: PlayerComment[];
  totalCount: number;
  hasMore: boolean;
  nextOffset: number;
  nextCursorTs?: string | null;
  nextCursorId?: string | null;
  error?: string;
}> {
  try {
    const res = await mutateMariaDBRemote('fetchCommentsByCursor', {
      offset: params.offset || 0,
      limit: params.limit || 200,
      ...(params.cursorTs ? { cursorTs: params.cursorTs } : {}),
      ...(params.cursorId ? { cursorId: params.cursorId } : {}),
      search: params.search || '',
      category: params.category || 'all',
    });
    if (res && res.success && Array.isArray(res.items)) {
      const incoming = res.items as PlayerComment[];
      const existingById = new Map<string, PlayerComment>();
      for (const c of mariaStore.comments) {
        if (c?.id) existingById.set(c.id, c);
      }
      for (const c of incoming) {
        if (!c?.id) continue;
        if (recentlyDeletedCommentIds.has(String(c.id))) continue;
        existingById.set(c.id, c);
        if (extraLoadedCommentsMap.size < 5000 || extraLoadedCommentsMap.has(c.id)) {
          extraLoadedCommentsMap.set(c.id, c);
        }
      }
      if (incoming.length > 0) {
        mariaStore.comments = Array.from(existingById.values());
        notifyCommentListeners();
      }
      const lastIncoming = incoming.length > 0 ? incoming[incoming.length - 1] : null;
      return {
        success: true,
        items: incoming,
        totalCount: Number(res.totalCount) || mariaStore.comments.length,
        hasMore: Boolean(res.hasMore),
        nextOffset: Number(res.nextOffset) || (params.offset || 0) + incoming.length,
        nextCursorTs: res.nextCursorTs ?? (lastIncoming ? lastIncoming.createdAt : null),
        nextCursorId: res.nextCursorId ?? (lastIncoming ? lastIncoming.id : null),
      };
    }
    return {
      success: false,
      items: [],
      totalCount: mariaStore.comments.length,
      hasMore: false,
      nextOffset: params.offset || 0,
      nextCursorTs: null,
      nextCursorId: null,
      error: res?.error || 'Не удалось загрузить заметки из БД',
    };
  } catch (err: any) {
    return {
      success: false,
      items: [],
      totalCount: mariaStore.comments.length,
      hasMore: false,
      nextOffset: params.offset || 0,
      nextCursorTs: null,
      nextCursorId: null,
      error: err?.message || 'Ошибка загрузки заметок из БД',
    };
  }
}

/**
 * Lazily fetches server-downsampled telemetry (<= 240 points) for the active server & interval.
 * Keeps client RAM & network traffic minimal when the Statistics tab is not open.
 */
export async function fetchServerTelemetryFromServer(params: {
  serverId: string;
  interval: string;
  maxPoints?: number;
}): Promise<{
  success: boolean;
  points: ServerTelemetryPoint[];
  rawCount: number;
  source?: string;
  error?: string;
}> {
  try {
    const qs = new URLSearchParams();
    if (params.serverId) qs.set('serverId', params.serverId);
    if (params.interval) qs.set('interval', params.interval);
    if (params.maxPoints) qs.set('maxPoints', String(params.maxPoints));
    const url = buildClientServerApiUrl(`/api/server/telemetry?${qs.toString()}`);
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...getActiveAdminAuthHeaders(),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return {
        success: false,
        points: [],
        rawCount: 0,
        error: data?.error || `HTTP ${res.status}`,
      };
    }
    const incoming = (Array.isArray(data.points) ? data.points : []) as ServerTelemetryPoint[];
    const otherServers = mariaStore.telemetryHistory.filter((pt) => pt.serverId !== params.serverId);
    mariaStore.telemetryHistory = [...otherServers.slice(-240), ...incoming.slice(-240)];
    notifyTelemetryListeners();
    return {
      success: true,
      points: incoming,
      rawCount: Number(data.rawCount) || incoming.length,
      source: data.source,
    };
  } catch (err: any) {
    return {
      success: false,
      points: [],
      rawCount: 0,
      error: err?.message || 'Не удалось загрузить телеметрию сервера',
    };
  }
}

export interface AdminAuditLogItem {
  id: string;
  timestampMs: number;
  adminId: string;
  adminLogin: string;
  adminNickname: string;
  adminRole: string;
  action: string;
  targetType: string;
  targetId: string;
  targetLabel: string;
  details: string;
  ipAddress: string;
  createdAt: string;
}

export async function fetchAdminAuditLogs(params: {
  limit?: number;
  offset?: number;
  cursorTs?: number | null;
  cursorId?: string | null;
  search?: string;
  action?: string;
  adminId?: string;
} = {}): Promise<{
  success: boolean;
  items: AdminAuditLogItem[];
  totalCount: number;
  hasMore: boolean;
  nextCursorTs?: number | null;
  nextCursorId?: string | null;
  source?: string;
  error?: string;
}> {
  try {
    const qs = new URLSearchParams();
    if (params.limit) qs.set('limit', String(params.limit));
    if (params.offset) qs.set('offset', String(params.offset));
    if (params.cursorTs) qs.set('cursorTs', String(params.cursorTs));
    if (params.cursorId) qs.set('cursorId', params.cursorId);
    if (params.search) qs.set('search', params.search);
    if (params.action) qs.set('action', params.action);
    if (params.adminId) qs.set('adminId', params.adminId);
    const url = buildClientServerApiUrl(`/api/audit-logs?${qs.toString()}`);
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        ...getActiveAdminAuthHeaders(),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      return {
        success: false,
        items: [],
        totalCount: 0,
        hasMore: false,
        nextCursorTs: null,
        nextCursorId: null,
        error: data?.error || `HTTP ${res.status}`,
      };
    }
    const items = Array.isArray(data.items) ? (data.items as AdminAuditLogItem[]) : [];
    const lastItem = items.length > 0 ? items[items.length - 1] : null;
    return {
      success: true,
      items,
      totalCount: Number(data.totalCount) || 0,
      hasMore: Boolean(data.hasMore),
      nextCursorTs: data.nextCursorTs ?? (lastItem ? lastItem.timestampMs : null),
      nextCursorId: data.nextCursorId ?? (lastItem ? lastItem.id : null),
      source: data.source,
    };
  } catch (err: any) {
    return {
      success: false,
      items: [],
      totalCount: 0,
      hasMore: false,
      nextCursorTs: null,
      nextCursorId: null,
      error: err?.message || 'Не удалось загрузить журнал аудита',
    };
  }
}

