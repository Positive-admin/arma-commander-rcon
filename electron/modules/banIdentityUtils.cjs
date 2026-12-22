'use strict';

/**
 * STRICT PLAYER BAN IDENTITY, DEDUPLICATION & HISTORY ENGINE
 *
 * Guarantees:
 * 1. A ban tied to a real BattlEye GUID is NEVER attributed to a different player
 *    with a different real BattlEye GUID (even if they share a common nickname or dynamic IP).
 * 2. All bans belonging to a player's real GUID / SteamID64 are ALWAYS aggregated into
 *    that player's single profile regardless of how many nicknames they used.
 * 3. Legacy / IP-only bans without a real GUID still bind cleanly via IP or any known nickname.
 * 4. Ban history entries are deduplicated both by ID and by semantic signature so
 *    ban counts never double-count or drift.
 */

const SYNTHETIC_GUID_PREFIXES = [
  'a2s-',
  'ban-guid-',
  'connecting-',
  'reforger-',
  'pending',
  'nick-',
  'unknown',
];

function isRealBattlEyeGuid(rawGuid) {
  const g = String(rawGuid || '').trim().toLowerCase();
  if (!g) return false;
  for (const pref of SYNTHETIC_GUID_PREFIXES) {
    if (g.startsWith(pref)) return false;
  }
  // BattlEye MD5 GUID (32 hex), extended hex (16..64), or Reforger UUID
  return /^[a-f0-9]{16,64}$/i.test(g) || /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(g);
}

function normalizeRealGuid(rawGuid) {
  const g = String(rawGuid || '').trim().toLowerCase();
  return isRealBattlEyeGuid(g) ? g : '';
}

function normalizeSteamId(rawSteam) {
  const s = String(rawSteam || '').trim();
  return /^\d{15,20}$/.test(s) ? s : '';
}

function normalizeValidIp(rawIp, serverOwnIpsSet = null) {
  const ip = String(rawIp || '').trim();
  if (!ip || ip === '0.0.0.0' || ip === '127.0.0.1' || ip.startsWith('ENC')) return '';
  if (serverOwnIpsSet && serverOwnIpsSet.has(ip)) return '';
  return ip;
}

function normalizeNicknameKey(rawName) {
  const n = String(rawName || '').trim().toLowerCase();
  if (!n || n === 'unknown' || n.startsWith('игрок (')) return '';
  return n;
}

/**
 * Extracts normalized identity sets from a player / dossier object.
 */
function extractPlayerIdentity(player, serverOwnIpsSet = null) {
  if (!player || typeof player !== 'object') {
    return {
      realGuid: '',
      steamId: '',
      ips: new Set(),
      names: new Set(),
    };
  }
  const realGuid =
    normalizeRealGuid(player.playerGuid) ||
    normalizeRealGuid(player.guid) ||
    normalizeRealGuid(player.player_guid);
  const steamId = normalizeSteamId(player.steamId || player.steam_id);

  const ips = new Set();
  for (const raw of [player.lastIp, player.last_ip, player.ip, player.ipAddress]) {
    const clean = normalizeValidIp(raw, serverOwnIpsSet);
    if (clean) ips.add(clean);
  }
  if (Array.isArray(player.allIps)) {
    for (const item of player.allIps) {
      const clean = normalizeValidIp(typeof item === 'string' ? item : item && item.ip, serverOwnIpsSet);
      if (clean) ips.add(clean);
    }
  }

  const names = new Set();
  for (const raw of [player.currentNickname, player.current_nickname, player.name]) {
    const clean = normalizeNicknameKey(raw);
    if (clean) names.add(clean);
  }
  if (Array.isArray(player.allNicknames)) {
    for (const item of player.allNicknames) {
      const clean = normalizeNicknameKey(typeof item === 'string' ? item : item && item.name);
      if (clean) names.add(clean);
    }
  }

  return { realGuid, steamId, ips, names };
}

/**
 * Strict ownership check: does `ban` belong to `playerIdentity`?
 *
 * Rules:
 * - If BOTH ban and player have real BattlEye GUIDs, they MUST match by GUID.
 *   A different real GUID ALWAYS returns false (prevents cross-player ban leakage).
 * - If BOTH ban and player have SteamID64s (and no GUID match), differing SteamID64s return false.
 * - Fallback matching by IP or any historical nickname is allowed ONLY when either
 *   the ban or the player lacks a real BattlEye GUID (e.g. IP-only ban, legacy record, A2S profile).
 */
