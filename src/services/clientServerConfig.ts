// Strict Client-Server Isolation & Server Endpoint Configuration
// In the Client variant, direct SQL (MariaDB/MySQL) and direct UDP RCON connections
// are physically forbidden. All calls MUST pass exclusively through the configured Server.
// Client persists ONLY user UI/connection preferences (such as Save Server Address toggle);
// operational server data is held solely in RAM for the active session.

const SERVER_URL_STORAGE_KEY = 'arma_commander_server_endpoint_v1';
const SAVE_SERVER_ADDRESS_PREF_KEY = 'arma_pref_save_server_address_v1';

// Active server URL for current Client session in RAM (not persisted unless saveServerAddress is ON)
let sessionServerBaseUrl: string | null = null;

const ADMIN_AUTH_STORAGE_KEY = 'arma_active_admin_auth_v1';

function loadPersistedAdminAuthContext(): { id: string; login: string; sessionToken: string } {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(ADMIN_AUTH_STORAGE_KEY);
    }
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const raw = window.sessionStorage.getItem(ADMIN_AUTH_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          return {
            id: String(parsed.id || '').trim(),
            login: String(parsed.login || '').trim(),
            sessionToken: String(parsed.sessionToken || '').trim(),
          };
        }
      }
    }
  } catch {}
  return { id: '', login: '', sessionToken: '' };
}

let activeAdminAuthContext: { id: string; login: string; sessionToken: string } = loadPersistedAdminAuthContext();
const adminAuthContextListeners = new Set<() => void>();

export function subscribeActiveAdminAuthContext(listener: () => void): () => void {
  adminAuthContextListeners.add(listener);
  return () => {
    adminAuthContextListeners.delete(listener);
  };
}

export function setActiveAdminAuthContext(
  admin: { id?: string | null; login?: string | null; sessionToken?: string | null } | null
): void {
  const prevId = activeAdminAuthContext.id;
  const prevToken = activeAdminAuthContext.sessionToken;
  if (!admin) {
    activeAdminAuthContext = { id: '', login: '', sessionToken: '' };
  } else {
    const nextId = String(admin.id || '').trim();
    const nextLogin = String(admin.login || '').trim();
    const nextToken =
      admin.sessionToken !== undefined
        ? String(admin.sessionToken || '').trim()
        : nextId && nextId === activeAdminAuthContext.id
          ? activeAdminAuthContext.sessionToken
          : '';
    activeAdminAuthContext = {
      id: nextId,
      login: nextLogin,
      sessionToken: nextToken,
    };
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(ADMIN_AUTH_STORAGE_KEY);
    }
    if (typeof window !== 'undefined' && window.sessionStorage) {
      if (activeAdminAuthContext.id || activeAdminAuthContext.login || activeAdminAuthContext.sessionToken) {
        window.sessionStorage.setItem(ADMIN_AUTH_STORAGE_KEY, JSON.stringify(activeAdminAuthContext));
      } else {
        window.sessionStorage.removeItem(ADMIN_AUTH_STORAGE_KEY);
      }
    }
  } catch {}
  if (prevId !== activeAdminAuthContext.id || prevToken !== activeAdminAuthContext.sessionToken) {
    adminAuthContextListeners.forEach(cb => {
      try {
        cb();
      } catch {}
    });
  }
}

export function getActiveAdminSessionToken(): string {
  return activeAdminAuthContext.sessionToken || '';
}

export function getActiveAdminAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  if (activeAdminAuthContext.id) {
    try {
      headers['X-Arma-Admin-Id'] = encodeURIComponent(activeAdminAuthContext.id);
    } catch {
      headers['X-Arma-Admin-Id'] = String(activeAdminAuthContext.id).replace(/[^\x20-\x7E]/g, '');
    }
  }
  if (activeAdminAuthContext.login) {
    try {
      headers['X-Admin-Login'] = encodeURIComponent(activeAdminAuthContext.login);
    } catch {
      headers['X-Admin-Login'] = String(activeAdminAuthContext.login).replace(/[^\x20-\x7E]/g, '');
    }
  }
  if (activeAdminAuthContext.sessionToken) {
    headers['X-Admin-Token'] = activeAdminAuthContext.sessionToken;
    headers['Authorization'] = `Bearer ${activeAdminAuthContext.sessionToken}`;
  }
  return headers;
}

