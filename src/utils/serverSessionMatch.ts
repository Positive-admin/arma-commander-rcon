/**
 * STRICT SERVER-TO-SESSION & EVENT MATCHING UTILITIES
 *
 * Prevents cross-server player list leakage when multiple game servers share
 * the same IP address (different game/RCON ports) and/or when RCON ports are
 * masked (`0`) on thin clients.
 */

export interface MinimalServerIdentity {
  id: string;
  name?: string;
}

export interface PeekedRconSessionSummary {
  key?: string;
  serverId?: string;
  serverName?: string;
  ip?: string;
  rconPort?: number;
}

/**
 * Finds the exact server for an incoming realtime event (`server:players_updated`,
 * `player:connect`, `player:disconnect`, `player:kick`, join/leave chat log).
 * NEVER falls back to the currently selected server — returning `null` is strictly
 * safer than injecting another server's players into the active table.
 */
export function findStrictTargetServerForEvent<T extends MinimalServerIdentity>(
  servers: T[],
  eventServerId?: string | null,
  eventServerName?: string | null
): T | null {
  if (!Array.isArray(servers) || servers.length === 0) return null;
  const cleanId = String(eventServerId || '').trim();
  if (cleanId) {
    const byId = servers.find((s) => s && String(s.id || '').trim() === cleanId);
    if (byId) return byId;
    // If an explicit serverId was provided and doesn't match any server, DO NOT guess by name
    // unless a unique exact name match exists AND doesn't conflict with another id.
    return null;
  }
  const cleanName = String(eventServerName || '').trim();
  if (cleanName) {
    const byName = servers.filter((s) => s && String(s.name || '').trim() === cleanName);
    if (byName.length === 1) return byName[0];
  }
  return null;
}

/**
 * Matches a single `peekRconLiveEvents` session summary to a specific server `srv`.
 * Rules:
 *   1. Exact `s.serverId === srv.id` ALWAYS wins (first pass across all sessions).
 *   2. If a session carries a non-empty `s.serverId` belonging to a DIFFERENT server,
 *      it is STRICTLY REJECTED (never matched by IP or port).
 *   3. Exact `ip + rconPort` match is allowed ONLY when BOTH `plainRconPort > 0`
 *      AND `Number(s.rconPort) > 0` and they are equal.
 *   4. Matching solely by `ip` (when `rconPort` is masked `0`) is FORBIDDEN whenever
 *      multiple servers exist, preventing shared-IP servers from overwriting each other.
 */
export function findStrictRconSessionForServer<S extends PeekedRconSessionSummary>(
  sessions: S[] | undefined | null,
  srv: MinimalServerIdentity,
  plainIp: string,
  plainRconPort: number
): S | null {
  if (!Array.isArray(sessions) || sessions.length === 0 || !srv || !srv.id) return null;
  const targetId = String(srv.id).trim();
  const targetName = String(srv.name || '').trim();

  // Pass 1: Strict authoritative serverId match (or key === serverId)
  const byServerId = sessions.find(
    (s) =>
      s &&
      ((s.serverId && String(s.serverId).trim() === targetId) ||
        (!s.serverId && s.key && String(s.key).trim() === targetId))
  );
  if (byServerId) return byServerId;

  // Pass 2: Strict IP + non-zero RCON port match ONLY for sessions without a conflicting serverId
  const cleanIp = String(plainIp || '').trim();
  const cleanPort = Number(plainRconPort) || 0;
  if (cleanIp && cleanPort > 0) {
    const sessionKey = `${cleanIp}:${cleanPort}`;
    const byEndpoint = sessions.find((s) => {
      if (!s) return false;
      const sId = String(s.serverId || '').trim();
      if (sId && sId !== targetId) return false;
      const sPort = Number(s.rconPort) || 0;
      if (s.key && s.key === sessionKey) return true;
      return Boolean(s.ip === cleanIp && sPort > 0 && sPort === cleanPort);
    });
    if (byEndpoint) return byEndpoint;
  }

  // Pass 3: Exact unique serverName match ONLY for sessions that have no serverId at all
  if (targetName) {
    const byName = sessions.filter(
      (s) => s && !String(s.serverId || '').trim() && String(s.serverName || '').trim() === targetName
    );
    if (byName.length === 1) return byName[0];
  }

  return null;
}
