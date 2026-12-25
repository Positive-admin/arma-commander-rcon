// ============================================================================
// DIRECT CLIENT <-> SERVER REAL-TIME EVENT STREAM SERVICE (networkService.ts)
// Strictly Direct Client <-> Server communication (P2P Cascade completely removed):
//   - Primary transport: Direct Server WebSocket (/ws/events)
//   - Fallback transport: Persistent Server-Sent Events (SSE /api/rcon/events-stream)
// ============================================================================

import {
  buildClientServerApiUrl,
  buildClientServerWsUrl,
  failoverToAvailableServer,
  getActiveAdminAuthHeaders,
  getActiveAdminSessionToken,
  ingestServerClusterTopology,
  subscribeActiveAdminAuthContext,
  subscribeClientClusterState,
} from './clientServerConfig.ts';

export interface RconLiveEvent {
  id?: string;
  type:
    | 'chat:message'
    | 'chat_visibility_filter:updated'
    | 'player:connect'
    | 'player:disconnect'
    | 'player:ban'
    | 'server:update'
    | 'server:upnp_updated'
    | 'server:config_updated'
    | 'MOD_UPDATE_ALERT'
    | 'system:ready'
    | string;
  timestamp?: number;
  serverId?: string | number;
  serverName?: string;
  modId?: string;
  modName?: string;
  data?: any;
  meta?: any;
}