import type { ServerUpnpStatus } from '../types/arma.ts';

export interface ClusterFailoverServer {
  id: string;
  name: string;
  url: string;
  role: 'primary' | 'standby';
  priority: number;
  source?: 'api' | 'manual';
  status: 'online' | 'offline';
  lastHeartbeatAt?: number;
  latencyMs?: number;
  metrics?: {
    uptimeSec?: number;
    sqlConnected?: boolean;
    serverCount?: number;
    rconActiveSessions?: number;
  };
}

export interface ClientServerClusterSummary {
  serverId?: string;
  role: 'primary' | 'standby';
  name?: string;
  publicUrl?: string;
  primaryUrl?: string;
  priority?: number;
  primaryReachable?: boolean;
  activeStandbyPromoted?: boolean;
  revision?: number;
  failoverServers?: ClusterFailoverServer[];
}

export interface ClientClusterState {
  primaryUrl: string;
  activeUrl: string;
  activeRole: 'primary' | 'standby';
  activeName: string;
  failoverServers: ClusterFailoverServer[];
  isFailoverActive: boolean;
  autoFailbackToPrimary: boolean;
  lastFailoverAt?: number;
  lastFailoverReason?: string;
}

export interface ServerConnectionHealth {
  reachable: boolean;
  serverUrl: string;
  mode?: 'server';
  listeningPort?: number;
  configuredPort?: number;
  localIp?: string;
  externalIp?: string;
  sqlConnected?: boolean;
  sqlNodeLabel?: string;
  serverCount?: number;
  rconActiveSessions?: number;
  activeWsClients?: number;
  activeSseClients?: number;
  upnp?: ServerUpnpStatus;
  haLeader?: {
    isLeader: boolean;
    role: string;
    selfInstanceId: string;
    selfHost: string;
    activeLeaderId: string;
    activeLeaderHost: string;
    leaseTtlSec: number;
    lastCheckedAt: string;
  };
  cluster?: ClientServerClusterSummary;
  uptimeSec?: number;
  memoryRssMb?: number;
  latencyMs?: number;
  error?: string;
  natLoopbackBypassed?: boolean;
  requestedExternalUrl?: string;
  checkedAt: number;
}

export const CLIENT_ISOLATION_ENFORCED = true;

const CLUSTER_POOL_STORAGE_KEY = 'arma_commander_cluster_pool_v1';
const AUTO_FAILBACK_STORAGE_KEY = 'arma_commander_auto_failback_v1';

const clusterListeners = new Set<(state: ClientClusterState) => void>();

