'use strict';

/**
 * REALTIME SYNC STATE, BOUNDED LRU CACHE & TELEMETRY DOWNSAMPLING
 * Pure Node.js built-ins — zero external dependencies.
 */

class BoundedLruMap {
  constructor(maxSize = 5000) {
    this.maxSize = Math.max(16, Number(maxSize) || 5000);
    this._map = new Map();
  }

  get size() {
    return this._map.size;
  }

  has(key) {
    return this._map.has(key);
  }

  get(key) {
    if (!this._map.has(key)) return undefined;
    const val = this._map.get(key);
    // Refresh recency (O(1) delete + insert)
    this._map.delete(key);
    this._map.set(key, val);
    return val;
  }

  set(key, value) {
    if (this._map.has(key)) {
      this._map.delete(key);
    } else if (this._map.size >= this.maxSize) {
      const oldestKey = this._map.keys().next().value;
      if (oldestKey !== undefined) {
        this._map.delete(oldestKey);
      }
    }
    this._map.set(key, value);
    return this;
  }

  delete(key) {
    return this._map.delete(key);
  }

  clear() {
    this._map.clear();
  }

  entries() {
    return this._map.entries();
  }
}

const INTERVAL_DURATION_MS = {
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '12h': 12 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  '6m': 180 * 24 * 60 * 60 * 1000,
  '1y': 365 * 24 * 60 * 60 * 1000,
};

function parseTelemetryIntervalMs(intervalStr) {
  const key = String(intervalStr || '24h').trim().toLowerCase();
  if (key === 'all') return null;
  return INTERVAL_DURATION_MS[key] || INTERVAL_DURATION_MS['24h'];
}

/**
 * Downsamples raw time-series telemetry points into at most `maxPoints` time buckets,
 * preserving peak online count, average FPS/latency, uptime ratio, and latest map.
 */
function downsampleTelemetryPoints(points, maxPoints = 240) {
  const list = Array.isArray(points) ? points.filter((p) => p && Number(p.timestamp) > 0) : [];
  const cap = Math.max(12, Math.min(1000, Number(maxPoints) || 240));
  if (list.length <= cap) {
    return [...list].sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
  }

  const sorted = [...list].sort((a, b) => Number(a.timestamp) - Number(b.timestamp));
  const minTs = Number(sorted[0].timestamp);
  const maxTs = Number(sorted[sorted.length - 1].timestamp);
  const span = Math.max(1000, maxTs - minTs);
  const bucketMs = span / cap;

  const buckets = new Map();
  for (const p of sorted) {
    const ts = Number(p.timestamp);
    const idx = Math.min(cap - 1, Math.max(0, Math.floor((ts - minTs) / bucketMs)));
    let b = buckets.get(idx);
    if (!b) {
      b = {
        id: p.id || `ds-${p.serverId || 'srv'}-${ts}`,
        serverId: p.serverId || '',
        timestamp: ts,
        maxPlayersOnline: Number(p.playersOnline) || 0,
        sumPlayersOnline: Number(p.playersOnline) || 0,
        maxPlayers: Number(p.maxPlayers) || 64,
        sumFps: Number(p.serverFps) || 0,
        sumLatency: Number(p.latencyMs) || 0,
        onlineCount: p.isOnline ? 1 : 0,
        count: 1,
        currentMap: p.currentMap || '',
        latestTs: ts,
      };
      buckets.set(idx, b);
    } else {
      const players = Number(p.playersOnline) || 0;
      b.maxPlayersOnline = Math.max(b.maxPlayersOnline, players);
      b.sumPlayersOnline += players;
      b.maxPlayers = Math.max(b.maxPlayers, Number(p.maxPlayers) || 64);
      b.sumFps += Number(p.serverFps) || 0;
      b.sumLatency += Number(p.latencyMs) || 0;
      if (p.isOnline) b.onlineCount += 1;
      b.count += 1;
      if (ts >= b.latestTs) {
        b.latestTs = ts;
        b.timestamp = ts;
        b.id = p.id || b.id;
        if (p.currentMap) b.currentMap = p.currentMap;
      }
    }
  }

  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, b]) => ({
      id: b.id,
      serverId: b.serverId,
      timestamp: b.timestamp,
      playersOnline: b.maxPlayersOnline,
      avgPlayersOnline: Math.round(b.sumPlayersOnline / b.count),
      maxPlayers: b.maxPlayers,
      serverFps: Math.round(b.sumFps / b.count),
      latencyMs: Math.round(b.sumLatency / b.count),
      isOnline: b.onlineCount > 0,
      currentMap: b.currentMap,
      sampleCount: b.count,
    }));
}

class DomainRevisionTracker {
  constructor(domains = ['servers', 'dossiers', 'bans', 'comments', 'chatLogs', 'scheduledTasks', 'adminAccounts', 'telemetryHistory', 'meta']) {
    this.globalRevision = 1;
    this.revisions = {};
    for (const d of domains) {
      this.revisions[d] = 1;
    }
  }

  bump(domain) {
    this.globalRevision += 1;
    if (domain && typeof domain === 'string') {
      this.revisions[domain] = (this.revisions[domain] || 0) + 1;
    }
    return this.globalRevision;
  }

  getSnapshot() {
    return {
      globalRevision: this.globalRevision,
      domains: { ...this.revisions },
    };
  }
}

module.exports = {
  BoundedLruMap,
  parseTelemetryIntervalMs,
  downsampleTelemetryPoints,
  DomainRevisionTracker,
};
