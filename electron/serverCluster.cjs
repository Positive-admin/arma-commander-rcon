/**
 * ARMA COMMANDER SERVER — SINGLE UNIFIED SERVER ENDPOINT REGISTRY
 *
 * Единый основной сервер (Arma-Commander-Server) без резервных серверов:
 * - Все клиенты (Arma-Commander / Portable) и ноды (Arma-Commander-Node) работают напрямую
 *   с единым основным сервером по HTTP API / WebSocket.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { atomicWriteFileSync } = require('./modules/securityUtils.cjs');

function normalizeUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  const withScheme = /^https?:\/\//i.test(s) ? s : `http://${s}`;
  try {
    const parsed = new URL(withScheme);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

function resolveDataDir() {
  return process.env.ARMA_DATA_DIR || process.cwd();
}

function getClusterConfigPath() {
  return path.join(resolveDataDir(), 'server-cluster.json');
}

function getNodeTokensPath() {
  return path.join(resolveDataDir(), '.node-tokens.json');
}

let clusterDeps = {
  getMariaConnection: async () => null,
  getHealthStatus: () => ({}),
  onPrimaryLost: null,
  onPrimaryRestored: null,
  onClusterChanged: null,
};

let clusterConfig = {
  serverId: '',
  role: 'primary',
  name: os.hostname ? os.hostname() : 'Arma-Commander-Server',
  publicUrl: '',
  primaryUrl: '',
  priority: 1,
  clusterSecret: '',
  heartbeatIntervalMs: 10000,
  peerTtlMs: 35000,
};

let clusterRevision = 1;

function detectBestLocalIpv4() {
  try {
    const ifaces = os.networkInterfaces ? os.networkInterfaces() : {};
    let fallback = '';
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name] || []) {
        if (!iface || iface.internal || iface.family !== 'IPv4' || !iface.address) continue;
        if (iface.address.startsWith('169.254.')) continue;
        if (!fallback) fallback = iface.address;
        if (!/^(172\.(1[7-9]|2\d|3[0-1])\.|10\.0\.75\.)/.test(iface.address)) {
          return iface.address;
        }
      }
    }
    if (fallback) return fallback;
  } catch {}
  return '127.0.0.1';
}

function generateServerId() {
  return `srv-${crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(8).toString('hex')}`;
}

function loadClusterStateFromDisk() {
  try {
    const cfgPath = getClusterConfigPath();
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        clusterConfig = {
          ...clusterConfig,
          ...parsed,
          role: 'primary',
          publicUrl: normalizeUrl(parsed.publicUrl || ''),
          primaryUrl: normalizeUrl(parsed.publicUrl || parsed.primaryUrl || ''),
          priority: 1,
        };
      }
    }
  } catch {}

  if (process.env.ARMA_SERVER_NAME) {
    clusterConfig.name = String(process.env.ARMA_SERVER_NAME).trim() || clusterConfig.name;
  }
  if (process.env.ARMA_PUBLIC_URL) {
    clusterConfig.publicUrl = normalizeUrl(process.env.ARMA_PUBLIC_URL);
  }
  clusterConfig.role = 'primary';

  if (!clusterConfig.serverId) {
    clusterConfig.serverId = generateServerId();
    saveClusterConfigToDisk();
  }
}

function saveClusterConfigToDisk() {
  try {
    atomicWriteFileSync(getClusterConfigPath(), JSON.stringify(clusterConfig, null, 2), 'utf8');
  } catch {}
}

function getEffectiveSelfPublicUrl() {
  if (clusterConfig.publicUrl) return clusterConfig.publicUrl;
  try {
    const h = typeof clusterDeps.getHealthStatus === 'function' ? clusterDeps.getHealthStatus() : {};
    const port = Number(h?.listeningPort || h?.configuredPort) || 3000;
    const host = h?.externalIp || h?.localIp || detectBestLocalIpv4();
    return normalizeUrl(`http://${host}:${port}`);
  } catch {
    return `http://${detectBestLocalIpv4()}:3000`;
  }
}

function getClusterPublicSummary() {
  const selfUrl = getEffectiveSelfPublicUrl();
  return {
    serverId: clusterConfig.serverId,
    role: 'primary',
    name: clusterConfig.name,
    publicUrl: selfUrl,
    primaryUrl: selfUrl,
    priority: 1,
    primaryReachable: true,
    activeStandbyPromoted: false,
    lastPrimarySyncAt: Date.now(),
    lastPrimarySyncError: '',
    revision: clusterRevision,
    failoverServers: [],
  };
}

function getClusterConfigForMaster() {
  return {
    success: true,
    config: {
      serverId: clusterConfig.serverId,
      role: 'primary',
      name: clusterConfig.name,
      publicUrl: clusterConfig.publicUrl,
      effectivePublicUrl: getEffectiveSelfPublicUrl(),
      primaryUrl: getEffectiveSelfPublicUrl(),
      priority: 1,
      hasClusterSecret: false,
      heartbeatIntervalMs: clusterConfig.heartbeatIntervalMs,
      peerTtlMs: clusterConfig.peerTtlMs,
    },
    cluster: getClusterPublicSummary(),
  };
}

function readLocalNodeTokens() {
  try {
    const p = getNodeTokensPath();
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(parsed)) {
        return parsed.filter((x) => x && x.nodeId && x.tokenHash).map((x) => ({
          nodeId: String(x.nodeId),
          name: String(x.name || x.nodeId),
          tokenHash: String(x.tokenHash),
          createdBy: x.createdBy ? String(x.createdBy) : 'master',
          createdAt: String(x.createdAt || new Date().toISOString()),
        }));
      }
    }
  } catch {}
  return [];
}

function mergeNodeTokensToDisk(incomingTokens) {
  if (!Array.isArray(incomingTokens) || incomingTokens.length === 0) return;
  try {
    const existing = readLocalNodeTokens();
    const byId = new Map();
    for (const item of existing) {
      byId.set(item.nodeId, item);
    }
    let changed = false;
    for (const item of incomingTokens) {
      if (!item || !item.nodeId || !item.tokenHash) continue;
      const cleanId = String(item.nodeId).trim();
      const prev = byId.get(cleanId);
      if (!prev || prev.tokenHash !== String(item.tokenHash)) {
        byId.set(cleanId, {
          nodeId: cleanId,
          name: String(item.name || prev?.name || cleanId),
          tokenHash: String(item.tokenHash),
          createdBy: String(item.createdBy || prev?.createdBy || 'master'),
          createdAt: String(item.createdAt || prev?.createdAt || new Date().toISOString()),
        });
        changed = true;
      }
    }
    if (changed) {
      atomicWriteFileSync(getNodeTokensPath(), JSON.stringify(Array.from(byId.values()), null, 2), 'utf8');
    }
  } catch {}
}

function getNodeFailoverEndpoints() {
  const summary = getClusterPublicSummary();
  const primaryUrl = normalizeUrl(summary.primaryUrl || summary.publicUrl);
  return {
    primaryUrl,
    failoverUrls: primaryUrl ? [primaryUrl] : [],
    revision: summary.revision || 1,
  };
}

async function registerPeerFromApi() {
  return {
    success: true,
    status: 200,
    message: 'Единый основной сервер (без резервных серверов).',
    cluster: getClusterPublicSummary(),
    nodeTokens: readLocalNodeTokens(),
  };
}

async function removePeerById() {
  return { success: true, removed: false, cluster: getClusterPublicSummary() };
}

async function probePeerNow() {
  return { success: true, online: false, cluster: getClusterPublicSummary() };
}

async function runClusterHeartbeatTick() {
  return;
}

async function updateClusterConfig(patch = {}) {
  clusterConfig = {
    ...clusterConfig,
    role: 'primary',
    name: patch.name !== undefined ? String(patch.name || '').trim() || clusterConfig.name : clusterConfig.name,
    publicUrl: patch.publicUrl !== undefined ? normalizeUrl(patch.publicUrl) : clusterConfig.publicUrl,
    primaryUrl: patch.publicUrl !== undefined ? normalizeUrl(patch.publicUrl) : clusterConfig.primaryUrl,
    priority: 1,
  };
  clusterRevision += 1;
  saveClusterConfigToDisk();
  return getClusterConfigForMaster();
}

function initServerCluster(deps = {}) {
  clusterDeps = {
    ...clusterDeps,
    ...deps,
  };
  loadClusterStateFromDisk();
}

module.exports = {
  initServerCluster,
  getClusterPublicSummary,
  getClusterConfigForMaster,
  getNodeFailoverEndpoints,
  readLocalNodeTokens,
  mergeNodeTokensToDisk,
  updateClusterConfig,
  registerPeerFromApi,
  removePeerById,
  probePeerNow,
  runClusterHeartbeatTick,
};