function doesBanBelongToPlayer(ban, playerOrIdentity, serverOwnIpsSet = null) {
  if (!ban || typeof ban !== 'object') return false;
  const identity =
    playerOrIdentity &&
    playerOrIdentity.ips instanceof Set &&
    playerOrIdentity.names instanceof Set
      ? playerOrIdentity
      : extractPlayerIdentity(playerOrIdentity, serverOwnIpsSet);

  const banGuids = new Set();
  for (const raw of [ban.playerGuid, ban.targetGuid, ban.player_guid, ban.target_guid]) {
    const g = normalizeRealGuid(raw);
    if (g) banGuids.add(g);
  }
  const banSteam = normalizeSteamId(ban.steamId || ban.steam_id);
  const banIp = normalizeValidIp(ban.targetIp || ban.ipAddress || ban.target_ip, serverOwnIpsSet);
  const banName = normalizeNicknameKey(ban.playerName || ban.player_name);

  // 1. Direct real GUID comparison (strictest & authoritative)
  if (banGuids.size > 0 && identity.realGuid) {
    return banGuids.has(identity.realGuid);
  }

  // 2. SteamID64 comparison
  if (banSteam && identity.steamId) {
    return banSteam === identity.steamId;
  }

  // 3. Fallback when either side has no real GUID (e.g. IP-only ban, legacy ban without GUID, A2S dossier)
  if (banIp && identity.ips.has(banIp)) {
    return true;
  }
  if (banName && identity.names.has(banName)) {
    return true;
  }

  return false;
}

/**
 * Computes a semantic deduplication key for a ban entry so that an entry in
 * `ban_history_json` (potentially without matching id) and the corresponding
 * row in `player_bans` collapse into a single entry instead of double-counting.
 */
function buildBanSemanticKey(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const tsMs = entry.bannedAt ? new Date(entry.bannedAt).getTime() : 0;
  // Bucket to 2-minute window to absorb minor ISO vs DATETIME truncation differences
  const timeBucket = Number.isFinite(tsMs) && tsMs > 0 ? Math.floor(tsMs / 120000) : 0;
  const reasonKey = String(entry.reason || '').trim().toLowerCase().slice(0, 80);
  const durKey = String(entry.duration || '').trim().toLowerCase();
  if (!timeBucket && !reasonKey) return '';
  return `${timeBucket}|${reasonKey}|${durKey}`;
}

function isBanExpiredAt(expiresAt, nowMs = Date.now()) {
  const expStr = String(expiresAt || 'PERMANENT').trim();
  if (
    !expStr ||
    expStr.toUpperCase() === 'PERMANENT' ||
    expStr.toLowerCase().includes('perm') ||
    expStr.toLowerCase().includes('навсегда')
  ) {
    return false;
  }
  const expMs = new Date(expStr).getTime();
  return Number.isFinite(expMs) && expMs > 0 && expMs <= nowMs;
}

/**
 * Normalizes, filters, merges and deduplicates ban history entries from both
 * `arma_player_dossiers.ban_history_json` and authoritative `player_bans` rows.
 */