async function postToServerDirect<T = any>(
  endpoint: string,
  body: any = {},
  timeoutMs = 3000
): Promise<T | null> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(buildClientServerApiUrl(endpoint), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let activeWsOpenCount = 0;
let activeSseOpenCount = 0;
let primaryLiveStreamRefCount = 0;
const sharedLiveEventListeners = new Set<(event: RconLiveEvent) => void>();

/**
 * Returns true if a direct real-time WebSocket or SSE event stream is currently connected.
 */
export function isRealtimeStreamConnected(): boolean {
  return activeWsOpenCount > 0 || activeSseOpenCount > 0;
}

/**
 * Subscribes a hook or module to the shared WebSocket/SSE live event bus
 * without opening redundant WebSocket connections when subscribeToLiveEvents is already active.
 */
export function subscribeToSharedLiveEvents(
  listener: (event: RconLiveEvent) => void
): () => void {
  sharedLiveEventListeners.add(listener);
  let fallbackUnsub: (() => void) | null = null;
  if (primaryLiveStreamRefCount === 0) {
    fallbackUnsub = subscribeToLiveEvents(() => {
      // Event dispatch to sharedLiveEventListeners happens inside subscribeToLiveEvents
    });
  }
  return () => {
    sharedLiveEventListeners.delete(listener);
    if (fallbackUnsub) {
      fallbackUnsub();
      fallbackUnsub = null;
    }
  };
}

/**
 * Subscribes directly to the Server real-time event stream via WebSocket (/ws/events)
 * with automatic fallback to persistent Server-Sent Events (SSE /api/rcon/events-stream).
 */
export function subscribeToLiveEvents(
  callback: (event: RconLiveEvent) => void
): () => void {
  primaryLiveStreamRefCount += 1;
  let active = true;
  const activeWsSockets: WebSocket[] = [];
  const activeEventSources: EventSource[] = [];
  let pingTimer: any = null;
  let reconnectTimer: any = null;
  let sseReconnectTimer: any = null;
  let backoffMs = 1000;
  const recentSeenIds = new Set<string>();

  const recomputeConnectionCounters = () => {
    activeWsOpenCount = activeWsSockets.filter(s => s && s.readyState === WebSocket.OPEN).length;
    activeSseOpenCount = activeEventSources.filter(es => es && es.readyState === EventSource.OPEN).length;
  };

  const handleIncomingEvent = (event: RconLiveEvent) => {
    if (!active || !event || !event.type) return;
    if (event.id) {
      if (recentSeenIds.has(event.id)) return;
      recentSeenIds.add(event.id);
      if (recentSeenIds.size > 600) {
        const arr = Array.from(recentSeenIds);
        recentSeenIds.clear();
        arr.slice(-300).forEach(id => recentSeenIds.add(id));
      }
    }
    try {
      callback(event);
    } catch (err) {
      console.error('[LiveEvents] Error executing event callback:', err);
    }
    sharedLiveEventListeners.forEach(listener => {
      try {
        listener(event);
      } catch (err) {
        console.error('[LiveEvents] Error executing shared listener:', err);
      }
    });
  };

  const closeAllWs = () => {
    while (activeWsSockets.length > 0) {
      const s = activeWsSockets.pop();
      try {
        s?.close();
      } catch {}
    }
    recomputeConnectionCounters();
  };

  const closeAllSse = () => {
    while (activeEventSources.length > 0) {
      const es = activeEventSources.pop();
      try {
        es?.close();
      } catch {}
    }
    recomputeConnectionCounters();
  };

  let wsFailureCount = 0;
  let lastConnectedWsUrl = '';

  const buildAuthedWsUrl = () => {
    const base = buildClientServerWsUrl('/ws/events');
    const token = getActiveAdminSessionToken();
    if (!token) return base;
    return `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
  };

  const buildAuthedSseUrl = () => {
    const base = buildClientServerApiUrl('/api/rcon/events-stream');
    const token = getActiveAdminSessionToken();
    if (!token) return base;
    return `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
  };

  const connectWs = () => {
    if (!active) return;
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') {
      initSseFallback();
      return;
    }

    closeAllWs();
    const wsUrl = buildAuthedWsUrl();
    lastConnectedWsUrl = buildClientServerWsUrl('/ws/events');

    try {
      const sock = new WebSocket(wsUrl);
      activeWsSockets.push(sock);

      sock.onopen = () => {
        backoffMs = 1000;
        wsFailureCount = 0;
        const token = getActiveAdminSessionToken();
        if (token) {
          try {
            sock.send(JSON.stringify({ type: 'AUTH', token }));
          } catch {}
        }
        // Close redundant SSE fallback when primary WebSocket is active
        closeAllSse();
        clearTimeout(sseReconnectTimer);
        recomputeConnectionCounters();
      };

      sock.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed && typeof parsed === 'object') {
            if (parsed.type === 'PONG' || parsed.type === 'AUTH_ACK') return;
            if (parsed.type === 'server:cluster_updated' && parsed.data?.cluster) {
              ingestServerClusterTopology(parsed.data.cluster);
            }
            handleIncomingEvent(parsed);
          }
        } catch {}
      };

      sock.onerror = () => {
        recomputeConnectionCounters();
        initSseFallback();
      };

      sock.onclose = () => {
        recomputeConnectionCounters();
        if (!active) return;
        const anyOpen = activeWsSockets.some(
          s => s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING
        );
        if (!anyOpen) {
          wsFailureCount += 1;
          if (wsFailureCount >= 2) {
            failoverToAvailableServer('Потеряно WebSocket-соединение с сервером').catch(() => {});
          }
          initSseFallback();
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            backoffMs = Math.min(backoffMs * 1.5, 10000);
            connectWs();
          }, backoffMs);
        }
      };
    } catch {
      initSseFallback();
    }

    clearInterval(pingTimer);
    pingTimer = setInterval(() => {
      for (const s of activeWsSockets) {
        try {
          if (s && s.readyState === WebSocket.OPEN) {
            s.send(JSON.stringify({ type: 'PING', timestamp: Date.now() }));
          }
        } catch {}
      }
    }, 20000);
  };

  const eventTypes = [
    'chat:message',
    'chat:mutation',
    'chat_visibility_filter:updated',
    'player:connect',
    'player:disconnect',
    'player:ban',
    'player:kick',
    'server:update',
    'server:players_updated',
    'server:mutation',
    'server:upnp_updated',
    'server:config_updated',
    'comment:mutation',
    'ban:mutation',
    'dossier:mutation',
    'task:mutation',
    'admin:mutation',
    'MOD_UPDATE_ALERT',
    'admin_chat:message',
    'server:status_changed',
    'system:ready',
  ];

  const initSseFallback = () => {
    if (!active) return;
    if (activeWsSockets.some(s => s && s.readyState === WebSocket.OPEN)) return;
    if (typeof window === 'undefined' || typeof EventSource === 'undefined') return;
    const anyOpenSse = activeEventSources.some(es => es.readyState !== EventSource.CLOSED);
    if (anyOpenSse) return;

    closeAllSse();
    const sseUrl = buildAuthedSseUrl();

    try {
      const es = new EventSource(sseUrl);
      activeEventSources.push(es);

      es.onopen = () => {
        recomputeConnectionCounters();
      };

      es.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed && typeof parsed === 'object') {
            handleIncomingEvent(parsed);
          }
        } catch {}
      };

      eventTypes.forEach(t => {
        es.addEventListener(t, (ev: any) => {
          try {
            const parsed = JSON.parse(ev.data);
            if (parsed && typeof parsed === 'object') {
              handleIncomingEvent(parsed);
            }
          } catch {}
        });
      });

      es.onerror = () => {
        recomputeConnectionCounters();
        if (es.readyState === EventSource.CLOSED) {
          try {
            es.close();
          } catch {}
          recomputeConnectionCounters();
          const stillOpen = activeEventSources.some(item => item.readyState !== EventSource.CLOSED);
          if (!stillOpen && active && !activeWsSockets.some(s => s.readyState === WebSocket.OPEN)) {
            clearTimeout(sseReconnectTimer);
            sseReconnectTimer = setTimeout(() => {
              initSseFallback();
            }, 4000);
          }
        }
      };
    } catch {}
  };

  connectWs();

  const unsubCluster = subscribeClientClusterState(() => {
    if (!active) return;
    const expectedWsUrl = buildClientServerWsUrl('/ws/events');
    if (expectedWsUrl && expectedWsUrl !== lastConnectedWsUrl) {
      wsFailureCount = 0;
      backoffMs = 1000;
      closeAllSse();
      connectWs();
    }
  });

  const unsubAuth = subscribeActiveAdminAuthContext(() => {
    if (!active) return;
    const token = getActiveAdminSessionToken();
    let updatedOpenWs = false;
    for (const s of activeWsSockets) {
      try {
        if (s && s.readyState === WebSocket.OPEN) {
          s.send(JSON.stringify({ type: 'AUTH', token }));
          updatedOpenWs = true;
        }
      } catch {}
    }
    if (!updatedOpenWs && token) {
      wsFailureCount = 0;
      backoffMs = 1000;
      closeAllSse();
      connectWs();
    } else if (!updatedOpenWs && activeEventSources.length > 0) {
      closeAllSse();
      initSseFallback();
    }
  });

  return () => {
    active = false;
    primaryLiveStreamRefCount = Math.max(0, primaryLiveStreamRefCount - 1);
    unsubCluster();
    unsubAuth();
    clearInterval(pingTimer);
    clearTimeout(reconnectTimer);
    clearTimeout(sseReconnectTimer);
    closeAllWs();
    closeAllSse();
    activeWsOpenCount = 0;
    activeSseOpenCount = 0;
  };
}

/**
 * Pushes an event directly from Client to Server for broadcast to connected admin clients
 */
export async function broadcastLiveEvent(type: string, data: any, meta?: any): Promise<void> {
  try {
    await postToServerDirect('/api/rcon/broadcast-event', { type, data, meta }, 2500);
  } catch {}
}