function loadPersistedClusterPool(): {
  primaryUrl: string;
  failoverServers: ClusterFailoverServer[];
  autoFailbackToPrimary: boolean;
} {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(CLUSTER_POOL_STORAGE_KEY);
      window.localStorage.removeItem(AUTO_FAILBACK_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
  return { primaryUrl: '', failoverServers: [], autoFailbackToPrimary: true };
}

const initialPersistedPool = loadPersistedClusterPool();

const clientClusterState: ClientClusterState = {
  primaryUrl: initialPersistedPool.primaryUrl,
  activeUrl: '',
  activeRole: 'primary',
  activeName: 'Основной сервер',
  failoverServers: [],
  isFailoverActive: false,
  autoFailbackToPrimary: true,
};

function persistClusterPool(): void {
  // Single primary server mode — no standby pool persisted
}

function emitClusterStateChange(): void {
  const snapshot: ClientClusterState = {
    ...clientClusterState,
    failoverServers: clientClusterState.failoverServers.map((s) => ({ ...s })),
  };
  clusterListeners.forEach((cb) => {
    try {
      cb(snapshot);
    } catch {}
  });
}

export function getClientClusterState(): ClientClusterState {
  return {
    ...clientClusterState,
    activeUrl: clientClusterState.activeUrl || getClientServerBaseUrl(),
    failoverServers: clientClusterState.failoverServers.map((s) => ({ ...s })),
  };
}

export function subscribeClientClusterState(
  listener: (state: ClientClusterState) => void
): () => void {
  clusterListeners.add(listener);
  try {
    listener(getClientClusterState());
  } catch {}
  return () => {
    clusterListeners.delete(listener);
  };
}

export function setAutoFailbackToPrimary(enabled: boolean): void {
  clientClusterState.autoFailbackToPrimary = Boolean(enabled);
  emitClusterStateChange();
}

export function ingestServerClusterTopology(
  cluster: ClientServerClusterSummary | undefined | null,
  respondedFromUrl?: string
): void {
  if (!cluster || typeof cluster !== 'object') return;
  const currentBase =
    respondedFromUrl !== undefined
      ? normalizeServerBaseUrl(respondedFromUrl) || respondedFromUrl
      : getClientServerBaseUrl();
  const originResolved =
    currentBase || (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:3000');

  clientClusterState.primaryUrl = normalizeServerBaseUrl(originResolved) || originResolved;
  clientClusterState.activeUrl = currentBase || getClientServerBaseUrl();
  clientClusterState.activeRole = 'primary';
  clientClusterState.activeName = String(cluster.name || 'Основной сервер');
  clientClusterState.isFailoverActive = false;
  clientClusterState.failoverServers = [];

  emitClusterStateChange();
}

export function normalizeServerBaseUrl(rawUrl: string | undefined | null): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  const hasExplicitScheme = /^https?:\/\//i.test(trimmed);
  let candidate = trimmed.replace(/\/+$/, '');
  if (!hasExplicitScheme) {
    candidate = `http://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    const isBareIpOrLocalhost =
      parsed.hostname === 'localhost' ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(parsed.hostname);
    // When user types a direct IP like "203.0.113.10" without a port, default to central Server port 3000
    if (!parsed.port && parsed.protocol === 'http:' && isBareIpOrLocalhost) {
      parsed.port = '3000';
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

export function loadSaveServerAddressPreference(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    return window.localStorage.getItem(SAVE_SERVER_ADDRESS_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

export function saveSaveServerAddressPreference(enabled: boolean, currentInputAddress?: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SAVE_SERVER_ADDRESS_PREF_KEY, enabled ? '1' : '0');
    if (enabled) {
      const toPersist = normalizeServerBaseUrl(currentInputAddress || sessionServerBaseUrl || '');
      if (toPersist) {
        window.localStorage.setItem(SERVER_URL_STORAGE_KEY, toPersist);
      }
    } else {
      window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function getSavedServerAddressForInput(): string {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return sessionServerBaseUrl || '';
    }
    if (!loadSaveServerAddressPreference()) {
      // Ensure any stale saved server address is wiped when preference is OFF
      window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
      return sessionServerBaseUrl || '';
    }
    const saved = window.localStorage.getItem(SERVER_URL_STORAGE_KEY);
    return saved ? normalizeServerBaseUrl(saved) || saved.trim() : sessionServerBaseUrl || '';
  } catch {
    return sessionServerBaseUrl || '';
  }
}

export function clearSavedServerAddress(): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

export function clearSessionServerBaseUrl(): void {
  sessionServerBaseUrl = null;
}

export function getDefaultClientServerBaseUrl(): string {
  if (typeof window === 'undefined') {
    return 'http://127.0.0.1:3000';
  }
  const isFile = window.location.protocol === 'file:';
  // Web SPA served from the Arma Commander Server uses same-origin ''
  if (!isFile && (window.location.protocol === 'http:' || window.location.protocol === 'https:')) {
    return '';
  }
  // Standalone Electron desktop Client defaults to central server port 3000
  return 'http://127.0.0.1:3000';
}

export function getClientServerBaseUrl(): string {
  if (sessionServerBaseUrl) {
    return sessionServerBaseUrl;
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage && loadSaveServerAddressPreference()) {
      const saved = window.localStorage.getItem(SERVER_URL_STORAGE_KEY);
      if (saved && saved.trim()) {
        const normalized = normalizeServerBaseUrl(saved);
        if (normalized) return normalized;
      }
    }
  } catch {
    // ignore storage errors
  }
  return getDefaultClientServerBaseUrl();
}

export function setClientServerBaseUrl(
  nextUrl: string,
  options?: { persist?: boolean }
): string {
  const trimmed = String(nextUrl || '').trim();
  const shouldPersist =
    options?.persist !== undefined ? options.persist : loadSaveServerAddressPreference();

  if (!trimmed) {
    sessionServerBaseUrl = null;
    if (!shouldPersist) {
      clearSavedServerAddress();
    }
    return getDefaultClientServerBaseUrl();
  }

  const normalized = normalizeServerBaseUrl(trimmed);
  sessionServerBaseUrl = normalized || null;

  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (shouldPersist && normalized) {
        window.localStorage.setItem(SERVER_URL_STORAGE_KEY, normalized);
      } else if (!shouldPersist) {
        window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
      }
    }
  } catch {
    // ignore storage errors
  }
  return normalized || getDefaultClientServerBaseUrl();
}

export function buildClientServerApiUrl(apiPath: string): string {
  const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  const base = getClientServerBaseUrl();
  if (!base) return cleanPath;
  return `${base}${cleanPath}`;
}

export function buildClientServerWsUrl(wsPath = '/ws/events'): string {
  const cleanPath = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  const base = getClientServerBaseUrl();
  if (!base) {
    if (typeof window === 'undefined') return `ws://127.0.0.1:3000${cleanPath}`;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${cleanPath}`;
  }
  const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
  return `${wsBase}${cleanPath}`;
}

export async function probeServerConnection(
  timeoutMs = 5000,
  overrideAddress?: string
): Promise<ServerConnectionHealth> {
  const overrideBase = overrideAddress !== undefined ? normalizeServerBaseUrl(overrideAddress) : null;
  const base = overrideBase !== null ? overrideBase : getClientServerBaseUrl();
  const displayUrl =
    base || (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:3000');
  const url = base ? `${base}/api/server/status` : buildClientServerApiUrl('/api/server/status');

  const startedAt = Date.now();
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return {
        reachable: false,
        serverUrl: displayUrl,
        latencyMs,
        error: `Сервер вернул HTTP ${res.status}`,
        checkedAt: Date.now(),
      };
    }
    const data = await res.json();
    if (data?.cluster) {
      ingestServerClusterTopology(data.cluster, base || displayUrl);
    } else if (base || displayUrl) {
      clientClusterState.activeUrl = base || getClientServerBaseUrl();
      if (!clientClusterState.primaryUrl) {
        clientClusterState.primaryUrl = normalizeServerBaseUrl(displayUrl) || displayUrl;
      }
      persistClusterPool();
    }
    return {
      reachable: Boolean(data?.ok !== false),
      serverUrl: displayUrl,
      mode: 'server',
      listeningPort: typeof data?.listeningPort === 'number' ? data.listeningPort : undefined,
      configuredPort: typeof data?.configuredPort === 'number' ? data.configuredPort : undefined,
      localIp: typeof data?.localIp === 'string' ? data.localIp : undefined,
      externalIp: typeof data?.externalIp === 'string' ? data.externalIp : undefined,
      sqlConnected: Boolean(data?.sqlConnected),
      sqlNodeLabel: data?.sqlNodeLabel || '',
      serverCount: typeof data?.serverCount === 'number' ? data.serverCount : undefined,
      rconActiveSessions:
        typeof data?.rconActiveSessions === 'number' ? data.rconActiveSessions : undefined,
      activeWsClients:
        typeof data?.activeWsClients === 'number' ? data.activeWsClients : undefined,
      activeSseClients:
        typeof data?.activeSseClients === 'number' ? data.activeSseClients : undefined,
      upnp: data?.upnp || undefined,
      haLeader: data?.haLeader || undefined,
      cluster: data?.cluster || undefined,
      uptimeSec: typeof data?.uptimeSec === 'number' ? data.uptimeSec : undefined,
      memoryRssMb: typeof data?.memoryRssMb === 'number' ? data.memoryRssMb : undefined,
      latencyMs,
      checkedAt: Date.now(),
    };
  } catch (err: any) {
    // If running inside the Server host process itself and connecting to its own external IP failed
    // (common when router lacks NAT Loopback / Hairpin NAT), check local 127.0.0.1:<serverPort> bridge.
    try {
      const electronApi = typeof window !== 'undefined' ? (window as any)?.electronAPI : null;
      if (electronApi && typeof electronApi.getAppMode === 'function') {
        const appMode = await electronApi.getAppMode();
        if (appMode && appMode.mode === 'server') {
          if (appMode.bindError) {
            return {
              reachable: false,
              serverUrl: displayUrl,
              latencyMs: Date.now() - startedAt,
              error: appMode.bindError,
              checkedAt: Date.now(),
            };
          }
          const localPort = Number(appMode.serverPort) || 3000;
          const localBase = `http://127.0.0.1:${localPort}`;
          const isAlreadyLocal =
            displayUrl.includes('127.0.0.1') || displayUrl.includes('localhost');
          if (!isAlreadyLocal) {
            const localRes = await fetch(`${localBase}/api/server/status`, {
              method: 'GET',
              headers: { Accept: 'application/json' },
            });
            if (localRes.ok) {
              const localData = await localRes.json();
              setClientServerBaseUrl(localBase, { persist: false });
              if (localData?.cluster) {
                ingestServerClusterTopology(localData.cluster, localBase);
              }
              return {
                reachable: Boolean(localData?.ok !== false),
                serverUrl: localBase,
                requestedExternalUrl: displayUrl,
                natLoopbackBypassed: true,
                mode: 'server',
                listeningPort:
                  typeof localData?.listeningPort === 'number'
                    ? localData.listeningPort
                    : localPort,
                configuredPort:
                  typeof localData?.configuredPort === 'number'
                    ? localData.configuredPort
                    : undefined,
                localIp: typeof localData?.localIp === 'string' ? localData.localIp : undefined,
                externalIp:
                  typeof localData?.externalIp === 'string' ? localData.externalIp : undefined,
                sqlConnected: Boolean(localData?.sqlConnected),
                sqlNodeLabel: localData?.sqlNodeLabel || '',
                serverCount:
                  typeof localData?.serverCount === 'number' ? localData.serverCount : undefined,
                rconActiveSessions:
                  typeof localData?.rconActiveSessions === 'number'
                    ? localData.rconActiveSessions
                    : undefined,
                activeWsClients:
                  typeof localData?.activeWsClients === 'number'
                    ? localData.activeWsClients
                    : undefined,
                activeSseClients:
                  typeof localData?.activeSseClients === 'number'
                    ? localData.activeSseClients
                    : undefined,
                upnp: localData?.upnp || undefined,
                haLeader: localData?.haLeader || undefined,
                cluster: localData?.cluster || undefined,
                uptimeSec:
                  typeof localData?.uptimeSec === 'number' ? localData.uptimeSec : undefined,
                memoryRssMb:
                  typeof localData?.memoryRssMb === 'number' ? localData.memoryRssMb : undefined,
                latencyMs: Date.now() - startedAt,
                checkedAt: Date.now(),
              };
            }
          }
        }
      }
    } catch {
      // ignore fallback check errors
    }

    return {
      reachable: false,
      serverUrl: displayUrl,
      latencyMs: Date.now() - startedAt,
      error:
        err?.name === 'AbortError'
          ? `Таймаут подключения к серверу (${timeoutMs} мс)`
          : err?.message || 'Сервер недоступен',
      checkedAt: Date.now(),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let inFlightFailoverPromise: Promise<{
  switched: boolean;
  newBaseUrl?: string;
  serverName?: string;
  isPrimary?: boolean;
}> | null = null;
let lastFailoverAttemptAt = 0;

function getCurrentNormalizedEndpoint(): string {
  const raw = getClientServerBaseUrl();
  if (raw) return normalizeServerBaseUrl(raw) || raw;
  if (typeof window !== 'undefined' && (window.location.protocol === 'http:' || window.location.protocol === 'https:')) {
    return normalizeServerBaseUrl(window.location.origin) || window.location.origin;
  }
  return 'http://127.0.0.1:3000';
}

async function quickProbeStatusUrl(baseUrl: string, timeoutMs = 2500): Promise<{ ok: boolean; data?: any; latencyMs: number }> {
  const started = Date.now();
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${baseUrl}/api/server/status`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) return { ok: false, latencyMs: Date.now() - started };
    const data = await res.json();
    return {
      ok: Boolean(data && data.ok !== false),
      data,
      latencyMs: Date.now() - started,
    };
  } catch {
    return { ok: false, latencyMs: Date.now() - started };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function switchActiveClusterServer(
  targetUrl: string,
  options?: { reason?: string; isManual?: boolean; persist?: boolean }
): Promise<{ switched: boolean; health: ServerConnectionHealth }> {
  const normalized = normalizeServerBaseUrl(targetUrl);
  if (!normalized) {
    return {
      switched: false,
      health: {
        reachable: false,
        serverUrl: targetUrl,
        error: 'Некорректный URL сервера',
        checkedAt: Date.now(),
      },
    };
  }
  const health = await probeServerConnection(3500, normalized);
  if (!health.reachable) {
    return { switched: false, health };
  }

  const isPrimaryTarget =
    Boolean(clientClusterState.primaryUrl) &&
    normalizeServerBaseUrl(clientClusterState.primaryUrl) === normalized;

  // For temporary failover, keep sessionServerBaseUrl updated without overwriting saved primary URL in localStorage
  setClientServerBaseUrl(normalized, { persist: options?.isManual ? Boolean(options.persist) : false });
  clientClusterState.activeUrl = normalized;
  clientClusterState.activeRole = isPrimaryTarget || health.cluster?.role === 'primary' ? 'primary' : 'standby';
  clientClusterState.activeName = String(
    health.cluster?.name || (clientClusterState.activeRole === 'primary' ? 'Основной сервер' : 'Резервный сервер')
  );
  clientClusterState.isFailoverActive = !isPrimaryTarget && clientClusterState.activeRole === 'standby';
  clientClusterState.lastFailoverAt = Date.now();
  clientClusterState.lastFailoverReason = options?.reason || (options?.isManual ? 'Ручное переключение' : 'Автопереключение');

  if (health.cluster) {
    ingestServerClusterTopology(health.cluster, normalized);
  } else {
    emitClusterStateChange();
  }

  return { switched: true, health };
}

/**
 * Single-flight automatic failover across known backup servers (and back to Primary if needed).
 */
export async function failoverToAvailableServer(_reason = 'Основной сервер недоступен'): Promise<{
  switched: boolean;
  newBaseUrl?: string;
  serverName?: string;
  isPrimary?: boolean;
}> {
  void inFlightFailoverPromise;
  void lastFailoverAttemptAt;
  void getCurrentNormalizedEndpoint;
  void quickProbeStatusUrl;
  return { switched: false };
}

const primaryRecoveryTimer: any = null;
export { primaryRecoveryTimer };

export async function registerServerEndpointWithPrimary(
  primaryBaseUrl: string,
  payload: {
    id?: string;
    name?: string;
    url: string;
    port?: number;
    role?: 'standby' | 'primary';
    priority?: number;
    clusterSecret?: string;
    fromHeartbeat?: boolean;
    fromRconBot?: boolean;
    botAdminId?: string;
    metrics?: Record<string, any>;
  }
): Promise<{
  success: boolean;
  peer?: ClusterFailoverServer;
  cluster?: ClientServerClusterSummary;
  error?: string;
}> {
  const cleanPrimary = normalizeServerBaseUrl(primaryBaseUrl);
  const cleanSelfUrl = normalizeServerBaseUrl(payload.url);
  if (!cleanPrimary || !cleanSelfUrl) {
    return { success: false, error: 'Некорректный URL основного или резервного сервера' };
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 4500) : null;
  try {
    const res = await fetch(`${cleanPrimary}/api/server/cluster/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...getActiveAdminAuthHeaders(),
      },
      body: JSON.stringify({
        ...payload,
        url: cleanSelfUrl,
        fromHeartbeat: payload.fromHeartbeat !== false,
      }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.success !== false) {
      if (data?.cluster) {
        ingestServerClusterTopology(data.cluster, cleanPrimary);
      }
      return {
        success: true,
        peer: data?.peer,
        cluster: data?.cluster,
      };
    }
    return {
      success: false,
      error: data?.error || data?.message || `HTTP ${res.status}`,
    };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Ошибка регистрации резервного сервера на Primary',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