function mergeAndDeduplicateBanHistory(options = {}) {
  const {
    storedHistory = [],
    matchedBans = [],
    resetAtIso = '',
    deletedBanIds = null,
    nowMs = Date.now(),
    fallbackDateIso = '',
    adminNickById = null,
    serverNameById = null,
    playerIdentity = null,
    serverOwnIpsSet = null,
  } = options;

  const resetAtMs = resetAtIso ? new Date(resetAtIso).getTime() : 0;
  const isDeleted = (id) => {
    if (!id || !deletedBanIds) return false;
    if (typeof deletedBanIds.has === 'function') return deletedBanIds.has(String(id));
    return false;
  };
  const resolveAdmin = (adminId, fallbackName) => {
    if (adminId && adminNickById && typeof adminNickById.get === 'function') {
      const found = adminNickById.get(String(adminId));
      if (found) return found;
    }
    return fallbackName || 'Admin';
  };
  const resolveServerName = (serverId, fallbackName) => {
    if (fallbackName && String(fallbackName).trim()) return String(fallbackName).trim();
    if (serverId && serverNameById && typeof serverNameById.get === 'function') {
      const found = serverNameById.get(String(serverId));
      if (found) return found;
    }
    return '';
  };

  const normalizeEntry = (raw, fromAuthoritativeBanRow) => {
    if (!raw || typeof raw !== 'object') return null;

    // Guard against contaminated storedHistory items that explicitly carry another player's real GUID
    if (!fromAuthoritativeBanRow && playerIdentity && playerIdentity.realGuid) {
      const entryGuid = normalizeRealGuid(raw.targetGuid || raw.playerGuid);
      if (entryGuid && entryGuid !== playerIdentity.realGuid) {
        return null;
      }
    }

    const rawId = String(raw.id || '').trim();
    const id = rawId || `${raw.bannedAt || ''}-${raw.reason || ''}`;
    if (isDeleted(id)) return null;

    const expStr = String(raw.expiresAt || 'PERMANENT').trim() || 'PERMANENT';
    const expired = isBanExpiredAt(expStr, nowMs);
    const resolvedAuthor = resolveAdmin(raw.adminId, raw.bannedBy);
    const resolvedUnbanAdmin = raw.unbannedBy || raw.unbannedByAdminId
      ? resolveAdmin(raw.unbannedByAdminId, raw.unbannedBy)
      : '';

    let active = raw.active !== false;
    let unbanType = raw.unbanType;
    let unbanReason = raw.unbanReason;
    let unbannedAt = raw.unbannedAt;

    if (active && expired) {
      active = false;
      unbanType = 'expired';
      unbanReason = 'Вышел срок блокировки';
      unbannedAt = expStr;
    } else if (!active) {
      const isExp =
        unbanType === 'expired' ||
        (!resolvedUnbanAdmin && expired) ||
        Boolean(unbanReason && String(unbanReason).toLowerCase().includes('срок'));
      unbanType = isExp ? 'expired' : 'admin';
      unbanReason = isExp
        ? 'Вышел срок блокировки'
        : `Снят администратором (${resolvedUnbanAdmin || 'Admin'})`;
    }

    // Apply banCountResetAt consistently to inactive/historical entries from BOTH sources
    if (resetAtMs > 0 && !active) {
      const bannedAtMs = raw.bannedAt ? new Date(raw.bannedAt).getTime() : 0;
      if (Number.isFinite(bannedAtMs) && bannedAtMs > 0 && bannedAtMs <= resetAtMs) {
        return null;
      }
    }

    const cleanTargetIp = normalizeValidIp(raw.targetIp || raw.ipAddress, serverOwnIpsSet);
    const cleanTargetGuid = normalizeRealGuid(raw.targetGuid || raw.playerGuid);
    const cleanPlayerName = String(raw.playerName || '').trim();
    const cleanServerId = raw.serverId ? String(raw.serverId).trim() : '';
    const cleanServerName = resolveServerName(cleanServerId, raw.serverName);

    return {
      id,
      reason: String(raw.reason || 'Нарушение правил'),
      bannedBy: resolvedAuthor,
      adminId: raw.adminId ? String(raw.adminId) : undefined,
      bannedAt: raw.bannedAt || fallbackDateIso || new Date(nowMs).toISOString(),
      expiresAt: expStr,
      duration: String(raw.duration || 'Навсегда'),
      banType: raw.banType || 'guid',
      serverId: cleanServerId || undefined,
      serverName: cleanServerName || undefined,
      playerName: cleanPlayerName && !/^игрок\s*\(/i.test(cleanPlayerName) ? cleanPlayerName : undefined,
      targetGuid: cleanTargetGuid || undefined,
      targetIp: cleanTargetIp || undefined,
      active,
      unbanType: active ? undefined : unbanType,
      unbanReason: active ? undefined : unbanReason,
      unbannedBy: active || unbanType === 'expired' ? undefined : resolvedUnbanAdmin || undefined,
      unbannedByAdminId: active || unbanType === 'expired' ? undefined : (raw.unbannedByAdminId ? String(raw.unbannedByAdminId) : undefined),
      unbannedAt: active ? undefined : unbannedAt,
    };
  };

  const byId = new Map();
  const semanticToId = new Map();

  // 1. Ingest stored dossier history first
  for (const raw of Array.isArray(storedHistory) ? storedHistory : []) {
    const entry = normalizeEntry(raw, false);
    if (!entry) continue;
    const semKey = buildBanSemanticKey(entry);
    if (semKey && semanticToId.has(semKey) && !byId.has(entry.id)) {
      continue;
    }
    byId.set(entry.id, entry);
    if (semKey && !semanticToId.has(semKey)) {
      semanticToId.set(semKey, entry.id);
    }
  }

  // 2. Overlay authoritative player_bans rows (takes precedence & collapses semantic duplicates)
  for (const raw of Array.isArray(matchedBans) ? matchedBans : []) {
    const entry = normalizeEntry(raw, true);
    if (!entry) continue;
    const semKey = buildBanSemanticKey(entry);
    const existingSemId = semKey ? semanticToId.get(semKey) : undefined;
    if (existingSemId && existingSemId !== entry.id) {
      // Replace older/synthetic stored entry with the authoritative player_bans entry
      byId.delete(existingSemId);
    }
    const prev = byId.get(entry.id);
    byId.set(entry.id, {
      ...(prev || {}),
      ...entry,
      playerName: entry.playerName || prev?.playerName,
      serverName: entry.serverName || prev?.serverName,
      serverId: entry.serverId || prev?.serverId,
      targetGuid: entry.targetGuid || prev?.targetGuid,
      targetIp: entry.targetIp || prev?.targetIp,
    });
    if (semKey) {
      semanticToId.set(semKey, entry.id);
    }
  }

  return Array.from(byId.values()).sort(
    (a, b) => new Date(b.bannedAt || 0).getTime() - new Date(a.bannedAt || 0).getTime()
  );
}

/**
 * Matches a target player against live BattlEye slots safely.
 *
 * CRITICAL SAFETY INVARIANT:
 * If `targetPlayer` has a real BattlEye GUID, NEVER return a slot occupied by a
 * live player with a DIFFERENT real BattlEye GUID — even if their nickname or IP matches!
 */
function findVerifiedLiveSlot(playersList, targetPlayer) {
  if (!Array.isArray(playersList) || playersList.length === 0 || !targetPlayer) return null;
  const targetRealGuid = normalizeRealGuid(targetPlayer.guid || targetPlayer.playerGuid);
  const targetName = normalizeNicknameKey(targetPlayer.name);
  const targetIp = normalizeValidIp(targetPlayer.ipAddress || targetPlayer.ip);

  let matchedByName = null;
  let matchedByIp = null;

  for (const lp of playersList) {
    if (!lp || typeof lp.slotId !== 'number' || lp.slotId < 0) continue;
    const lpRealGuid = normalizeRealGuid(lp.guid);

    // 1. Exact real GUID match -> immediate guaranteed hit
    if (targetRealGuid && lpRealGuid) {
      if (lpRealGuid === targetRealGuid) {
        return lp.slotId;
      }
      // Different real GUID -> NEVER match this slot by name or IP!
      continue;
    }

    // 2. Fallback only when either target or live player lacks a verified real GUID
    const lpName = normalizeNicknameKey(lp.name);
    const lpIp = normalizeValidIp(lp.ipAddress);
    if (targetName && lpName && lpName === targetName) {
      matchedByName = lp.slotId;
    }
    if (targetIp && lpIp && lpIp === targetIp) {
      matchedByIp = lp.slotId;
    }
  }

  if (matchedByName !== null) return matchedByName;
  if (matchedByIp !== null) return matchedByIp;
  return null;
}

module.exports = {
  isRealBattlEyeGuid,
  normalizeRealGuid,
  normalizeSteamId,
  normalizeValidIp,
  normalizeNicknameKey,
  extractPlayerIdentity,
  doesBanBelongToPlayer,
  buildBanSemanticKey,
  isBanExpiredAt,
  mergeAndDeduplicateBanHistory,
  findVerifiedLiveSlot,
};
