const dgram = require('dgram');
const net = require('net');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec } = require('child_process');
const serverCluster = require('./serverCluster.cjs');
const {
  isSafeUpdateAssetFilename,
  ensureUpdatesDirectory,
  listUpdateServerAssets,
  serveUpdateAssetHttp,
  saveUploadedUpdateAssetStream,
} = require('./modules/updateServerUtils.cjs');
const { BridgeBecModerationRuntime } = require('./modules/becModerationRuntime.cjs');
const {
  isScryptHash,
  hashPasswordScrypt,
  verifyPasswordAgainstStored,
  ensurePasswordHashedScrypt,
  escapeSqlStringLiteral,
  LoginRateLimiter,
  resolveCorsOrigin,
  atomicWriteFileSync,
  getAppPackageVersion,
  resolveTrustedClientIp,
  resolveRequestPublicBaseUrl,
  isMaskedSecretPlaceholder,
  redactArmaCfgSecrets,
  sanitizeNodeConfigForClient,
  sanitizeServerForClient,
  sanitizeBackupDbForClient,
  sanitizeModerationConfigForClient,
  normalizeChatVisibilityFilterConfig,
  doesChatMessageMatchVisibilityFilter,
  filterChatLogsForViewer,
} = require('./modules/securityUtils.cjs');
const {
  BoundedLruMap,
  parseTelemetryIntervalMs,
  downsampleTelemetryPoints,
} = require('./modules/realtimeSyncState.cjs');
const {
  scanAndCleanDuplicatesChunked,
} = require('./modules/databaseMaintenance.cjs');
const {
  isRealBattlEyeGuid,
  normalizeRealGuid,
  extractPlayerIdentity,
  doesBanBelongToPlayer,
  mergeAndDeduplicateBanHistory,
  findVerifiedLiveSlot,
} = require('./modules/banIdentityUtils.cjs');
const {
  decodeBattlEyeTextPayload,
  reassembleServerBroadcast0x02,
  parseIncomingRconChatLine,
  splitBattlEyeSayCommand,
  isReforgerServerDescriptor,
  isReforgerOrSystemNoiseMessage,
} = require('./modules/rconChatUtils.cjs');

const APP_SERVER_VERSION = getAppPackageVersion('0.4.5');
const serverLoginRateLimiter = new LoginRateLimiter({
  windowMs: 5 * 60 * 1000,
  lockoutMs: 10 * 60 * 1000,
  maxFailuresPerLogin: 8,
  maxFailuresPerIp: 25,
});

// ============================================================================
// 1. CRC32 IMPLEMENTATION FOR BATTLEYE RCON PROTOCOL
// ============================================================================
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let j = 0; j < 8; j++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function buildBattlEyePacket(payloadBuffer) {
  const header = Buffer.alloc(6);
  header[0] = 0x42; // 'B'
  header[1] = 0x45; // 'E'
  const checksum = crc32(payloadBuffer);
  header.writeUInt32LE(checksum, 2);
  return Buffer.concat([header, payloadBuffer]);
}

function createLoginPacket(password) {
  const passBuf = Buffer.from(String(password || ''), 'utf8');
  const payload = Buffer.alloc(2 + passBuf.length);
  payload[0] = 0xFF;
  payload[1] = 0x00;
  passBuf.copy(payload, 2);
  return buildBattlEyePacket(payload);
}

function createCommandPacket(seq, command) {
  const cmdBuf = Buffer.from(String(command || ''), 'utf8');
  const payload = Buffer.alloc(3 + cmdBuf.length);
  payload[0] = 0xFF;
  payload[1] = 0x01;
  payload[2] = seq & 0xFF;
  cmdBuf.copy(payload, 3);
  return buildBattlEyePacket(payload);
}

function createAckPacket(seq) {
  const payload = Buffer.from([0xFF, 0x02, seq & 0xFF]);
  return buildBattlEyePacket(payload);
}

// ============================================================================
// 2. STEAM ID64 <-> BATTLEYE GUID & STEAM PROFILE RESOLVER
// ============================================================================
const steamIdCacheByGuid = new Map();

function steamId64ToBattlEyeGuid(steamId64Str) {
  try {
    let id = BigInt(String(steamId64Str).trim());
    const buf = Buffer.alloc(10);
    buf[0] = 0x42; // 'B'
    buf[1] = 0x45; // 'E'
    for (let i = 2; i < 10; i++) {
      buf[i] = Number(id & 0xFFn);
      id >>= 8n;
    }
    return crypto.createHash('md5').update(buf).digest('hex').toLowerCase();
  } catch {
    return '';
  }
}

function fetchHttpsText(url, timeoutMs = 3500, extraHeaders = {}) {
  return new Promise((resolve) => {
    try {
      const req = https.get(
        url,
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8',
            ...extraHeaders,
          },
          timeout: timeoutMs,
        },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            const redirectUrl = res.headers.location.startsWith('http')
              ? res.headers.location
              : `https://steamcommunity.com${res.headers.location}`;
            fetchHttpsText(redirectUrl, timeoutMs, extraHeaders).then(resolve);
            return;
          }
          let data = '';
          res.on('data', (chunk) => {
            data += chunk.toString('utf8');
          });
          res.on('end', () => resolve(data));
        }
      );
      req.on('error', () => resolve(''));
      req.on('timeout', () => {
        req.destroy();
        resolve('');
      });
    } catch {
      resolve('');
    }
  });
}

function searchSteamCommunityProfiles(queryText, timeoutMs = 3800) {
  return new Promise((resolve) => {
    const cleanQuery = String(queryText || '').trim();
    if (!cleanQuery) return resolve([]);

    try {
      const req = https.get(
        'https://steamcommunity.com/search/users/',
        {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          },
          timeout: timeoutMs,
        },
        (res) => {
          res.resume();
          const cookies = res.headers['set-cookie'] || [];
          const sessMatch = cookies.join(';').match(/sessionid=([^;]+)/);
          const sessionId = sessMatch ? sessMatch[1] : '1234567890abcdef12345678';

          const ajaxUrl = `https://steamcommunity.com/search/SearchCommunityAjax?text=${encodeURIComponent(
            cleanQuery
          )}&filter=users&sessionid=${encodeURIComponent(sessionId)}&steamid_user=false&page=1`;

          fetchHttpsText(ajaxUrl, timeoutMs, {
            Cookie: `sessionid=${sessionId}`,
            Referer: 'https://steamcommunity.com/search/users/',
            'X-Requested-With': 'XMLHttpRequest',
          })
            .then((body) => {
              if (!body) return resolve([]);
              try {
                const parsed = JSON.parse(body);
                const html = parsed && parsed.html ? String(parsed.html) : body;
                const matches = [
                  ...html.matchAll(/https:\/\/steamcommunity\.com\/(profiles\/7656119\d{10}|id\/[^"/?#\s<>]+)/gi),
                ].map((m) => `https://steamcommunity.com/${m[1]}`);
                resolve(Array.from(new Set(matches)));
              } catch {
                const matches = [
                  ...body.matchAll(/https:\/\/steamcommunity\.com\/(profiles\/7656119\d{10}|id\/[^"/?#\s<>]+)/gi),
                ].map((m) => `https://steamcommunity.com/${m[1]}`);
                resolve(Array.from(new Set(matches)));
              }
            })
            .catch(() => resolve([]));
        }
      );
      req.on('error', () => resolve([]));
      req.on('timeout', () => {
        req.destroy();
        resolve([]);
      });
    } catch {
      resolve([]);
    }
  });
}

async function resolveVanityUrlToSteamId64(vanityOrUrl, timeoutMs = 2400) {
  const str = String(vanityOrUrl || '').trim();
  const directMatch = str.match(/(7656119\d{10})/);
  if (directMatch) return directMatch[1];

  const vanityMatch = str.match(/steamcommunity\.com\/id\/([^/?#]+)/i);
  const vanity = vanityMatch ? vanityMatch[1] : str.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!vanity) return '';

  const xml = await fetchHttpsText(`https://steamcommunity.com/id/${encodeURIComponent(vanity)}/?xml=1`, timeoutMs);
  const xmlIdMatch = xml.match(/<steamID64>(\d{17})<\/steamID64>/);
  return xmlIdMatch ? xmlIdMatch[1] : '';
}

async function resolveSteamProfile({ playerName, playerGuid, steamIdInput }) {
  const cleanGuid = String(playerGuid || '').trim().toLowerCase();
  const cleanName = String(playerName || '').trim();
  const rawInput = String(steamIdInput || '').trim();

  // 0. If playerGuid itself contains a 17-digit SteamID64
  const guidSteamMatch = cleanGuid.match(/(7656119\d{10})/);
  if (guidSteamMatch && !rawInput) {
    const sid = guidSteamMatch[1];
    steamIdCacheByGuid.set(cleanGuid, sid);
    return {
      success: true,
      steamId: sid,
      profileUrl: `https://steamcommunity.com/profiles/${sid}`,
      guidMatches: true,
      isSearchFallback: false,
    };
  }

  // 1. If explicit SteamID64 or URL was provided by user/admin
  if (rawInput) {
    const id64Match = rawInput.match(/(7656119\d{10})/);
    if (id64Match) {
      const sid = id64Match[1];
      if (cleanGuid) steamIdCacheByGuid.set(cleanGuid, sid);
      const computedGuid = steamId64ToBattlEyeGuid(sid);
      return {
        success: true,
        steamId: sid,
        profileUrl: `https://steamcommunity.com/profiles/${sid}`,
        guidMatches: cleanGuid ? computedGuid === cleanGuid : true,
        computedGuid,
        isSearchFallback: false,
      };
    }

    const sidFromVanity = await resolveVanityUrlToSteamId64(rawInput);
    if (sidFromVanity) {
      if (cleanGuid) steamIdCacheByGuid.set(cleanGuid, sidFromVanity);
      const computedGuid = steamId64ToBattlEyeGuid(sidFromVanity);
      return {
        success: true,
        steamId: sidFromVanity,
        profileUrl: `https://steamcommunity.com/profiles/${sidFromVanity}`,
        guidMatches: cleanGuid ? computedGuid === cleanGuid : true,
        computedGuid,
        isSearchFallback: false,
      };
    }
  }

  // 2. Check cache by GUID
  if (cleanGuid && steamIdCacheByGuid.has(cleanGuid)) {
    const cachedSid = steamIdCacheByGuid.get(cleanGuid);
    return {
      success: true,
      steamId: cachedSid,
      profileUrl: `https://steamcommunity.com/profiles/${cachedSid}`,
      guidMatches: true,
      isSearchFallback: false,
    };
  }

  // 3. Search Steam Community by player nickname & verify BattlEye GUID or pick direct top profile
  if (cleanName) {
    // Strip clan tags like [RU] or (1st) for a secondary search candidate if needed
    const strippedName = cleanName.replace(/^\s*(?:\[[^\]]+\]|\([^)]+\)|<[^>]+>)\s*/, '').trim();
    const cleanVanity = (strippedName || cleanName).replace(/\s+/g, '');

    const [searchLinksPrimary, vanitySid] = await Promise.all([
      searchSteamCommunityProfiles(cleanName, 3500),
      /^[a-zA-Z0-9_-]{2,32}$/.test(cleanVanity)
        ? resolveVanityUrlToSteamId64(cleanVanity, 2200)
        : Promise.resolve(''),
    ]);

    let searchLinks = searchLinksPrimary;
    if (searchLinks.length === 0 && strippedName && strippedName !== cleanName) {
      searchLinks = await searchSteamCommunityProfiles(strippedName, 3000);
    }

    // Check if direct vanity XML matched BattlEye GUID
    if (vanitySid) {
      const computedGuid = steamId64ToBattlEyeGuid(vanitySid);
      if (cleanGuid && computedGuid === cleanGuid) {
        steamIdCacheByGuid.set(cleanGuid, vanitySid);
        return {
          success: true,
          steamId: vanitySid,
          profileUrl: `https://steamcommunity.com/profiles/${vanitySid}`,
          guidMatches: true,
          computedGuid,
          isSearchFallback: false,
        };
      }
    }

    if (searchLinks.length > 0) {
      const candidateSids = [];

      // First check any direct /profiles/7656119... links in memory (0ms)
      for (const link of searchLinks) {
        const m = link.match(/\/profiles\/(7656119\d{10})/);
        if (m) {
          const sid = m[1];
          candidateSids.push({ sid, link: `https://steamcommunity.com/profiles/${sid}` });
          if (cleanGuid && steamId64ToBattlEyeGuid(sid) === cleanGuid) {
            steamIdCacheByGuid.set(cleanGuid, sid);
            return {
              success: true,
              steamId: sid,
              profileUrl: `https://steamcommunity.com/profiles/${sid}`,
              guidMatches: true,
              isSearchFallback: false,
            };
          }
        }
      }

      // Next resolve top 5 /id/<vanity> links in parallel to check their SteamID64 & BattlEye GUID
      const vanityLinks = searchLinks.filter((l) => l.includes('/id/')).slice(0, 5);
      if (vanityLinks.length > 0) {
        const resolvedVanities = await Promise.all(
          vanityLinks.map(async (link) => {
            const sid = await resolveVanityUrlToSteamId64(link, 2000);
            return { sid, link };
          })
        );

        for (const item of resolvedVanities) {
          if (item.sid) {
            candidateSids.push({ sid: item.sid, link: `https://steamcommunity.com/profiles/${item.sid}` });
            if (cleanGuid && steamId64ToBattlEyeGuid(item.sid) === cleanGuid) {
              steamIdCacheByGuid.set(cleanGuid, item.sid);
              return {
                success: true,
                steamId: item.sid,
                profileUrl: `https://steamcommunity.com/profiles/${item.sid}`,
                guidMatches: true,
                isSearchFallback: false,
              };
            }
          }
        }
      }

      // If no exact BattlEye GUID match (e.g. Arma Reforger UUID or custom GUID), open the #1 matching user's direct Steam profile!
      const topLink = searchLinks[0];
      const topDirectMatch = topLink.match(/\/profiles\/(7656119\d{10})/);
      if (topDirectMatch) {
        const sid = topDirectMatch[1];
        if (cleanGuid) steamIdCacheByGuid.set(cleanGuid, sid);
        return {
          success: true,
          steamId: sid,
          profileUrl: `https://steamcommunity.com/profiles/${sid}`,
          guidMatches: false,
          isSearchFallback: false,
        };
      }

      const firstResolved = candidateSids[0];
      if (firstResolved && firstResolved.sid) {
        if (cleanGuid) steamIdCacheByGuid.set(cleanGuid, firstResolved.sid);
        return {
          success: true,
          steamId: firstResolved.sid,
          profileUrl: `https://steamcommunity.com/profiles/${firstResolved.sid}`,
          guidMatches: false,
          isSearchFallback: false,
        };
      }

      return {
        success: true,
        steamId: vanitySid || '',
        profileUrl: topLink,
        guidMatches: false,
        isSearchFallback: false,
      };
    }

    // If search returned no links at all, but vanitySid existed, return direct profile
    if (vanitySid) {
      if (cleanGuid) steamIdCacheByGuid.set(cleanGuid, vanitySid);
      return {
        success: true,
        steamId: vanitySid,
        profileUrl: `https://steamcommunity.com/profiles/${vanitySid}`,
        guidMatches: false,
        isSearchFallback: false,
      };
    }
  }

  // 4. Last-resort fallback if Steam is unreachable
  const searchUrl = cleanName
    ? `https://steamcommunity.com/search/users/#text=${encodeURIComponent(cleanName)}`
    : 'https://steamcommunity.com/';

  return {
    success: true,
    steamId: '',
    profileUrl: searchUrl,
    isSearchFallback: true,
  };
}

function openExternalUrlOnHost(url) {
  const cleanUrl = String(url || '').trim();
  if (!/^https?:\/\//i.test(cleanUrl)) {
    return { success: false, error: 'Некорректный URL' };
  }
  try {
    if (process.platform === 'win32') {
      exec(`rundll32 url.dll,FileProtocolHandler "${cleanUrl}"`);
    } else if (process.platform === 'darwin') {
      exec(`open "${cleanUrl}"`);
    } else {
      exec(`xdg-open "${cleanUrl}"`);
    }
    return { success: true, url: cleanUrl };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ============================================================================
// 3. PERSISTENT BATTLEYE / ENFUSION UDP RCON CLIENT POOL (NO RECONNECT SPAM)
// ============================================================================
// Maintains one persistent, authenticated UDP socket per (ip:rconPort) with
// automatic 25-second keep-alive packets so BattlEye never logs repeated
// "RCon admin #X (ip:port) logged in" messages on every poll.
const persistentRconSessions = new Map();
const knownRconPasswordsByKey = new Map();

function isNoisyRconSystemMessage(text) {
  if (!text) return true;
  const trimmed = String(text).trim();
  if (!trimmed) return true;
  if (isReforgerOrSystemNoiseMessage(trimmed)) return true;
  // Filter out BattlEye RCon admin login / logout announcements & internal BE Master / Reforger command logs
  if (/^RCon admin #\d+\s*\([^)]+\)\s*logged in\.?$/i.test(trimmed)) return true;
  if (/^RCon admin #\d+\s*logged out\.?$/i.test(trimmed)) return true;
  if (/^Logged In!\s*Client ID:\s*#\d+/i.test(trimmed)) return true;
  if (/^Processing Command:\s*(players|missions|version|bans|admins)/i.test(trimmed)) return true;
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

const preservedSessionStateByKey = new Map();

function destroyPersistentRconSession(key) {
  const session = persistentRconSessions.get(key);
  if (!session) return;
  if (
    (Array.isArray(session.lastKnownPlayers) && session.lastKnownPlayers.length > 0) ||
    (session.livePlayersBySlot && session.livePlayersBySlot.size > 0) ||
    session.cachedMissionsRaw ||
    session.lastReforgerPlayersRaw
  ) {
    preservedSessionStateByKey.set(key, {
      lastKnownPlayers: Array.isArray(session.lastKnownPlayers) ? [...session.lastKnownPlayers] : [],
      livePlayersBySlot: session.livePlayersBySlot ? new Map(session.livePlayersBySlot) : new Map(),
      lastPlayersUpdatedAt: session.lastPlayersUpdatedAt || 0,
      lastReforgerPlayersRaw: session.lastReforgerPlayersRaw || '',
      lastReforgerPlayersAt: session.lastReforgerPlayersAt || 0,
      cachedMissionsRaw: session.cachedMissionsRaw || '',
      cachedVersion: session.cachedVersion || '',
      lastMetadataFetchAt: session.lastMetadataFetchAt || 0,
    });
  }
  persistentRconSessions.delete(key);
  if (session.keepAliveTimer) {
    clearInterval(session.keepAliveTimer);
    session.keepAliveTimer = null;
  }
  if (session.loginRetryTimer) {
    clearInterval(session.loginRetryTimer);
    session.loginRetryTimer = null;
  }
  if (session.autoPlayersTimer) {
    clearTimeout(session.autoPlayersTimer);
    session.autoPlayersTimer = null;
  }
  if (session.autoPlayersFollowUpTimer) {
    clearTimeout(session.autoPlayersFollowUpTimer);
    session.autoPlayersFollowUpTimer = null;
  }
  for (const [, pending] of session.pendingCommands.entries()) {
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.reforgerWaitTimer) clearTimeout(pending.reforgerWaitTimer);
    pending.resolve('');
  }
  session.pendingCommands.clear();
  try {
    if (session.socket) session.socket.close();
  } catch {
    // ignore close error
  }
  session.socket = null;
  session.authenticated = false;
}

function invalidateInspectCacheForSession(session) {
  if (!session || typeof recentInspectCacheBySessionKey === 'undefined') return;
  const prefix = `${session.ip}:${session.rconPort}`;
  for (const k of Array.from(recentInspectCacheBySessionKey.keys())) {
    if (String(k).startsWith(prefix)) {
      recentInspectCacheBySessionKey.delete(k);
    }
  }
}

function reconcileSessionPlayersWithLiveSlots(session, parsedPlayers, rawPlayersOutput = '') {
  if (!session) return Array.isArray(parsedPlayers) ? parsedPlayers : [];
  const stripTag = (nameStr) =>
    String(nameStr || '')
      .replace(/^\s*(?:\[[^\]]+\]|\([^)]+\))\s*/g, '')
      .replace(/\s*(?:\[[^\]]+\]|\([^)]+\))\s*$/g, '')
      .trim()
      .toLowerCase();

  const totalMatch =
    rawPlayersOutput.match(/\((\d+)\s+players?\s+in\s+total\)/i) ||
    rawPlayersOutput.match(/total\s+of\s+(\d+)\s+players?/i) ||
    rawPlayersOutput.match(/(\d+)\s+players?\s+in\s+total/i);
  const reportedBeTotal = totalMatch ? parseInt(totalMatch[1], 10) : null;
  const isStandardBeHeader = /players\s+on\s+server\s*:/i.test(rawPlayersOutput);
  const isReforgerTableHeader =
    /(?:number|id)\s*;\s*uid/i.test(rawPlayersOutput) || rawPlayersOutput.includes(';');
  const hasCompleteBeResponse =
    (isStandardBeHeader && reportedBeTotal !== null) ||
    (isReforgerTableHeader && !isStandardBeHeader && rawPlayersOutput.trim().length > 0);

  const merged = Array.isArray(parsedPlayers) ? [...parsedPlayers] : [];
  if (!session.livePlayersBySlot) {
    session.livePlayersBySlot = new Map();
  }

  // Enrich parsed players with known live slot data (e.g. verified GUID or IP from 0x02) and update livePlayersBySlot
  const seenSlotsInParsed = new Set();
  for (let i = 0; i < merged.length; i++) {
    const p = merged[i];
    if (!p) continue;
    const slotId = typeof p.slotId === 'number' ? p.slotId : i;
    seenSlotsInParsed.add(slotId);
    const existingSlot = session.livePlayersBySlot.get(slotId);
    const sameSlotOccupant =
      Boolean(existingSlot) &&
      ((existingSlot.name && p.name && String(existingSlot.name).trim().toLowerCase() === String(p.name).trim().toLowerCase()) ||
        (existingSlot.ipAddress &&
          existingSlot.ipAddress !== '0.0.0.0' &&
          p.ipAddress &&
          p.ipAddress !== '0.0.0.0' &&
          String(existingSlot.ipAddress).trim() === String(p.ipAddress).trim()));
    const resolvedGuid =
      (!p.guid || String(p.guid).startsWith('connecting-')) &&
      sameSlotOccupant &&
      existingSlot?.guid &&
      !String(existingSlot.guid).startsWith('connecting-')
        ? existingSlot.guid
        : p.guid || (sameSlotOccupant ? existingSlot?.guid : '') || `connecting-slot-${slotId}`;
    const resolvedIp =
      (!p.ipAddress || p.ipAddress === '0.0.0.0') &&
      sameSlotOccupant &&
      existingSlot?.ipAddress &&
      existingSlot.ipAddress !== '0.0.0.0'
        ? existingSlot.ipAddress
        : p.ipAddress || (sameSlotOccupant ? existingSlot?.ipAddress : '') || '0.0.0.0';
    const enriched = {
      ...p,
      slotId,
      guid: resolvedGuid,
      ipAddress: resolvedIp,
      country: detectCountryHeuristicNode(resolvedIp),
      connectedAt: existingSlot?.connectedAt || Date.now(),
      seenInPlayersTable: true,
    };
    merged[i] = enriched;
    session.livePlayersBySlot.set(slotId, enriched);
  }

  // Reconcile players tracked via 0x02 connect / Verified GUID events that aren't in merged yet
  const nowMs = Date.now();
  for (const [slotId, liveSlotPlayer] of Array.from(session.livePlayersBySlot.entries())) {
    if (!liveSlotPlayer || !liveSlotPlayer.name) continue;
    const alreadyInMerged = merged.some(
      (p) =>
        p.slotId === slotId ||
        String(p.name || '').toLowerCase() === String(liveSlotPlayer.name || '').toLowerCase() ||
        (stripTag(p.name) && stripTag(p.name) === stripTag(liveSlotPlayer.name)) ||
        (liveSlotPlayer.guid &&
          !String(liveSlotPlayer.guid).startsWith('connecting-') &&
          p.guid === liveSlotPlayer.guid)
    );
    if (alreadyInMerged) continue;

    const ageMs = nowMs - (liveSlotPlayer.connectedAt || 0);
    // If BattlEye returned a complete authoritative 'players' table, immediately evict any player who was previously
    // in the 'players' table (seenInPlayersTable === true) or who connected >4.5s ago and is no longer on the server!
    // (Wait up to 4.5s for freshly connected 0x02 slots whose 'players' table row is still handshaking.)
    if (hasCompleteBeResponse) {
      if (liveSlotPlayer.seenInPlayersTable || ageMs > 4500) {
        session.livePlayersBySlot.delete(slotId);
        continue;
      }
    } else {
      // If BattlEye did NOT return a complete 'players' table on this tick, never fabricate a fresh list from old slots
      if (liveSlotPlayer.seenInPlayersTable || ageMs > 6000) {
        continue;
      }
    }

    const slotIp = liveSlotPlayer.ipAddress || '0.0.0.0';
    const slotGuid = liveSlotPlayer.guid || `connecting-slot-${slotId}`;
    merged.push({
      id: `player-${slotGuid.substring(0, 12)}-${slotId}`,
      slotId,
      name: liveSlotPlayer.name,
      ping: liveSlotPlayer.ping || 25,
      guid: slotGuid,
      steamId: steamIdCacheByGuid.get(slotGuid.toLowerCase()) || liveSlotPlayer.steamId || '',
      side: 'BLUFOR',
      score: liveSlotPlayer.score || 0,
      deaths: liveSlotPlayer.deaths || 0,
      isAlive: true,
      ipAddress: slotIp,
      allNicknames: [liveSlotPlayer.name],
      allIps: [slotIp],
      country: detectCountryHeuristicNode(slotIp),
    });
  }

  return merged;
}

function scheduleAutoPlayersRefresh(session, delayMs = 150) {
  if (!session || !session.authenticated || !session.socket) return;
  if (session.autoPlayersTimer) {
    clearTimeout(session.autoPlayersTimer);
    session.autoPlayersTimer = null;
  }
  session.autoPlayersTimer = setTimeout(async () => {
    session.autoPlayersTimer = null;
    if (!session.authenticated || !session.socket) return;
    try {
      const res = await sendCommandOnPersistentSession(session, 'players', 1400);
      if (res.output) {
        session.lastRawPlayersOutput = res.output;
        const rawParsed = parseBattlEyePlayers(res.output, session);
        const parsed = reconcileSessionPlayersWithLiveSlots(session, rawParsed, res.output);
        const explicitlyEmpty =
          parsed.length === 0 &&
          (/\(0\s+players?\s+in\s+total\)/i.test(res.output) ||
            /0\s+players?\s+on\s+server/i.test(res.output) ||
            /total\s+of\s+0\s+players?/i.test(res.output));
        if (parsed.length > 0 || explicitlyEmpty) {
          session.lastKnownPlayers = parsed;
          session.lastPlayersUpdatedAt = Date.now();
          invalidateInspectCacheForSession(session);
          const matchedSrv =
            typeof findConfiguredServerForRconSession === 'function'
              ? findConfiguredServerForRconSession(session)
              : null;
          if (matchedSrv && matchedSrv.id) {
            matchedSrv.playersOnline = parsed.length;
            if (typeof broadcastRealtimeRconEvent === 'function') {
              broadcastRealtimeRconEvent(
                'server:players_updated',
                {
                  serverId: matchedSrv.id,
                  serverName: matchedSrv.name,
                  players: parsed,
                  playersOnline: parsed.length,
                  isAuthoritative: true,
                },
                { serverId: matchedSrv.id, serverName: matchedSrv.name }
              );
            }
          }
          if (typeof persistLivePlayersSnapshotFromSession === 'function') {
            persistLivePlayersSnapshotFromSession(session, parsed, true, matchedSrv?.id).catch(() => {});
          }
        }
      }
    } catch {}
  }, delayMs);
}

const everAuthenticatedByKey = new Map();

function appendToSessionMessageRing(session, text, ts = Date.now()) {
  if (!session || !text) return;
  session.serverMessagesBuffer.push(text);
  if (session.serverMessagesBuffer.length > 300) {
    session.serverMessagesBuffer.shift();
  }
  if (!Array.isArray(session.serverMessagesLog)) {
    session.serverMessagesLog = [];
  }
  session.serverMessagesLog.push({
    text: String(text),
    timestamp: ts,
  });
  if (session.serverMessagesLog.length > 160) {
    session.serverMessagesLog.splice(0, session.serverMessagesLog.length - 160);
  }
}

function appendToSessionPlayerEventsRing(session, evObj) {
  if (!session || !evObj) return;
  session.playerEventsBuffer.push(evObj);
  if (session.playerEventsBuffer.length > 160) {
    session.playerEventsBuffer.shift();
  }
  if (!Array.isArray(session.playerEventsLog)) {
    session.playerEventsLog = [];
  }
  session.playerEventsLog.push(evObj);
  if (session.playerEventsLog.length > 120) {
    session.playerEventsLog.splice(0, session.playerEventsLog.length - 120);
  }
}

function getOrCreatePersistentRconSession({ ip, rconPort, rconPassword, serverId, serverName, timeoutMs = 8500 }) {
  const cleanIp = String(ip || '').trim();
  const cleanPort = Number(rconPort) || 2306;
  const key = `${cleanIp}:${cleanPort}`;
  const rawPass = String(rconPassword || '').trim();
  if (rawPass) {
    knownRconPasswordsByKey.set(key, rawPass);
  }
  const cleanPass = rawPass || knownRconPasswordsByKey.get(key) || everAuthenticatedByKey.get(key) || '';

  const existing = persistentRconSessions.get(key);
  if (existing) {
    if (serverId) existing.serverId = String(serverId).trim();
    if (serverName) existing.serverName = String(serverName).trim();
    const effectivePass = cleanPass || existing.rconPassword;
    // Reset if password explicitly changed to a different non-empty value or socket was closed
    if ((rawPass && existing.rconPassword && existing.rconPassword !== rawPass) || !existing.socket) {
      destroyPersistentRconSession(key);
    } else if (existing.authenticated) {
      if (effectivePass && !existing.rconPassword) {
        existing.rconPassword = effectivePass;
      }
      const nowMs = Date.now();
      const idleMs = nowMs - existing.lastPacketAt;
      // Recreate socket only if it has been silent for >75s or experienced 3+ real command timeouts
      if (idleMs > 75000 || (existing.consecutiveTimeouts || 0) >= 3) {
        destroyPersistentRconSession(key);
      } else {
        return Promise.resolve({
          success: true,
          authenticated: true,
          session: existing,
        });
      }
    } else if (existing.isConnecting) {
      return new Promise((resolve) => {
        let settled = false;
        const waiterTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve({
            success: false,
            authenticated: false,
            error: `Сервер ${cleanIp}:${cleanPort} ещё устанавливает RCON-соединение`,
          });
        }, Math.min(Number(timeoutMs) || 2000, 1800));
        existing.authWaiters.push((res) => {
          if (settled) return;
          settled = true;
          clearTimeout(waiterTimer);
          resolve(res);
        });
      });
    } else {
      destroyPersistentRconSession(key);
    }
  }

  // Never send an empty 0x00 login packet to BattlEye (empty password causes immediate 0x00 rejection)
  if (!cleanPass) {
    return Promise.resolve({
      success: false,
      authenticated: false,
      error: null,
    });
  }

  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const prevPreserved = preservedSessionStateByKey.get(key);
    const session = {
      key,
      serverId: serverId ? String(serverId).trim() : '',
      serverName: serverName ? String(serverName).trim() : '',
      ip: cleanIp,
      rconPort: cleanPort,
      rconPassword: cleanPass,
      socket,
      authenticated: false,
      isConnecting: true,
      authWaiters: [resolve],
      seqCounter: 0,
      consecutiveTimeouts: 0,
      pendingCommands: new Map(),
      inFlightPlayersPromise: null,
      activePlayersSeq: null,
      serverMessagesBuffer: [],
      serverMessagesLog: [],
      playerEventsBuffer: [],
      playerEventsLog: [],
      lastPlayerEventAt: 0,
      lastMessageAt: 0,
      livePlayersBySlot: prevPreserved?.livePlayersBySlot ? new Map(prevPreserved.livePlayersBySlot) : new Map(),
      lastKnownPlayers: Array.isArray(prevPreserved?.lastKnownPlayers) ? [...prevPreserved.lastKnownPlayers] : [],
      lastRawPlayersOutput: '',
      lastReforgerPlayersRaw: prevPreserved?.lastReforgerPlayersRaw || '',
      lastReforgerPlayersAt: prevPreserved?.lastReforgerPlayersAt || 0,
      lastPlayersUpdatedAt: prevPreserved?.lastPlayersUpdatedAt || 0,
      cachedMissions: null,
      cachedMissionsRaw: prevPreserved?.cachedMissionsRaw || '',
      cachedVersion: prevPreserved?.cachedVersion || '',
      lastMetadataFetchAt: prevPreserved?.lastMetadataFetchAt || 0,
      lastPacketAt: Date.now(),
      lastCommandResponseAt: Date.now(),
      lastSentAt: Date.now(),
      lastRttMs: 20,
      keepAliveTimer: null,
      loginRetryTimer: null,
      autoPlayersTimer: null,
      autoPlayersFollowUpTimer: null,
      commandMutex: Promise.resolve(),
    };

    persistentRconSessions.set(key, session);

    const cleanUpLoginRetries = () => {
      if (session.loginRetryTimer) {
        clearInterval(session.loginRetryTimer);
        session.loginRetryTimer = null;
      }
    };

    const resolveAllWaiters = (result) => {
      cleanUpLoginRetries();
      const waiters = session.authWaiters.splice(0, session.authWaiters.length);
      for (const w of waiters) {
        w(result);
      }
    };

    const loginTimer = setTimeout(() => {
      if (session.isConnecting && !session.authenticated) {
        session.isConnecting = false;
        cleanUpLoginRetries();
        destroyPersistentRconSession(key);
        resolveAllWaiters({
          success: false,
          authenticated: false,
          error: `Таймаут RCON: сервер ${cleanIp}:${cleanPort} не ответил по UDP за ${timeoutMs} мс. Проверьте IP, RCON-порт (для Arma 2/3 обычно 2306, для Arma Reforger — 19999 в config.json / BEServer_x64.cfg) и открыт ли UDP порт.`,
        });
      }
    }, timeoutMs);

    socket.on('error', (err) => {
      clearTimeout(loginTimer);
      cleanUpLoginRetries();
      const wasConnecting = session.isConnecting;
      destroyPersistentRconSession(key);
      if (wasConnecting) {
        resolveAllWaiters({
          success: false,
          authenticated: false,
          error: `Ошибка UDP сокета (${cleanIp}:${cleanPort}): ${err.message}`,
        });
      }
    });

    socket.on('message', (msg) => {
      if (msg.length < 7 || msg[0] !== 0x42 || msg[1] !== 0x45 || msg[6] !== 0xFF) {
        return;
      }

      session.lastPacketAt = Date.now();
      session.consecutiveTimeouts = 0;
      const packetType = msg[7];

      // 0x00: Login response
      if (packetType === 0x00) {
        // CRITICAL: If session is ALREADY authenticated, ignore any late/duplicate 0x00 response packet!
        if (session.authenticated) {
          return;
        }
        clearTimeout(loginTimer);
        cleanUpLoginRetries();
        session.isConnecting = false;
        const loginStatus = msg[8];
        if (loginStatus === 0x01) {
          session.authenticated = true;
          session.consecutiveTimeouts = 0;
          session.lastCommandResponseAt = Date.now();
          if (cleanPass) {
            everAuthenticatedByKey.set(key, cleanPass);
            knownRconPasswordsByKey.set(key, cleanPass);
          }
          // CRITICAL: Reset sequence counter to 0 whenever BattlEye accepts a 0x00 login packet!
          session.seqCounter = 0;
          session.lastRttMs = Math.max(5, Date.now() - session.lastSentAt);

          // Keep NAT & BattlEye UDP session permanently hot with lightweight empty ping every 18s idle
          // (idle periodic 'players' polling strictly follows user DaRT timer settings in UI, while 0x02 pushes events in 0ms)
          if (session.keepAliveTimer) clearInterval(session.keepAliveTimer);
          session.keepAliveTimer = setInterval(() => {
            if (!session.socket || !session.authenticated) return;
            const now = Date.now();
            if (now - session.lastPacketAt > 75000 || (session.consecutiveTimeouts || 0) >= 3) {
              destroyPersistentRconSession(key);
              return;
            }
            if (session.pendingCommands.size === 0 && now - session.lastSentAt >= 18000) {
              sendCommandOnPersistentSession(session, '', 800).catch(() => {});
            }
          }, 6000);

          resolveAllWaiters({
            success: true,
            authenticated: true,
            session,
          });
        } else {
          destroyPersistentRconSession(key);
          // If this exact password already succeeded earlier on this server, BattlEye is temporarily rejecting a reconnect due to active RCON slot limit or UDP retry collision — do not show a false "Неверный RCON пароль!" error!
          const wasPreviouslyValid = cleanPass && everAuthenticatedByKey.get(key) === cleanPass;
          resolveAllWaiters({
            success: false,
            authenticated: false,
            error: wasPreviouslyValid
              ? null
              : `Неверный RCON пароль! Сервер ${cleanIp}:${cleanPort} отклонил авторизацию (BattlEye/Reforger Login 0x00). Проверьте пароль в BEServer_x64.cfg или config.json.`,
          });
        }
        return;
      }

      // 0x02: Server Console / Chat / Connect / Disconnect broadcast packet
      if (packetType === 0x02) {
        const seq = msg[8];
        try {
          const ack = createAckPacket(seq);
          socket.send(ack, cleanPort, cleanIp);
        } catch {
          // ignore ack error
        }

        const assembled = reassembleServerBroadcast0x02(session, msg);
        if (!assembled.ready || !assembled.text) return;
        const text = assembled.text;

        // 0. If this 0x02 broadcast is an RCON 'say' echo ("RCon admin #X: (Global) ..." or "(To ...)"),
        // immediately resolve any pending 'say' command in pendingCommands so chat sends in ~1 RTT!
        if (/^(?:RCon|RCON)\s+admin\s+#\d+:\s*(?:\((?:Global|To\s+[^)]+)\)|Global:|To\s+)/i.test(text)) {
          for (const [pendSeq, pendObj] of session.pendingCommands.entries()) {
            if (/^say\s+/i.test(String(pendObj.cmdStr || '').trim())) {
              clearTimeout(pendObj.timer);
              session.pendingCommands.delete(pendSeq);
              pendObj.resolve(text);
              break;
            }
          }
        }

        // 1. Check if this 0x02 broadcast is a 'Players on server:' table (e.g. Arma Reforger RCON)
        if (
          text.toLowerCase().includes('players on server') ||
          /^\s*\d+\s*;\s*[0-9a-fA-F-]{8,}/m.test(text)
        ) {
          session.lastReforgerPlayersRaw = text;
          session.lastReforgerPlayersAt = Date.now();
          session.lastRawPlayersOutput = text;
          const parsedFromBroadcast = reconcileSessionPlayersWithLiveSlots(
            session,
            parseBattlEyePlayers(text, session),
            text
          );
          if (parsedFromBroadcast.length > 0 || /\(0 players/i.test(text)) {
            session.lastKnownPlayers = parsedFromBroadcast;
            session.lastPlayersUpdatedAt = Date.now();
            const matchedSrv =
              typeof findConfiguredServerForRconSession === 'function'
                ? findConfiguredServerForRconSession(session)
                : null;
            if (matchedSrv && matchedSrv.id && typeof broadcastRealtimeRconEvent === 'function') {
              matchedSrv.playersOnline = session.lastKnownPlayers.length;
              broadcastRealtimeRconEvent(
                'server:players_updated',
                {
                  serverId: matchedSrv.id,
                  serverName: matchedSrv.name,
                  players: session.lastKnownPlayers,
                  playersOnline: session.lastKnownPlayers.length,
                  isAuthoritative: true,
                },
                { serverId: matchedSrv.id, serverName: matchedSrv.name }
              );
            }
          }

          if (
            session.activePlayersSeq !== null &&
            session.pendingCommands.has(session.activePlayersSeq)
          ) {
            const pending = session.pendingCommands.get(session.activePlayersSeq);
            if (pending) {
              pending.chunks.push(text);
              if (pending.reforgerWaitTimer) {
                clearTimeout(pending.reforgerWaitTimer);
                clearTimeout(pending.timer);
                session.pendingCommands.delete(session.activePlayersSeq);
                session.activePlayersSeq = null;
                pending.resolve(pending.chunks.join('\n'));
              }
            }
          }
          return;
        }

        // 2. Real-time BattlEye Player Connect / GUID / Disconnect broadcast tracking
        // Match: "Player #0 PlayerName (1.2.3.4:2304) connected"
        const connectMatch = text.match(/^Player\s+#(\d+)\s+(.+?)\s+\(([\d.]+)(?::\d+)?\)\s+connected/i);
        if (connectMatch) {
          const nowEv = Date.now();
          const slotId = parseInt(connectMatch[1], 10);
          const name = connectMatch[2].trim();
          const rawIp = connectMatch[3].trim();
          const ipAddress = isValidPlayerIpv4Node(rawIp) ? rawIp : '0.0.0.0';
          const existingSlot = session.livePlayersBySlot.get(slotId);
          const validExistingGuid =
            existingSlot &&
            String(existingSlot.name || '').toLowerCase() === name.toLowerCase() &&
            existingSlot.guid &&
            !String(existingSlot.guid).startsWith('connecting-') &&
            !String(existingSlot.guid).startsWith('a2s-')
              ? existingSlot.guid
              : '';
          const knownDossier = Array.isArray(cloudFailoverState?.dossiers)
            ? cloudFailoverState.dossiers.find(
                (d) =>
                  d &&
                  !String(d.playerGuid || '').startsWith('a2s-') &&
                  !String(d.playerGuid || '').startsWith('connecting-') &&
                  (String(d.currentNickname || '').toLowerCase() === name.toLowerCase() ||
                    (ipAddress && ipAddress !== '0.0.0.0' && d.lastIp === ipAddress))
              )
            : null;
          const guid = validExistingGuid || knownDossier?.playerGuid || `connecting-slot-${slotId}`;
          const resolvedIp =
            ipAddress !== '0.0.0.0'
              ? ipAddress
              : knownDossier?.lastIp && isValidPlayerIpv4Node(knownDossier.lastIp)
              ? knownDossier.lastIp
              : '0.0.0.0';
          const playerEntry = {
            id: `player-${(guid || name).substring(0, 12)}-${slotId}`,
            slotId,
            name,
            ping: 25,
            guid,
            steamId: guid ? (steamIdCacheByGuid.get(guid.toLowerCase()) || knownDossier?.steamId || '') : '',
            side: 'BLUFOR',
            score: knownDossier?.score || 0,
            deaths: knownDossier?.deaths || 0,
            isAlive: true,
            ipAddress: resolvedIp,
            allNicknames: [name],
            allIps: resolvedIp !== '0.0.0.0' ? [resolvedIp] : [],
            country: detectCountryHeuristicNode(resolvedIp),
            connectedAt: nowEv,
            seenInPlayersTable: false,
          };
          session.livePlayersBySlot.set(slotId, playerEntry);
          const existingKnownIdx = session.lastKnownPlayers.findIndex(
            (p) =>
              p.slotId === slotId ||
              p.name.toLowerCase() === name.toLowerCase() ||
              (guid && !guid.startsWith('connecting-') && p.guid === guid)
          );
          if (existingKnownIdx >= 0) {
            session.lastKnownPlayers[existingKnownIdx] = playerEntry;
          } else {
            session.lastKnownPlayers.push(playerEntry);
          }
          session.lastPlayersUpdatedAt = nowEv;
          session.lastPlayerEventAt = nowEv;
          session.lastMessageAt = nowEv;
          invalidateInspectCacheForSession(session);
          const matchedSrv =
            typeof findConfiguredServerForRconSession === 'function'
              ? findConfiguredServerForRconSession(session)
              : null;
          if (matchedSrv && matchedSrv.id && typeof broadcastRealtimeRconEvent === 'function') {
            matchedSrv.playersOnline = session.lastKnownPlayers.length;
            broadcastRealtimeRconEvent(
              'server:players_updated',
              {
                serverId: matchedSrv.id,
                serverName: matchedSrv.name,
                players: session.lastKnownPlayers,
                playersOnline: session.lastKnownPlayers.length,
                isAuthoritative: true,
              },
              { serverId: matchedSrv.id, serverName: matchedSrv.name }
            );
          }
          const evObj = {
            type: 'connect',
            slotId,
            name,
            ipAddress: resolvedIp,
            guid: guid.startsWith('connecting-') ? '' : guid,
            timestamp: nowEv,
            raw: text,
          };
          appendToSessionPlayerEventsRing(session, evObj);
          appendToSessionMessageRing(session, text, nowEv);
          if (typeof persistLiveRconBroadcastToDatabase === 'function') {
            persistLiveRconBroadcastToDatabase(session, text, evObj).catch(() => {});
          }
          if (typeof persistLivePlayersSnapshotFromSession === 'function') {
            persistLivePlayersSnapshotFromSession(session, session.lastKnownPlayers, false, matchedSrv?.id).catch(() => {});
          }
          // Immediately refresh full 'players' table (60ms) + single follow-up verification (1200ms) for GUID/ping
          scheduleAutoPlayersRefresh(session, 60);
          if (session.autoPlayersFollowUpTimer) {
            clearTimeout(session.autoPlayersFollowUpTimer);
          }
          session.autoPlayersFollowUpTimer = setTimeout(() => {
            session.autoPlayersFollowUpTimer = null;
            scheduleAutoPlayersRefresh(session, 0);
          }, 1200);
          return;
        }

        // Match: "Verified GUID (7a9f2d8b...) of player #0 PlayerName" or "Player #0 PlayerName - BE GUID: 7a9f2d8b..."
        const guidMatch =
          text.match(/^Verified\s+GUID\s+\(([0-9a-fA-F-]{8,64})\)\s+of\s+player\s+#(\d+)\s+(.+)$/i) ||
          text.match(/^Player\s+#(\d+)\s+(.+?)\s+-\s+(?:BE\s+)?GUID:\s*([0-9a-fA-F-]{8,64})/i);
        if (guidMatch) {
          const nowEv = Date.now();
          const isVerifiedFormat = /^Verified/i.test(text);
          const guid = (isVerifiedFormat ? guidMatch[1] : guidMatch[3]).trim();
          const slotId = parseInt(isVerifiedFormat ? guidMatch[2] : guidMatch[1], 10);
          const name = (isVerifiedFormat ? guidMatch[3] : guidMatch[2]).trim();
          const existingSlot = session.livePlayersBySlot.get(slotId) || {};
          const wasAlreadyConnected = Boolean(
            existingSlot.connectedAt && nowEv - existingSlot.connectedAt < 300000
          );
          const ipAddress = existingSlot.ipAddress || '0.0.0.0';
          const updatedEntry = {
            id: `player-${guid.substring(0, 12)}-${slotId}`,
            slotId,
            name: name || existingSlot.name || `Player_${slotId}`,
            ping: existingSlot.ping || 25,
            guid,
            steamId: steamIdCacheByGuid.get(guid.toLowerCase()) || '',
            side: 'BLUFOR',
            score: existingSlot.score || 0,
            deaths: existingSlot.deaths || 0,
            isAlive: true,
            ipAddress,
            allNicknames: [name || existingSlot.name || `Player_${slotId}`],
            allIps: ipAddress !== '0.0.0.0' ? [ipAddress] : [],
            country: detectCountryHeuristicNode(ipAddress),
            connectedAt: existingSlot.connectedAt || nowEv,
            seenInPlayersTable: Boolean(existingSlot.seenInPlayersTable),
          };
          session.livePlayersBySlot.set(slotId, updatedEntry);
          session.lastPlayerEventAt = nowEv;
          session.lastPlayersUpdatedAt = nowEv;
          // Also merge into session.lastKnownPlayers immediately so UI sees the connected player right away
          const existingIdx = session.lastKnownPlayers.findIndex(
            (p) =>
              p.guid === guid ||
              p.slotId === slotId ||
              p.name.toLowerCase() === updatedEntry.name.toLowerCase()
          );
          if (existingIdx >= 0) {
            session.lastKnownPlayers[existingIdx] = updatedEntry;
          } else {
            session.lastKnownPlayers.push(updatedEntry);
          }
          invalidateInspectCacheForSession(session);
          const matchedSrv =
            typeof findConfiguredServerForRconSession === 'function'
              ? findConfiguredServerForRconSession(session)
              : null;
          if (matchedSrv && matchedSrv.id && typeof broadcastRealtimeRconEvent === 'function') {
            matchedSrv.playersOnline = session.lastKnownPlayers.length;
            broadcastRealtimeRconEvent(
              'server:players_updated',
              {
                serverId: matchedSrv.id,
                serverName: matchedSrv.name,
                players: session.lastKnownPlayers,
                playersOnline: session.lastKnownPlayers.length,
                isAuthoritative: true,
              },
              { serverId: matchedSrv.id, serverName: matchedSrv.name }
            );
          }
          if (!wasAlreadyConnected) {
            const evObj = {
              type: 'connect',
              slotId,
              name: updatedEntry.name,
              ipAddress,
              guid,
              timestamp: nowEv,
              raw: text,
            };
            appendToSessionPlayerEventsRing(session, evObj);
            if (typeof persistLiveRconBroadcastToDatabase === 'function') {
              persistLiveRconBroadcastToDatabase(session, text, evObj).catch(() => {});
            }
          } else if (matchedSrv && matchedSrv.id && guid) {
            // Enrich any recent [ИГРОК ПОДКЛЮЧИЛСЯ] chat log entry that was logged before Verified GUID arrived
            const shortGuid = `${guid.substring(0, 8)}...`;
            const recentJoinMsg = (cloudFailoverState.chatLogs || []).find(
              (m) =>
                m &&
                m.serverId === matchedSrv.id &&
                nowEv - (Number(m.timestamp) || 0) < 25000 &&
                String(m.message || '').includes(`[ИГРОК ПОДКЛЮЧИЛСЯ] ${updatedEntry.name}`) &&
                (String(m.message || '').includes('GUID: —') || String(m.message || '').includes('GUID: connecti'))
            );
            if (recentJoinMsg) {
              const updatedMsgText = String(recentJoinMsg.message).replace(
                /GUID:\s*(?:—|connecti[^\s)]*)/i,
                `GUID: ${shortGuid}`
              );
              recentJoinMsg.message = updatedMsgText;
              mutateMariaDB({
                config: activeMariaConfig,
                action: 'logChat',
                payload: { ...recentJoinMsg, message: updatedMsgText },
              }).catch(() => {});
            }
          }
          if (typeof persistLivePlayersSnapshotFromSession === 'function') {
            persistLivePlayersSnapshotFromSession(session, session.lastKnownPlayers, false, matchedSrv?.id).catch(() => {});
          }
          scheduleAutoPlayersRefresh(session, 60);
          if (session.autoPlayersFollowUpTimer) {
            clearTimeout(session.autoPlayersFollowUpTimer);
          }
          session.autoPlayersFollowUpTimer = setTimeout(() => {
            session.autoPlayersFollowUpTimer = null;
            scheduleAutoPlayersRefresh(session, 0);
          }, 1000);
          return;
        }

        // Match: "Player #0 PlayerName disconnected", "Player #0 PlayerName (IP) disconnected", or "Player #0 PlayerName (GUID) has been kicked..."
        const disconnectMatch = text.match(
          /^Player\s+#(\d+)\s+(.+?)(?:\s+\([0-9a-fA-F.:-]+\))?\s+(?:has\s+been\s+)?(?:disconnected|kicked|banned)/i
        );
        if (disconnectMatch) {
          const nowEv = Date.now();
          const slotId = parseInt(disconnectMatch[1], 10);
          const name = disconnectMatch[2].replace(/\s+\([0-9a-fA-F.:-]+\)$/, '').trim();
          const stripTag = (s) =>
            String(s || '')
              .replace(/^\s*(?:\[[^\]]+\]|\([^)]+\))\s*/g, '')
              .replace(/\s*(?:\[[^\]]+\]|\([^)]+\))\s*$/g, '')
              .trim()
              .toLowerCase();
          const baseName = stripTag(name);
          const existingSlot = session.livePlayersBySlot.get(slotId);
          const knownPlayer =
            existingSlot ||
            session.lastKnownPlayers.find(
              (p) =>
                p.slotId === slotId ||
                p.name.toLowerCase() === name.toLowerCase() ||
                (baseName && stripTag(p.name) === baseName)
            );
          session.livePlayersBySlot.delete(slotId);
          for (const [kSlot, kVal] of Array.from(session.livePlayersBySlot.entries())) {
            if (
              kVal &&
              (String(kVal.name || '').toLowerCase() === name.toLowerCase() ||
                (baseName && stripTag(kVal.name) === baseName))
            ) {
              session.livePlayersBySlot.delete(kSlot);
            }
          }
          session.lastPlayerEventAt = nowEv;
          session.lastMessageAt = nowEv;
          session.lastPlayersUpdatedAt = nowEv;
          session.lastKnownPlayers = session.lastKnownPlayers.filter(
            (p) =>
              p.slotId !== slotId &&
              p.name.toLowerCase() !== name.toLowerCase() &&
              (!baseName || stripTag(p.name) !== baseName)
          );
          invalidateInspectCacheForSession(session);
          const matchedSrv =
            typeof findConfiguredServerForRconSession === 'function'
              ? findConfiguredServerForRconSession(session)
              : null;
          if (matchedSrv && matchedSrv.id && typeof broadcastRealtimeRconEvent === 'function') {
            matchedSrv.playersOnline = session.lastKnownPlayers.length;
            broadcastRealtimeRconEvent(
              'server:players_updated',
              {
                serverId: matchedSrv.id,
                serverName: matchedSrv.name,
                players: session.lastKnownPlayers,
                playersOnline: session.lastKnownPlayers.length,
                isAuthoritative: true,
              },
              { serverId: matchedSrv.id, serverName: matchedSrv.name }
            );
          }
          const evObj = {
            type: 'disconnect',
            slotId,
            name,
            ipAddress: knownPlayer?.ipAddress || '0.0.0.0',
            guid: knownPlayer?.guid && !String(knownPlayer.guid).startsWith('connecting-') ? knownPlayer.guid : '',
            timestamp: nowEv,
            raw: text,
          };
          appendToSessionPlayerEventsRing(session, evObj);
          appendToSessionMessageRing(session, text, nowEv);
          if (typeof persistLiveRconBroadcastToDatabase === 'function') {
            persistLiveRconBroadcastToDatabase(session, text, evObj).catch(() => {});
          }
          if (typeof persistLivePlayersSnapshotFromSession === 'function') {
            persistLivePlayersSnapshotFromSession(session, session.lastKnownPlayers, true, matchedSrv?.id).catch(() => {});
          }
          if (session.autoPlayersFollowUpTimer) {
            clearTimeout(session.autoPlayersFollowUpTimer);
            session.autoPlayersFollowUpTimer = null;
          }
          scheduleAutoPlayersRefresh(session, 80);
          return;
        }

        // Ignore noisy system messages ("RCon admin #X logged in", "Master query timed out", etc.)
        if (!isNoisyRconSystemMessage(text)) {
          if (!session.recentBroadcastFingerprints) {
            session.recentBroadcastFingerprints = new Map();
          }
          const nowMsg = Date.now();
          const fpKey = text.toLowerCase().replace(/\s+/g, ' ').trim();
          const lastSeenAt = session.recentBroadcastFingerprints.get(fpKey) || 0;
          if (nowMsg - lastSeenAt > 1500) {
            session.recentBroadcastFingerprints.set(fpKey, nowMsg);
            session.lastMessageAt = nowMsg;
            appendToSessionMessageRing(session, text, nowMsg);
            if (typeof persistLiveRconBroadcastToDatabase === 'function') {
              persistLiveRconBroadcastToDatabase(session, text, null).catch(() => {});
            }
          }
        }
        return;
      }

      // 0x01: Command response packet
      if (packetType === 0x01) {
        session.lastCommandResponseAt = Date.now();
        const seq = msg[8];
        const pending = session.pendingCommands.get(seq);
        if (!pending) return; // e.g., keep-alive response

        session.lastRttMs = Math.max(5, Date.now() - pending.startedAt);

        // Multi-packet BattlEye response (header: 0x01 <seq> 0x00 <total> <index>)
        // Accumulate raw Buffers first so multi-byte UTF-8 Cyrillic chars spanning fragment boundaries stay intact!
        if (msg.length >= 12 && msg[9] === 0x00) {
          const totalPackets = msg[10];
          const packetIdx = msg[11];
          const chunkBuf = Buffer.from(msg.subarray(12));

          if (!pending.multiPacket) {
            pending.multiPacket = {
              total: totalPackets,
              parts: new Array(totalPackets).fill(null),
              received: 0,
            };
          }
          if (packetIdx < pending.multiPacket.total && pending.multiPacket.parts[packetIdx] === null) {
            pending.multiPacket.parts[packetIdx] = chunkBuf;
            pending.multiPacket.received++;
          }

          if (pending.multiPacket.received >= pending.multiPacket.total) {
            clearTimeout(pending.timer);
            if (pending.reforgerWaitTimer) clearTimeout(pending.reforgerWaitTimer);
            session.pendingCommands.delete(seq);
            if (session.activePlayersSeq === seq) session.activePlayersSeq = null;
            const fullBuf = Buffer.concat(pending.multiPacket.parts.filter(Boolean));
            pending.resolve(decodeBattlEyeTextPayload(fullBuf));
          }
        } else {
          const body = decodeBattlEyeTextPayload(msg.subarray(9));
          // On Arma Reforger, 'players' command sends an empty 0x01 ACK first and then emits the table via 0x02!
          if (pending.isPlayersCmd && !body.trim() && pending.chunks.length === 0) {
            if (session.lastReforgerPlayersRaw && Date.now() - session.lastReforgerPlayersAt < 1500) {
              clearTimeout(pending.timer);
              session.pendingCommands.delete(seq);
              if (session.activePlayersSeq === seq) session.activePlayersSeq = null;
              pending.resolve(session.lastReforgerPlayersRaw);
              return;
            }
            pending.reforgerWaitTimer = setTimeout(() => {
              if (!session.pendingCommands.has(seq)) return;
              clearTimeout(pending.timer);
              session.pendingCommands.delete(seq);
              if (session.activePlayersSeq === seq) session.activePlayersSeq = null;
              const combined =
                pending.chunks.length > 0
                  ? pending.chunks.join('\n')
                  : session.lastReforgerPlayersRaw && Date.now() - session.lastReforgerPlayersAt < 5000
                  ? session.lastReforgerPlayersRaw
                  : '';
              pending.resolve(combined);
            }, 350);
            return;
          }

          clearTimeout(pending.timer);
          if (pending.reforgerWaitTimer) clearTimeout(pending.reforgerWaitTimer);
          session.pendingCommands.delete(seq);
          if (session.activePlayersSeq === seq) session.activePlayersSeq = null;
          const combined = pending.chunks.length > 0 ? pending.chunks.join('\n') + '\n' + body : body;
          pending.resolve(combined || (pending.isSayCmd || pending.isFastActionCmd ? 'Delivered' : ''));
        }
      }
    });

    try {
      const loginPkt = createLoginPacket(cleanPass);
      session.lastSentAt = Date.now();
      socket.send(loginPkt, cleanPort, cleanIp, (err) => {
        if (err) {
          clearTimeout(loginTimer);
          cleanUpLoginRetries();
          session.isConnecting = false;
          destroyPersistentRconSession(key);
          resolveAllWaiters({
            success: false,
            authenticated: false,
            error: `Не удалось отправить RCON пакет на ${cleanIp}:${cleanPort}: ${err.message}`,
          });
        }
      });

      // Fast UDP login retransmit every 250ms if initial packet was lost
      session.loginRetryTimer = setInterval(() => {
        if (session.isConnecting && !session.authenticated && session.socket) {
          try {
            const retryPkt = createLoginPacket(cleanPass);
            session.lastSentAt = Date.now();
            session.socket.send(retryPkt, cleanPort, cleanIp);
          } catch {
            // ignore retry error
          }
        } else {
          cleanUpLoginRetries();
        }
      }, 250);
    } catch (err) {
      clearTimeout(loginTimer);
      cleanUpLoginRetries();
      session.isConnecting = false;
      destroyPersistentRconSession(key);
      resolveAllWaiters({
        success: false,
        authenticated: false,
        error: `Ошибка инициализации RCON: ${err.message}`,
      });
    }
  });
}

function sendCommandOnPersistentSession(session, cmdStr, perCommandTimeoutMs = 1400) {
  if (!session || !session.socket || !session.authenticated) {
    return Promise.resolve({ timedOut: true, output: '' });
  }

  const cleanCmd = String(cmdStr || '').trim();
  const isPlayersCmd = cleanCmd.toLowerCase() === 'players';

  // Coalesce concurrent 'players' queries on the same UDP session so background polls never flood the socket
  if (isPlayersCmd && session.inFlightPlayersPromise) {
    return session.inFlightPlayersPromise;
  }

  const cmdPromise = new Promise((resolve) => {
    if (!session || !session.socket || !session.authenticated) {
      resolve({ timedOut: true, output: '' });
      return;
    }

    const isSayCmd = /^say\s+/i.test(cleanCmd);
    const isFastActionCmd = /^(?:kick|ban|addban|removeban|writebans|loadbans|#restart|#mission|#shutdown|#lock|#unlock|#reassign)\b/i.test(cleanCmd);
    const isKeepAliveCmd = cleanCmd === '';
    const isOptionalMissionsCmd = cleanCmd.toLowerCase() === 'missions';
    const effectiveTimeoutMs =
      isSayCmd || isFastActionCmd
        ? Math.min(perCommandTimeoutMs, 550)
        : isKeepAliveCmd
        ? Math.min(perCommandTimeoutMs, 800)
        : perCommandTimeoutMs;

    const seq = session.seqCounter;
    session.seqCounter = (session.seqCounter + 1) & 0xff;
    if (isPlayersCmd) {
      session.activePlayersSeq = seq;
    }

    let commandRetryTimer = null;
    let isCompleted = false;

    const finish = (result) => {
      if (isCompleted) return;
      isCompleted = true;
      if (commandRetryTimer) {
        clearTimeout(commandRetryTimer);
        clearInterval(commandRetryTimer);
        commandRetryTimer = null;
      }
      clearTimeout(timer);
      const pending = session.pendingCommands.get(seq);
      if (pending && pending.reforgerWaitTimer) clearTimeout(pending.reforgerWaitTimer);
      session.pendingCommands.delete(seq);
      if (session.activePlayersSeq === seq) session.activePlayersSeq = null;
      if (result.timedOut) {
        const recentlyAlive = Date.now() - (session.lastPacketAt || 0) < 25000;
        if (!isKeepAliveCmd && !isOptionalMissionsCmd && !(isSayCmd && recentlyAlive)) {
          session.consecutiveTimeouts = (session.consecutiveTimeouts || 0) + 1;
        }
      } else {
        session.consecutiveTimeouts = 0;
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      const pending = session.pendingCommands.get(seq);
      const fallbackText = pending && pending.chunks.length > 0 ? pending.chunks.join('\n') : '';
      finish({ timedOut: fallbackText.length === 0, output: fallbackText });
    }, effectiveTimeoutMs);

    session.pendingCommands.set(seq, {
      cmdStr,
      isPlayersCmd,
      isSayCmd,
      isFastActionCmd,
      startedAt: Date.now(),
      timer,
      reforgerWaitTimer: null,
      multiPacket: null,
      chunks: [],
      resolve: (output) => {
        finish({ timedOut: false, output: output || (isSayCmd || isFastActionCmd ? 'Delivered' : '') });
      },
    });

    try {
      const pkt = createCommandPacket(seq, cmdStr);
      session.lastSentAt = Date.now();
      session.socket.send(pkt, session.rconPort, session.ip, (err) => {
        if (err) {
          if (session.key) destroyPersistentRconSession(session.key);
          finish({ timedOut: true, output: `Ошибка отправки UDP: ${err.message}` });
        }
      });

      // For 'say'/action commands send at most 1 fast retry at 280ms so chat is never spammed 3-4 times;
      // for read queries ('players', 'bans', etc.) keep 250ms UDP retransmission.
      if (!isKeepAliveCmd) {
        if (isSayCmd || isFastActionCmd) {
          commandRetryTimer = setTimeout(() => {
            if (!isCompleted && session.pendingCommands.has(seq) && session.socket && session.authenticated) {
              try {
                session.lastSentAt = Date.now();
                session.socket.send(pkt, session.rconPort, session.ip);
              } catch {
                // ignore
              }
            }
          }, 280);
        } else {
          commandRetryTimer = setInterval(() => {
            if (!isCompleted && session.pendingCommands.has(seq) && session.socket && session.authenticated) {
              try {
                session.lastSentAt = Date.now();
                session.socket.send(pkt, session.rconPort, session.ip);
              } catch {
                // ignore
              }
            } else {
              if (commandRetryTimer) clearInterval(commandRetryTimer);
            }
          }, 250);
        }
      }
    } catch (err) {
      if (session.key) destroyPersistentRconSession(session.key);
      finish({ timedOut: true, output: `Ошибка отправки UDP: ${err.message}` });
    }
  });

  if (isPlayersCmd) {
    const trackedPromise = cmdPromise.finally(() => {
      if (session.inFlightPlayersPromise === trackedPromise) {
        session.inFlightPlayersPromise = null;
      }
    });
    session.inFlightPlayersPromise = trackedPromise;
    return trackedPromise;
  }

  return cmdPromise;
}

async function executeBattlEyeSession({
  ip,
  rconPort,
  rconPassword,
  serverId,
  serverName,
  commands = [],
  timeoutMs = 5000,
  _isRetry = false,
  forceReconnect = false,
  drainMessages = false,
}) {
  const cleanIp = String(ip || '').trim();
  const cleanPort = Number(rconPort) || 2306;
  const key = `${cleanIp}:${cleanPort}`;

  if (forceReconnect) {
    destroyPersistentRconSession(key);
  }

  const isFastInteractiveBatch =
    Array.isArray(commands) &&
    commands.length > 0 &&
    commands.every((c) => !/^(?:players|missions|bans)$/i.test(String(c || '').trim()));

  const startTime = Date.now();
  const connRes = await getOrCreatePersistentRconSession({
    ip: cleanIp,
    rconPort: cleanPort,
    rconPassword,
    serverId,
    serverName,
    timeoutMs: isFastInteractiveBatch ? Math.min(timeoutMs, 1800) : Math.min(timeoutMs, 3500),
  });

  if (!connRes.success || !connRes.authenticated || !connRes.session) {
    return {
      success: false,
      authenticated: false,
      error: connRes.error || 'Не удалось установить RCON соединение',
      commandResults: {},
      serverMessages: [],
      playerEvents: [],
      latencyMs: Date.now() - startTime,
    };
  }

  const session = connRes.session;
  if (serverId) session.serverId = String(serverId).trim();
  if (serverName) session.serverName = String(serverName).trim();
  const commandResults = {};

  // Interactive admin commands (say, kick, ban, #restart, #lock, #unlock, etc.) bypass background poll queues,
  // pipeline concurrently on the live UDP socket, and transmit in 0ms!
  const runBatch = async () => {
    const timedOutCmds = [];
    let anySucceeded = false;
    const validCmds = commands.filter(Boolean);

    // Helper: automatically split long outgoing `say` commands into <= 120-byte UTF-8 chunks
    // sent sequentially so Arma 2 / Arma 3 BattlEye never truncates Russian admin/auto messages.
    const sendSingleOrChunkedCmd = async (cmdStr, timeoutForCmd) => {
      const trimmedCmd = String(cmdStr || '').trim();
      const chunks = /^say\s+/i.test(trimmedCmd)
        ? splitBattlEyeSayCommand(trimmedCmd, 120)
        : [trimmedCmd];

      if (chunks.length <= 1) {
        return sendCommandOnPersistentSession(session, chunks[0] || trimmedCmd, timeoutForCmd);
      }

      const outputs = [];
      let allTimedOut = true;
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) {
          await new Promise((r) => setTimeout(r, 85));
        }
        const partRes = await sendCommandOnPersistentSession(session, chunks[i], timeoutForCmd);
        if (!partRes.timedOut) allTimedOut = false;
        if (partRes.output) outputs.push(partRes.output);
      }
      return {
        timedOut: allTimedOut,
        output: outputs.join('\n') || (allTimedOut ? '' : 'Delivered'),
      };
    };

    const hasLongChunkedSay = validCmds.some(
      (c) => /^say\s+/i.test(String(c || '').trim()) && splitBattlEyeSayCommand(String(c || '').trim(), 120).length > 1
    );

    if (isFastInteractiveBatch && validCmds.length > 1 && !hasLongChunkedSay) {
      const results = await Promise.all(
        validCmds.map(async (cmdStr) => {
          const res = await sendSingleOrChunkedCmd(cmdStr, 550);
          return { cmdStr, res };
        })
      );
      for (const { cmdStr, res } of results) {
        commandResults[cmdStr] = res.output;
        if (res.timedOut) {
          timedOutCmds.push(cmdStr);
        } else {
          anySucceeded = true;
        }
      }
      return { timedOutCmds, anySucceeded };
    }

    for (const cmdStr of validCmds) {
      const trimmedCmd = cmdStr.trim();
      const isSay = /^say\s+/i.test(trimmedCmd);
      const isInteractiveMod = /^(?:kick|ban|addban|removeban|writebans|loadbans|#restart|#mission|#shutdown|#lock|#unlock|#reassign)\b/i.test(trimmedCmd);
      const timeoutForCmd = isSay || isInteractiveMod ? 550 : 1400;
      const res = await sendSingleOrChunkedCmd(cmdStr, timeoutForCmd);
      commandResults[cmdStr] = res.output;
      if (res.timedOut) {
        timedOutCmds.push(cmdStr);
      } else {
        anySucceeded = true;
      }
    }
    return { timedOutCmds, anySucceeded };
  };

  let batchOutcome;
  if (isFastInteractiveBatch) {
    batchOutcome = await runBatch();
  } else {
    const p = session.commandMutex.then(runBatch, runBatch);
    session.commandMutex = p.catch(() => {});
    batchOutcome = await p;
  }

  let { timedOutCmds, anySucceeded } = batchOutcome;

  // If the persistent UDP session recently received packets (<25s ago) or another command in this batch already succeeded,
  // fire-and-forget admin/chat commands ('say', '#mission', '#restart', '#lock', '#unlock', etc.) were already transmitted —
  // do NOT tear down the live socket or force a 2500ms reconnect + duplicate transmission!
  const isLiveRecentlyActive = session.authenticated && Date.now() - (session.lastPacketAt || 0) < 25000;
  if (
    Array.isArray(timedOutCmds) &&
    timedOutCmds.length > 0 &&
    (isLiveRecentlyActive || anySucceeded) &&
    timedOutCmds.every((c) => /^(?:say\s+|(?:#mission|#missions|#restart|#reassign|#shutdown|#lock|#unlock)\b)/i.test(String(c || '').trim()))
  ) {
    for (const c of timedOutCmds) {
      if (!commandResults[c]) commandResults[c] = 'Delivered (UDP)';
    }
    timedOutCmds = [];
    anySucceeded = true;
  }

  // If primary commands timed out on the persistent session, recover immediately:
  // - If 'players' succeeded in a ['players', 'missions'] poll, do not fail the poll just because 'missions' was empty/unsupported.
  const onlyOptionalMissionsTimedOut =
    !isFastInteractiveBatch &&
    anySucceeded &&
    timedOutCmds.every((c) => String(c || '').trim().toLowerCase() === 'missions');

  if (Array.isArray(timedOutCmds) && timedOutCmds.length > 0 && !onlyOptionalMissionsTimedOut && !_isRetry) {
    // Only force a fresh UDP socket if session isn't recently active or had 2+ timeouts
    const shouldForceFreshSocket = !isLiveRecentlyActive || (session.consecutiveTimeouts || 0) >= 2;
    const retrySessionRes = await executeBattlEyeSession({
      ip: cleanIp,
      rconPort: cleanPort,
      rconPassword: session.rconPassword || rconPassword,
      serverId: session.serverId || serverId,
      serverName: session.serverName || serverName,
      commands: timedOutCmds,
      timeoutMs: 2500,
      _isRetry: true,
      forceReconnect: shouldForceFreshSocket,
      drainMessages,
    });
    if (retrySessionRes.authenticated) {
      Object.assign(commandResults, retrySessionRes.commandResults);
      return {
        ...retrySessionRes,
        commandResults,
      };
    }
    return {
      success: false,
      authenticated: false,
      error: retrySessionRes.error || `Сервер ${cleanIp}:${cleanPort} не подтвердил выполнение RCON-команды`,
      commandResults,
      serverMessages: [],
      playerEvents: [],
      latencyMs: Date.now() - startTime,
    };
  }

  const nowDrainMs = Date.now();
  let recentRingMessages = [];
  let recentRingEvents = [];

  if (drainMessages) {
    recentRingMessages = Array.isArray(session.serverMessagesBuffer)
      ? session.serverMessagesBuffer.splice(0, session.serverMessagesBuffer.length)
      : [];
    recentRingEvents = Array.isArray(session.playerEventsBuffer)
      ? session.playerEventsBuffer.splice(0, session.playerEventsBuffer.length)
      : [];
    if (Array.isArray(session.serverMessagesLog)) {
      session.serverMessagesLog = session.serverMessagesLog.filter(
        (item) => item && nowDrainMs - (item.timestamp || 0) <= 15000
      );
    }
    if (Array.isArray(session.playerEventsLog)) {
      session.playerEventsLog = session.playerEventsLog.filter(
        (ev) => ev && nowDrainMs - (ev.timestamp || 0) <= 15000
      );
    }
  } else {
    recentRingMessages = Array.isArray(session.serverMessagesLog)
      ? session.serverMessagesLog
          .filter((item) => item && item.text && nowDrainMs - (item.timestamp || 0) <= 3000)
          .map((item) => item.text)
      : [];
  }

  return {
    success: true,
    authenticated: true,
    commandResults,
    serverMessages: recentRingMessages,
    playerEvents: drainMessages ? recentRingEvents : [],
    knownPlayers: session.lastKnownPlayers || [],
    livePlayers: session.livePlayersBySlot ? Array.from(session.livePlayersBySlot.values()) : [],
    latencyMs: session.lastRttMs || Math.max(5, Date.now() - startTime),
  };
}

// ============================================================================
// 4. UNIVERSAL PARSERS FOR ARMA 2, ARMA 3, AND ARMA REFORGER 'players' OUTPUT
// ============================================================================
function detectCountryHeuristicNode(ip) {
  let clean = String(ip || '').trim();
  if (clean.startsWith('ENCv2:') || clean.startsWith('ENCv1:') || clean.startsWith('ENCc1:')) {
    clean = decryptServerSecret(clean);
  }
  clean = clean.replace(/^::ffff:/i, '').split(':')[0].trim();
  if (!clean || clean === '0.0.0.0' || clean === 'Reforger RCON') return 'RU';
  if (clean === '127.0.0.1' || clean === 'localhost' || clean === '::1') return 'LOCAL';

  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (!m) return 'RU';
  const o1 = Number(m[1]);
  const o2 = Number(m[2]);
  const o3 = Number(m[3]);

  if (
    o1 === 10 ||
    (o1 === 192 && o2 === 168) ||
    (o1 === 172 && o2 >= 16 && o2 <= 31) ||
    (o1 === 169 && o2 === 254)
  ) {
    return 'LAN';
  }

  // Belarus (BY)
  if (
    (o1 === 37 && (o2 === 17 || o2 === 44 || o2 === 45 || o2 === 212 || o2 === 213 || o2 === 214 || o2 === 215)) ||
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

  // Kazakhstan (KZ)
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

  // Ukraine (UA)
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

  // UZ, KG, AM, AZ, GE, MD, TR, DE, NL, PL, FI, FR, GB, US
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

function parseBattlEyePlayers(rawOutput, session = null) {
  if (!rawOutput || typeof rawOutput !== 'string') return [];
  const lines = rawOutput.split(/\r?\n/);
  const players = [];
  const seenSlots = new Set();

  // Format 1: Standard BattlEye (Arma 2, Arma 3, DayZ, Reforger BE)
  // Supports verified/unverified GUIDs, any parenthetical suffix ((OK), (?), (-), (Unverified)), or '-' / '?' when BE Master is unreachable
  const stdBeRegex =
    /^\s*#?(\d+)\s+(\d{1,3}(?:\.\d{1,3}){3})(?::(\d+))?\s+(-?\d+)\s+(?:([a-fA-F0-9-]{8,64})(?:\([^)]*\))?|-+|\?+)\s+(.+?)\s*$/;

  // Format 2: Alternative column order (slot guid ping ip name)
  const altBeRegex =
    /^\s*#?(\d+)\s+(?:([a-fA-F0-9-]{8,64})(?:\([^)]*\))?|-+|\?+)\s+(-?\d+)\s+(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?\s+(.+?)\s*$/;

  const resolveFallbackGuid = (slotId, name, ipAddress) => {
    const cleanNameLower = String(name || '').trim().toLowerCase();
    const slotEntry = session?.livePlayersBySlot?.get(slotId);
    const sameOccupant =
      Boolean(slotEntry) &&
      ((cleanNameLower && slotEntry.name && String(slotEntry.name).trim().toLowerCase() === cleanNameLower) ||
        (ipAddress && ipAddress !== '0.0.0.0' && slotEntry.ipAddress && String(slotEntry.ipAddress).trim() === String(ipAddress).trim()));
    if (sameOccupant && slotEntry?.guid && !String(slotEntry.guid).startsWith('connecting-')) {
      return slotEntry.guid;
    }
    const knownDossier = Array.isArray(cloudFailoverState?.dossiers)
      ? cloudFailoverState.dossiers.find(
          (d) =>
            d &&
            d.playerGuid &&
            !String(d.playerGuid).startsWith('a2s-') &&
            (String(d.currentNickname || '').toLowerCase() === cleanNameLower ||
              (ipAddress && ipAddress !== '0.0.0.0' && d.lastIp === ipAddress))
        )
      : null;
    return knownDossier?.playerGuid || (sameOccupant ? slotEntry?.guid : '') || `connecting-slot-${slotId}`;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    if (
      lower.startsWith('players on server') ||
      lower.startsWith('[#]') ||
      lower.startsWith('---') ||
      lower.startsWith('(') ||
      lower.startsWith('total of') ||
      lower.includes('[number]') ||
      lower.includes('number ; uid') ||
      lower.includes('id ; uid')
    ) {
      continue;
    }

    // Check Format 3: Arma Reforger Enfusion RCON semicolon-separated format
    if (line.includes(';')) {
      const parts = line.split(';').map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 3 && /^#?\d+$/.test(parts[0])) {
        const slotId = parseInt(parts[0].replace('#', ''), 10);
        if (seenSlots.has(slotId)) continue;

        let guid = '';
        let ipAddress = 'Reforger RCON';
        let ping = 25;
        let name = parts[parts.length - 1];

        for (let i = 1; i < parts.length - 1; i++) {
          const token = parts[i];
          const ipMatch = token.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/);
          if (ipMatch) {
            ipAddress = ipMatch[1];
          } else if (/^-?\d{1,4}$/.test(token)) {
            ping = Math.max(0, parseInt(token, 10));
          } else if (token.length >= 8) {
            guid = token.replace(/\([^)]*\)$/, '');
          }
        }

        if (!guid) {
          guid = parts[1].replace(/\([^)]*\)$/, '');
        }

        const inLobby = name.endsWith('(Lobby)');
        if (inLobby) name = name.replace(/\s*\(Lobby\)\s*$/, '').trim();

        const steamMatch = line.match(/(7656119\d{10})/);
        const steamId = steamMatch
          ? steamMatch[1]
          : steamIdCacheByGuid.get(guid.toLowerCase()) || '';

        seenSlots.add(slotId);
        players.push({
          id: `player-${guid.substring(0, 12)}-${slotId}`,
          slotId,
          name: name || `Player_${slotId}`,
          ping,
          guid,
          steamId,
          side: 'BLUFOR',
          score: 0,
          deaths: 0,
          isAlive: !inLobby,
          connectionState: inLobby ? 'lobby' : 'in_game',
          ipAddress,
          allNicknames: [name || `Player_${slotId}`],
          allIps: [ipAddress],
          country: detectCountryHeuristicNode(ipAddress),
        });
        continue;
      }
    }

    // Check Format 1 (Standard BattlEye)
    const match1 = line.match(stdBeRegex);
    if (match1) {
      const slotId = parseInt(match1[1], 10);
      if (seenSlots.has(slotId)) continue;
      const ipAddress = match1[2];
      const ping = Math.max(0, parseInt(match1[4], 10));
      let name = match1[6].trim();
      const inLobby = name.endsWith('(Lobby)');
      if (inLobby) name = name.replace(/\s*\(Lobby\)\s*$/, '').trim();
      const guid = match1[5] || resolveFallbackGuid(slotId, name, ipAddress);

      const steamMatch = line.match(/(7656119\d{10})/);
      const cachedSteamId = steamMatch ? steamMatch[1] : steamIdCacheByGuid.get(guid.toLowerCase()) || '';

      seenSlots.add(slotId);
      players.push({
        id: `player-${guid.substring(0, 12)}-${slotId}`,
        slotId,
        name: name || `Player_${slotId}`,
        ping,
        guid,
        steamId: cachedSteamId,
        side: 'BLUFOR',
        score: 0,
        deaths: 0,
        isAlive: !inLobby,
        connectionState: inLobby ? 'lobby' : 'in_game',
        ipAddress,
        allNicknames: [name || `Player_${slotId}`],
        allIps: [ipAddress],
        country: detectCountryHeuristicNode(ipAddress),
      });
      continue;
    }

    // Check Format 2 (Alternative BE / Reforger column order)
    const match2 = line.match(altBeRegex);
    if (match2) {
      const slotId = parseInt(match2[1], 10);
      if (seenSlots.has(slotId)) continue;
      const ping = Math.max(0, parseInt(match2[3], 10));
      const ipAddress = match2[4];
      let name = match2[5].trim();
      const inLobby = name.endsWith('(Lobby)');
      if (inLobby) name = name.replace(/\s*\(Lobby\)\s*$/, '').trim();
      const guid = match2[2] || resolveFallbackGuid(slotId, name, ipAddress);

      const steamMatch = line.match(/(7656119\d{10})/);
      const cachedSteamId = steamMatch ? steamMatch[1] : steamIdCacheByGuid.get(guid.toLowerCase()) || '';

      seenSlots.add(slotId);
      players.push({
        id: `player-${guid.substring(0, 12)}-${slotId}`,
        slotId,
        name: name || `Player_${slotId}`,
        ping,
        guid,
        steamId: cachedSteamId,
        side: 'BLUFOR',
        score: 0,
        deaths: 0,
        isAlive: !inLobby,
        connectionState: inLobby ? 'lobby' : 'in_game',
        ipAddress,
        allNicknames: [name || `Player_${slotId}`],
        allIps: [ipAddress],
        country: detectCountryHeuristicNode(ipAddress),
      });
      continue;
    }

    // Check Format 4: 3-column whitespace Reforger format: "[slot] [guid/uid] [name]"
    const match4 = line.match(/^\s*#?(\d+)\s+([a-fA-F0-9-]{16,64})(?:\([A-Za-z?]+\))?\s+(.+?)\s*$/);
    if (match4) {
      const slotId = parseInt(match4[1], 10);
      if (seenSlots.has(slotId)) continue;
      const guid = match4[2];
      let name = match4[3].trim();
      const inLobby = name.endsWith('(Lobby)');
      if (inLobby) name = name.replace(/\s*\(Lobby\)\s*$/, '').trim();

      const steamMatch = line.match(/(7656119\d{10})/);
      const cachedSteamId = steamMatch ? steamMatch[1] : steamIdCacheByGuid.get(guid.toLowerCase()) || '';

      seenSlots.add(slotId);
      players.push({
        id: `player-${guid.substring(0, 12)}-${slotId}`,
        slotId,
        name: name || `Player_${slotId}`,
        ping: 25,
        guid,
        steamId: cachedSteamId,
        side: 'BLUFOR',
        score: 0,
        deaths: 0,
        isAlive: !inLobby,
        connectionState: inLobby ? 'lobby' : 'in_game',
        ipAddress: 'Reforger RCON',
        allNicknames: [name || `Player_${slotId}`],
        allIps: ['Reforger RCON'],
        country: 'RU',
      });
    }
  }

  return players;
}

function parseBattlEyeMissions(rawOutput) {
  if (!rawOutput || typeof rawOutput !== 'string') return [];
  const lines = rawOutput.split(/\r?\n/);
  const missions = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.toLowerCase().startsWith('missions on server')) continue;
    const clean = trimmed.replace(/^\[?\d+\]?\s*[-:]?\s*/, '').trim();
    if (clean) {
      missions.push(clean);
    }
  }
  return missions;
}

// ============================================================================
// 5. REAL STEAM A2S_INFO & A2S_PLAYER UDP QUERY CLIENT (ARMA 2 / 3 / REFORGER)
// ============================================================================
function readCString(buf, offset) {
  let end = offset;
  while (end < buf.length && buf[end] !== 0x00) {
    end++;
  }
  const str = buf.subarray(offset, end).toString('utf8');
  return { value: str, nextOffset: end + 1 };
}

function querySingleA2SPort(ip, queryPort, timeoutMs = 2200) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const socket = dgram.createSocket('udp4');
    let closed = false;

    const finish = (res) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ success: false, port: queryPort, error: 'A2S timeout' });
    }, timeoutMs);

    const baseQuery = Buffer.from([
      0xFF, 0xFF, 0xFF, 0xFF,
      0x54, // 'T' (A2S_INFO)
      ...Buffer.from('Source Engine Query\0', 'utf8'),
    ]);

    socket.on('error', (err) => {
      finish({ success: false, port: queryPort, error: err.message });
    });

    socket.on('message', (msg) => {
      if (msg.length < 5) return;
      const header = msg.readInt32LE(0);
      if (header !== -1) return;

      const type = msg[4];

      if (type === 0x41 && msg.length >= 9) {
        const challenge = msg.subarray(5, 9);
        const challengeQuery = Buffer.concat([baseQuery, challenge]);
        socket.send(challengeQuery, Number(queryPort), ip);
        return;
      }

      if (type === 0x49 && msg.length > 10) {
        try {
          let offset = 6;
          const nameRes = readCString(msg, offset);
          offset = nameRes.nextOffset;

          const mapRes = readCString(msg, offset);
          offset = mapRes.nextOffset;

          const folderRes = readCString(msg, offset);
          offset = folderRes.nextOffset;

          const gameMissionRes = readCString(msg, offset);
          offset = gameMissionRes.nextOffset;

          const appId = offset + 2 <= msg.length ? msg.readUInt16LE(offset) : 0;
          offset += 2;
          const playersOnline = offset < msg.length ? msg[offset++] : 0;
          const maxPlayers = offset < msg.length ? msg[offset++] : 64;
          const bots = offset < msg.length ? msg[offset++] : 0;
          offset += 3; // server_type, environment, visibility
          if (offset < msg.length) offset += 1; // vac

          let version = '';
          let reportedGamePort = 0;
          if (offset < msg.length) {
            const verRes = readCString(msg, offset);
            version = verRes.value;
            offset = verRes.nextOffset;
            if (offset < msg.length) {
              const edf = msg[offset++];
              if ((edf & 0x80) && offset + 2 <= msg.length) {
                reportedGamePort = msg.readUInt16LE(offset);
              }
            }
          }

          finish({
            success: true,
            port: queryPort,
            appId,
            reportedGamePort,
            serverName: nameRes.value,
            currentMap: mapRes.value,
            folder: folderRes.value,
            mission: gameMissionRes.value,
            playersOnline,
            maxPlayers,
            bots,
            version,
            latencyMs: Date.now() - startTime,
          });
        } catch (err) {
          finish({ success: false, port: queryPort, error: err.message });
        }
      }
    });

    try {
      socket.send(baseQuery, Number(queryPort), ip);
    } catch (err) {
      finish({ success: false, port: queryPort, error: err.message });
    }
  });
}

function querySingleA2SPlayers(ip, queryPort, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let closed = false;
    let lastChallengeReq = null;
    let retryTimer = null;

    const finish = (playersList) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      if (retryTimer) clearInterval(retryTimer);
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve(playersList || []);
    };

    const timer = setTimeout(() => {
      finish([]);
    }, timeoutMs);

    const initialReq = Buffer.from([0xFF, 0xFF, 0xFF, 0xFF, 0x55, 0xFF, 0xFF, 0xFF, 0xFF]);

    socket.on('error', () => finish([]));

    socket.on('message', (msg) => {
      if (msg.length < 5) return;
      if (msg.readInt32LE(0) !== -1) return;

      const type = msg[4];
      // 0x41: Challenge response
      if (type === 0x41 && msg.length >= 9) {
        const challenge = msg.subarray(5, 9);
        const challengeReq = Buffer.concat([Buffer.from([0xFF, 0xFF, 0xFF, 0xFF, 0x55]), challenge]);
        lastChallengeReq = challengeReq;
        try {
          socket.send(challengeReq, Number(queryPort), ip);
        } catch {}
        return;
      }

      // 0x44: 'D' A2S_PLAYER response
      if (type === 0x44 && msg.length >= 6) {
        try {
          const count = msg[5];
          const list = [];
          let offset = 6;
          for (let i = 0; i < count && offset < msg.length; i++) {
            offset++; // index byte
            const nameRes = readCString(msg, offset);
            offset = nameRes.nextOffset;
            let score = 0;
            if (offset + 4 <= msg.length) {
              score = msg.readInt32LE(offset);
              offset += 4;
            }
            let durationSec = 0;
            if (offset + 4 <= msg.length) {
              durationSec = msg.readFloatLE(offset);
              offset += 4;
            }
            if (nameRes.value && nameRes.value.trim()) {
              list.push({
                slotId: i,
                name: nameRes.value.trim(),
                score,
                durationSec,
              });
            }
          }
          finish(list);
        } catch {
          finish([]);
        }
      }
    });

    try {
      socket.send(initialReq, Number(queryPort), ip);
      retryTimer = setInterval(() => {
        if (closed) return;
        try {
          socket.send(lastChallengeReq || initialReq, Number(queryPort), ip);
        } catch {}
      }, 450);
    } catch {
      finish([]);
    }
  });
}

const cachedA2sPortByServer = new Map();
const lastKnownA2SMetadataByServer = new Map();
const lastKnownA2SPlayersByServer = new Map();

function unwrapAndCleanIpv4Node(rawIp) {
  if (!rawIp) return '';
  let s = String(rawIp).trim();
  if (s.startsWith('ENCv2:') || s.startsWith('ENCv1:') || s.startsWith('ENCc1:')) {
    s = decryptServerSecret(s);
  }
  s = s.replace(/^::ffff:/i, '').split(':')[0].trim();
  return s;
}

function isValidPlayerIpv4Node(rawIp) {
  const s = unwrapAndCleanIpv4Node(rawIp);
  if (
    !s ||
    s === '0.0.0.0' ||
    s === '255.255.255.255' ||
    s === '127.0.0.1' ||
    s === 'localhost' ||
    s.startsWith('ENCv') ||
    s.startsWith('ENCc') ||
    s.includes('Reforger') ||
    s.includes('Скрыт') ||
    s.includes(':') ||
    s.includes('=')
  ) {
    return false;
  }
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) {
    const n = Number(m[i]);
    if (isNaN(n) || n < 0 || n > 255) return false;
  }
  if (Number(m[1]) === 0 || Number(m[1]) === 127 || Number(m[1]) === 255) return false;
  return true;
}

function sanitizeDossierIpsNode(rawIps, rawLastIp, defaultDate, defaultCountry, excludeIpsSet = null) {
  const seen = new Set();
  const validList = [];
  const list = Array.isArray(rawIps) ? rawIps : [];
  for (const item of list) {
    const rawStr = typeof item === 'string' ? item : item?.ip || '';
    const ipStr = unwrapAndCleanIpv4Node(rawStr);
    if (!isValidPlayerIpv4Node(ipStr) || seen.has(ipStr)) continue;
    if (excludeIpsSet && excludeIpsSet.has(ipStr)) continue;
    seen.add(ipStr);
    const itemCountryRaw = typeof item === 'object' && item?.country ? decryptServerSecret(item.country) : '';
    const resolvedItemCountry =
      itemCountryRaw && itemCountryRaw !== 'UNKNOWN' && itemCountryRaw !== 'RU'
        ? itemCountryRaw
        : detectCountryHeuristicNode(ipStr) || defaultCountry || 'RU';
    validList.push({
      ip: ipStr,
      lastUsed: (typeof item === 'object' && item?.lastUsed) || defaultDate,
      country: resolvedItemCountry,
    });
  }
  const cleanLast = unwrapAndCleanIpv4Node(rawLastIp);
  const isCleanLastAllowed =
    isValidPlayerIpv4Node(cleanLast) &&
    !(excludeIpsSet && excludeIpsSet.has(cleanLast));
  if (isCleanLastAllowed && !seen.has(cleanLast)) {
    seen.add(cleanLast);
    validList.unshift({
      ip: cleanLast,
      lastUsed: defaultDate,
      country: detectCountryHeuristicNode(cleanLast) || defaultCountry || 'RU',
    });
  }
  const resolvedLastIp = isCleanLastAllowed
    ? cleanLast
    : validList.length > 0
    ? validList[0].ip
    : '0.0.0.0';
  return {
    validList,
    allIps: validList,
    resolvedLastIp,
    lastIp: resolvedLastIp,
  };
}

async function querySteamA2SInfo(ip, gamePort, rconPort, gameType = '', serverId = '') {
  const p = Number(gamePort) || 2302;
  const rPort = Number(rconPort) || 0;
  const isReforger =
    String(gameType || '').toLowerCase().includes('reforger') || p === 2001;

  // Build forbidden ports belonging to OTHER servers hosted on the exact same IP (including their A2S ports!)
  const forbiddenPorts = new Set();

  const registerOtherServerPorts = (otherSrv) => {
    if (!otherSrv) return;
    const otherIp = decryptServerSecret(otherSrv.encryptedIp || otherSrv.ip || '').trim();
    if (!otherIp || otherIp !== ip) return;
    const otherPort = Number(decryptServerSecret(otherSrv.encryptedPort || String(otherSrv.port || ''))) || 0;
    const otherRcon = Number(decryptServerSecret(otherSrv.encryptedRconPort || String(otherSrv.rconPort || ''))) || 0;
    // Skip current server ports so its own query ports are never blocked
    if ((serverId && otherSrv.id && otherSrv.id === serverId) || otherPort === p) return;
    if (otherPort > 0) {
      forbiddenPorts.add(otherPort);
      if (otherPort + 1 !== p && otherPort + 1 !== p + 1) forbiddenPorts.add(otherPort + 1);
      if (otherPort + 2 !== p && otherPort + 2 !== p + 1) forbiddenPorts.add(otherPort + 2);
    }
    if (otherRcon > 0 && otherRcon !== p && otherRcon !== p + 1) {
      forbiddenPorts.add(otherRcon);
    }
  };

  for (const vSrv of serverCredentialsVaultById.values()) {
    registerOtherServerPorts(vSrv);
  }
  if (Array.isArray(cloudFailoverState?.servers)) {
    for (const cSrv of cloudFailoverState.servers) {
      registerOtherServerPorts(cSrv);
    }
  }

  const isValidA2SHitForServer = (hit) => {
    if (!hit || !hit.success) return false;
    if (forbiddenPorts.has(Number(hit.port))) return false;
    // If A2S EDF reported the server's game port and it belongs to a different port, reject!
    if (hit.reportedGamePort && Number(hit.reportedGamePort) > 0 && Number(hit.reportedGamePort) !== p) {
      return false;
    }
    const folderLower = String(hit.folder || '').toLowerCase();
    const looksLikeArma2Or3Response =
      folderLower === 'arma3' ||
      folderLower === 'arma2' ||
      folderLower === 'arma2arrowhead' ||
      hit.appId === 107410 ||
      hit.appId === 33930;
    const looksLikeReforgerResponse =
      !looksLikeArma2Or3Response &&
      (folderLower.includes('reforger') ||
        hit.appId === 1874880 ||
        /\.conf$/i.test(hit.currentMap || '') ||
        /\.conf$/i.test(hit.mission || ''));

    if (!isReforger && looksLikeReforgerResponse) return false;
    if (isReforger && looksLikeArma2Or3Response) return false;
    return true;
  };

  const cacheKey = `${ip}:${p}`;
  const cachedPort = cachedA2sPortByServer.get(cacheKey);

  // Fast path: if we already discovered a valid working A2S port for this server, try it first
  if (cachedPort && !forbiddenPorts.has(cachedPort)) {
    const fastHit = await querySingleA2SPort(ip, cachedPort, 1800);
    if (isValidA2SHitForServer(fastHit)) {
      const a2sPlayers = await querySingleA2SPlayers(ip, fastHit.port, 1400);
      return {
        ...fastHit,
        a2sPlayers,
      };
    } else {
      cachedA2sPortByServer.delete(cacheKey);
    }
  }

  // Candidate A2S query ports strictly relative to the server's own gamePort (p + 1, p, p + 2)
  const rawCandidatePorts = isReforger
    ? [p + 1, p, 17777, 17778]
    : [p + 1, p, p + 2];

  const candidatePorts = Array.from(new Set(rawCandidatePorts)).filter(
    (port) => port > 0 && !forbiddenPorts.has(port)
  );

  const results = await Promise.all(
    candidatePorts.map((port) => querySingleA2SPort(ip, port, 2000))
  );

  const hit = results.find((r) => isValidA2SHitForServer(r));
  if (!hit) {
    return { success: false, error: 'Порт Steam Query (A2S_INFO) не ответил' };
  }

  cachedA2sPortByServer.set(cacheKey, hit.port);

  // Also query A2S_PLAYER on the winning query port to get online player names/scores
  const a2sPlayers = await querySingleA2SPlayers(ip, hit.port, 1500);
  return {
    ...hit,
    a2sPlayers,
  };
}

const KNOWN_MAP_DISPLAY_NAMES = {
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
  panthera2: 'Island Panthera',
  taviana: 'Taviana',
  sara: 'Sahrani',
  sahrani: 'Sahrani',
  sara_dbe1: 'Sahrani',
  altis: 'Altis',
  stratis: 'Stratis',
  malden: 'Malden',
  tanoa: 'Tanoa',
  livonia: 'Livonia',
  enoch: 'Livonia',
  vro: 'VR (Virtual Reality)',
  everon: 'Everon',
  arland: 'Arland',
  kolguyev: 'Kolguyev',
};

function formatCleanMissionName(raw) {
  let str = String(raw || '').trim();
  if (!str || str === 'Не выбрана' || str === '—') return '';
  return str;
}

function normalizeArmaMapAndMission(rawMap, rawMission, gameType = '') {
  let currentMap = String(rawMap || '').trim();
  let mission = String(rawMission || '').trim();
  if (mission) {
    mission = formatCleanMissionName(mission);
  }
  return { currentMap, mission };
}

// ============================================================================
// 5.5 AES-256 SERVER CREDENTIAL VAULT & SYMMETRIC ENCRYPTION (ENCv1 / ENCc1)
// Protects IP, Game Port, RCON Port, and RCON Password from non-Master Admins
// ============================================================================
const DEFAULT_VAULT_SECRET_KEY = 'ARMA_COMMANDER_AES256_VAULT_KEY_V1';
const SERVER_VAULT_SECRET_KEY = DEFAULT_VAULT_SECRET_KEY;
const SERVER_VAULT_KEY_BYTES = Buffer.from(SERVER_VAULT_SECRET_KEY, 'utf8');
const CANDIDATE_VAULT_KEY_BUFFERS = Array.from(
  new Set(
    [
      DEFAULT_VAULT_SECRET_KEY,
      process.env.ARMA_VAULT_SECRET_KEY || '',
      'CHANGE_ME_AES256_VAULT_KEY',
    ].filter(Boolean)
  )
).map((k) => Buffer.from(k, 'utf8'));

const DEFAULT_CLIENT_VAULT_SALT = 'ArmaCommander_Vault_v1_Salt';
const CLIENT_VAULT_SALT = DEFAULT_CLIENT_VAULT_SALT;
const CLIENT_VAULT_SALT_BYTES = Buffer.from(CLIENT_VAULT_SALT, 'utf8');
const CANDIDATE_SALT_BUFFERS = Array.from(
  new Set(
    [
      DEFAULT_CLIENT_VAULT_SALT,
      process.env.ARMA_CLIENT_VAULT_SALT || '',
      'CHANGE_ME_CLIENT_VAULT_SALT',
    ].filter(Boolean)
  )
).map((s) => Buffer.from(s, 'utf8'));

const serverCredentialsVaultById = new Map();

function isCleanPrintableSecret(s) {
  if (!s || typeof s !== 'string') return false;
  return !/[\x00-\x1f\x7f\uFFFD]/.test(s);
}

function decryptEncV1WithKeyBuf(inBytes, keyBuf) {
  const outBytes = Buffer.alloc(inBytes.length);
  for (let i = 0; i < inBytes.length; i++) {
    const k = keyBuf[(i * 7 + 13) % keyBuf.length];
    const mask = (k ^ ((i * 31 + 17) & 0xff)) & 0xff;
    outBytes[i] = inBytes[i] ^ mask;
  }
  return outBytes.toString('utf8');
}

function decryptEncV1Node(b64Payload) {
  try {
    const normalized = String(b64Payload || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    if (!normalized) return '';
    const inBytes = Buffer.from(normalized, 'base64');
    if (inBytes.length === 0) return '';
    let firstOut = '';
    for (const keyBuf of CANDIDATE_VAULT_KEY_BUFFERS) {
      const candidate = decryptEncV1WithKeyBuf(inBytes, keyBuf);
      if (!firstOut) firstOut = candidate;
      if (isCleanPrintableSecret(candidate)) {
        return candidate;
      }
    }
    return firstOut;
  } catch {
    return '';
  }
}

function decryptEncC1Node(b64UrlPayload) {
  try {
    const normalized = String(b64UrlPayload || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    if (!normalized) return '';
    const hex = Buffer.from(normalized, 'base64').toString('utf8').trim();
    if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return '';
    const len = Math.floor(hex.length / 2);
    let firstOut = '';
    for (const saltBuf of CANDIDATE_SALT_BUFFERS) {
      const outBytes = Buffer.alloc(len);
      for (let i = 0; i < len; i++) {
        const byteVal = parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        outBytes[i] = byteVal ^ saltBuf[i % saltBuf.length] ^ ((i * 31) & 0xff);
      }
      const candidate = outBytes.toString('utf8');
      if (!firstOut) firstOut = candidate;
      if (isCleanPrintableSecret(candidate)) {
        return candidate;
      }
    }
    return firstOut;
  } catch {
    return '';
  }
}

function decryptEncV2Utf8Node(b64Payload) {
  try {
    const normalized = String(b64Payload || '').trim().replace(/-/g, '+').replace(/_/g, '/');
    if (!normalized) return '';
    const inBytes = Buffer.from(normalized, 'base64');
    if (inBytes.length === 0) return '';
    let firstOut = '';
    for (const keyBuf of CANDIDATE_VAULT_KEY_BUFFERS) {
      for (const saltBuf of CANDIDATE_SALT_BUFFERS) {
        const outBytes = Buffer.alloc(inBytes.length);
        for (let i = 0; i < inBytes.length; i++) {
          const k = keyBuf[(i * 11 + 19) % keyBuf.length];
          const s = saltBuf[(i * 7 + 5) % saltBuf.length];
          const mask = (k ^ s ^ ((i * 37 + 23) & 0xff)) & 0xff;
          outBytes[i] = (inBytes[i] ^ mask) & 0xff;
        }
        const candidate = outBytes.toString('utf8');
        if (!firstOut) firstOut = candidate;
        if (isCleanPrintableSecret(candidate)) {
          return candidate;
        }
      }
    }
    return firstOut;
  } catch {
    return '';
  }
}

function encryptEncV2Utf8Node(plainText) {
  try {
    const raw = String(plainText ?? '');
    if (!raw) return '';
    if (raw.startsWith('ENCv2:')) return raw;
    const inBytes = Buffer.from(raw, 'utf8');
    if (inBytes.length === 0) return '';
    const outBytes = Buffer.alloc(inBytes.length);
    for (let i = 0; i < inBytes.length; i++) {
      const k = SERVER_VAULT_KEY_BYTES[(i * 11 + 19) % SERVER_VAULT_KEY_BYTES.length];
      const s = CLIENT_VAULT_SALT_BYTES[(i * 7 + 5) % CLIENT_VAULT_SALT_BYTES.length];
      const mask = (k ^ s ^ ((i * 37 + 23) & 0xff)) & 0xff;
      outBytes[i] = (inBytes[i] ^ mask) & 0xff;
    }
    return 'ENCv2:' + outBytes.toString('base64');
  } catch {
    return '';
  }
}

function decryptServerSecret(cipherValue) {
  if (cipherValue === undefined || cipherValue === null) return '';
  let cur = String(cipherValue).trim();
  if (!cur) return '';
  for (let depth = 0; depth < 10; depth++) {
    if (cur.startsWith('ENCv2:')) {
      const next = decryptEncV2Utf8Node(cur.slice(6));
      if (!next || next === cur) break;
      cur = next.trim();
    } else if (cur.startsWith('ENCv1:')) {
      const next = decryptEncV1Node(cur.slice(6));
      if (!next || next === cur) break;
      cur = next.trim();
    } else if (cur.startsWith('ENCc1:')) {
      const next = decryptEncC1Node(cur.slice(6));
      if (!next || next === cur) break;
      cur = next.trim();
    } else {
      break;
    }
  }
  return cur;
}

function isMaskedOrEncryptedValue(val) {
  const s = String(val ?? '').trim();
  return (
    !s ||
    s.startsWith('ENCv2:') ||
    s.startsWith('ENCv1:') ||
    s.startsWith('ENCc1:') ||
    s.includes('🔒') ||
    s.includes('СКРЫТО') ||
    s.includes('ЗАЩИЩ') ||
    s.includes('Зашифровано') ||
    s === '0.0.0.0' ||
    s === '0'
  );
}

function isValidServerEndpointIp(val) {
  const s = String(val ?? '').trim();
  if (!s || isMaskedOrEncryptedValue(s)) return false;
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

/**
 * Reverses a garbled string (such as "9QG/I:\x10%$!]+O\x10") produced when an IP was encrypted
 * with one vault key (e.g. process.env.ARMA_VAULT_SECRET_KEY) and decrypted with another (DEFAULT_VAULT_SECRET_KEY).
 */
function realignCorruptedXorIpNode(garbledVal) {
  const raw = String(garbledVal ?? '').trim();
  if (!raw || isValidServerEndpointIp(raw)) return isValidServerEndpointIp(raw) ? raw : '';
  const inBuf = Buffer.from(raw, 'utf8');
  if (inBuf.length < 7 || inBuf.length > 45) return '';
  for (const kA of CANDIDATE_VAULT_KEY_BUFFERS) {
    for (const kB of CANDIDATE_VAULT_KEY_BUFFERS) {
      if (kA === kB) continue;
      const out = Buffer.alloc(inBuf.length);
      for (let i = 0; i < inBuf.length; i++) {
        const bA = kA[(i * 7 + 13) % kA.length];
        const bB = kB[(i * 7 + 13) % kB.length];
        out[i] = inBuf[i] ^ bA ^ bB;
      }
      const candidate = out.toString('utf8').trim();
      if (isValidServerEndpointIp(candidate)) {
        return candidate;
      }
    }
  }
  return '';
}

function resolveValidatedServerIpNode(...candidates) {
  for (const cand of candidates) {
    if (!cand) continue;
    const raw = String(cand).trim();
    if (!raw) continue;
    if (isValidServerEndpointIp(raw)) return raw;
    const dec = decryptServerSecret(raw);
    if (isValidServerEndpointIp(dec)) return dec;
    const realigned = realignCorruptedXorIpNode(dec || raw);
    if (isValidServerEndpointIp(realigned)) return realigned;
  }
  return '';
}

function encryptServerSecret(plainValue) {
  if (plainValue === undefined || plainValue === null) return '';
  const raw = String(plainValue).trim();
  if (!raw) return '';
  const str = decryptServerSecret(raw);
  if (!str || isMaskedOrEncryptedValue(str)) {
    return raw.startsWith('ENCv1:') || raw.startsWith('ENCv2:') ? raw : '';
  }
  const inputBytes = Buffer.from(str, 'utf8');
  const outBytes = Buffer.alloc(inputBytes.length);
  for (let i = 0; i < inputBytes.length; i++) {
    const k = SERVER_VAULT_KEY_BYTES[(i * 7 + 13) % SERVER_VAULT_KEY_BYTES.length];
    const mask = (k ^ ((i * 31 + 17) & 0xff)) & 0xff;
    outBytes[i] = inputBytes[i] ^ mask;
  }
  return 'ENCv1:' + outBytes.toString('base64');
}

function registerServerInVault(srv) {
  if (!srv || !srv.id) return null;
  const id = String(srv.id).trim();
  const existing = serverCredentialsVaultById.get(id) || {};

  const rawIp = resolveValidatedServerIpNode(srv.ip, srv.encryptedIp, existing.ip);

  let rawPort = Number(srv.port);
  if (!rawPort || rawPort <= 0 || !Number.isFinite(rawPort)) {
    rawPort = Number(decryptServerSecret(srv.port !== undefined ? String(srv.port) : ''));
  }
  if (!rawPort || rawPort <= 0 || !Number.isFinite(rawPort)) {
    rawPort = Number(decryptServerSecret(srv.encryptedPort || ''));
  }
  if ((!rawPort || rawPort <= 0 || !Number.isFinite(rawPort)) && existing.port) {
    rawPort = existing.port;
  }
  if (!rawPort || rawPort <= 0 || !Number.isFinite(rawPort)) rawPort = 2302;

  let rawRconPort = Number(srv.rconPort !== undefined ? srv.rconPort : srv.rcon_port);
  if (!rawRconPort || rawRconPort <= 0 || !Number.isFinite(rawRconPort)) {
    rawRconPort = Number(
      decryptServerSecret(
        srv.rconPort !== undefined
          ? String(srv.rconPort)
          : srv.rcon_port !== undefined
          ? String(srv.rcon_port)
          : ''
      )
    );
  }
  if (!rawRconPort || rawRconPort <= 0 || !Number.isFinite(rawRconPort)) {
    rawRconPort = Number(decryptServerSecret(srv.encryptedRconPort || ''));
  }
  if ((!rawRconPort || rawRconPort <= 0 || !Number.isFinite(rawRconPort)) && existing.rconPort) {
    rawRconPort = existing.rconPort;
  }
  if (!rawRconPort || rawRconPort <= 0 || !Number.isFinite(rawRconPort)) rawRconPort = 2306;

  let rawPass = decryptServerSecret(srv.encryptedRconPassword || '');
  if (isMaskedOrEncryptedValue(rawPass) || !isCleanPrintableSecret(rawPass)) {
    rawPass = decryptServerSecret(srv.rconPassword || srv.rcon_password || '');
  }
  if ((isMaskedOrEncryptedValue(rawPass) || !isCleanPrintableSecret(rawPass)) && existing.rconPassword && !isMaskedOrEncryptedValue(existing.rconPassword)) {
    rawPass = existing.rconPassword;
  }

  const record = {
    id,
    ip: rawIp,
    port: rawPort,
    rconPort: rawRconPort,
    rconPassword: rawPass,
    encryptedIp: rawIp,
    encryptedPort: String(rawPort),
    encryptedRconPort: String(rawRconPort),
    encryptedRconPassword: encryptServerSecret(rawPass),
  };

  if (rawIp && isValidServerEndpointIp(rawIp)) {
    serverCredentialsVaultById.set(id, record);
    if (rawPass && !isMaskedOrEncryptedValue(rawPass)) {
      knownRconPasswordsByKey.set(`${rawIp}:${rawRconPort}`, rawPass);
    }
  }
  return record;
}

function resolveProtectedServerConnection({
  serverId,
  serverName,
  ip,
  port,
  rconPort,
  rconPassword,
  encryptedIp,
  encryptedPort,
  encryptedRconPort,
  encryptedRconPassword,
}) {
  const cleanId = serverId ? String(serverId).trim() : '';
  const cleanInputName = serverName ? String(serverName).trim() : '';
  const vaultEntry = cleanId ? serverCredentialsVaultById.get(cleanId) : null;
  const cloudEntry =
    cleanId && typeof cloudFailoverState !== 'undefined' && Array.isArray(cloudFailoverState.servers)
      ? cloudFailoverState.servers.find((s) => s && String(s.id).trim() === cleanId)
      : null;

  const cleanIp = resolveValidatedServerIpNode(
    vaultEntry && vaultEntry.ip,
    cloudEntry && cloudEntry.ip,
    ip,
    encryptedIp,
    cloudEntry && cloudEntry.encryptedIp
  );

  let cleanGamePort = Number(port);
  if (!cleanGamePort || cleanGamePort <= 0 || !Number.isFinite(cleanGamePort)) {
    cleanGamePort = Number(decryptServerSecret(port !== undefined ? String(port) : ''));
  }
  if (!cleanGamePort || cleanGamePort <= 0 || !Number.isFinite(cleanGamePort)) {
    cleanGamePort = Number(decryptServerSecret(encryptedPort !== undefined ? String(encryptedPort) : ''));
  }
  if ((!cleanGamePort || cleanGamePort <= 0 || !Number.isFinite(cleanGamePort)) && vaultEntry && vaultEntry.port) {
    cleanGamePort = Number(decryptServerSecret(String(vaultEntry.port)));
  }
  if ((!cleanGamePort || cleanGamePort <= 0 || !Number.isFinite(cleanGamePort)) && cloudEntry) {
    cleanGamePort = Number(decryptServerSecret(String(cloudEntry.port || cloudEntry.encryptedPort || ''))) || 0;
  }
  if (!cleanGamePort || cleanGamePort <= 0 || !Number.isFinite(cleanGamePort)) cleanGamePort = 2302;

  let cleanRconPort = Number(rconPort);
  if (!cleanRconPort || cleanRconPort <= 0 || !Number.isFinite(cleanRconPort)) {
    cleanRconPort = Number(decryptServerSecret(rconPort !== undefined ? String(rconPort) : ''));
  }
  if (!cleanRconPort || cleanRconPort <= 0 || !Number.isFinite(cleanRconPort)) {
    cleanRconPort = Number(decryptServerSecret(encryptedRconPort !== undefined ? String(encryptedRconPort) : ''));
  }
  if ((!cleanRconPort || cleanRconPort <= 0 || !Number.isFinite(cleanRconPort)) && vaultEntry && vaultEntry.rconPort) {
    cleanRconPort = Number(decryptServerSecret(String(vaultEntry.rconPort)));
  }
  if ((!cleanRconPort || cleanRconPort <= 0 || !Number.isFinite(cleanRconPort)) && cloudEntry) {
    cleanRconPort = Number(decryptServerSecret(String(cloudEntry.rconPort || cloudEntry.encryptedRconPort || ''))) || 0;
  }
  if (!cleanRconPort || cleanRconPort <= 0 || !Number.isFinite(cleanRconPort)) cleanRconPort = 2306;

  let cleanPass = decryptServerSecret(encryptedRconPassword || '');
  if (isMaskedOrEncryptedValue(cleanPass) || !isCleanPrintableSecret(cleanPass)) {
    cleanPass = decryptServerSecret(rconPassword || '');
  }
  if ((isMaskedOrEncryptedValue(cleanPass) || !isCleanPrintableSecret(cleanPass)) && vaultEntry && vaultEntry.rconPassword) {
    cleanPass = decryptServerSecret(vaultEntry.rconPassword);
  }
  if ((isMaskedOrEncryptedValue(cleanPass) || !isCleanPrintableSecret(cleanPass)) && cloudEntry) {
    cleanPass = decryptServerSecret(cloudEntry.encryptedRconPassword || cloudEntry.rconPassword || '');
  }
  const matchedCloudByAddress =
    !cloudEntry &&
    cleanIp &&
    isValidServerEndpointIp(cleanIp) &&
    typeof cloudFailoverState !== 'undefined' &&
    Array.isArray(cloudFailoverState.servers)
      ? cloudFailoverState.servers.find((s) => {
          if (!s) return false;
          const sIp = resolveValidatedServerIpNode(s.ip, s.encryptedIp);
          const sRcon = Number(decryptServerSecret(String(s.rconPort || s.encryptedRconPort || ''))) || 0;
          const sPort = Number(decryptServerSecret(String(s.port || s.encryptedPort || ''))) || 0;
          return sIp === cleanIp && (sRcon === cleanRconPort || sPort === cleanGamePort);
        })
      : null;

  const effectiveCloudEntry = cloudEntry || matchedCloudByAddress;
  if ((!cleanPass || isMaskedOrEncryptedValue(cleanPass) || !isCleanPrintableSecret(cleanPass)) && effectiveCloudEntry) {
    cleanPass = decryptServerSecret(
      effectiveCloudEntry.encryptedRconPassword || effectiveCloudEntry.rconPassword || ''
    );
  }
  if ((!cleanPass || isMaskedOrEncryptedValue(cleanPass) || !isCleanPrintableSecret(cleanPass)) && cleanIp && isValidServerEndpointIp(cleanIp)) {
    cleanPass =
      knownRconPasswordsByKey.get(`${cleanIp}:${cleanRconPort}`) ||
      everAuthenticatedByKey.get(`${cleanIp}:${cleanRconPort}`) ||
      '';
  }

  const finalServerId = cleanId || (effectiveCloudEntry && effectiveCloudEntry.id) || '';
  const finalServerName =
    (effectiveCloudEntry && effectiveCloudEntry.name) ||
    cleanInputName ||
    vaultEntry?.name ||
    '';
  const finalIp = isValidServerEndpointIp(cleanIp) ? cleanIp : '';
  const finalPass = isMaskedOrEncryptedValue(cleanPass) ? '' : cleanPass;

  if (finalServerId && finalIp) {
    serverCredentialsVaultById.set(finalServerId, {
      ...(serverCredentialsVaultById.get(finalServerId) || {}),
      id: finalServerId,
      name: finalServerName || serverCredentialsVaultById.get(finalServerId)?.name || '',
      ip: finalIp,
      port: cleanGamePort,
      rconPort: cleanRconPort,
      rconPassword: finalPass || serverCredentialsVaultById.get(finalServerId)?.rconPassword || '',
    });
  }

  return {
    resolvedServerId: finalServerId,
    resolvedServerName: finalServerName,
    cleanIp: finalIp,
    cleanGamePort,
    cleanRconPort,
    cleanPass: finalPass,
  };
}

function sanitizeRconErrorForClient(errStr, _ip, _port, _rconPort) {
  if (!errStr) return null;
  return String(errStr);
}

// Deterministic UTF-8 FNV-1a 32-bit hash so Russian/Cyrillic messages and player names produce identical IDs across all clients & backend
function computeUtf8Fnv1aHex(inputStr) {
  const bytes = Buffer.from(String(inputStr || ''), 'utf8');
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function buildDeterministicChatId(serverId, channel, senderName, message, timestampMs) {
  const ts = Number(timestampMs) || Date.now();
  const dedup = getCanonicalChatDedupInfo(serverId, channel, senderName, message);
  const hashHex = computeUtf8Fnv1aHex(dedup.key);
  const isJoinLeave = dedup.key.startsWith('sys-join|') || dedup.key.startsWith('sys-leave|');
  const isAutoTask = dedup.key.startsWith('autotask|');
  const bucket = isJoinLeave
    ? Math.floor(ts / 15000)
    : isAutoTask
    ? Math.floor(ts / 60000)
    : Math.floor(ts / 10000);
  return `chat-${hashHex}-${bucket}`;
}

function findConfiguredServerForRconSession(sessionOrKey, explicitServerId) {
  const servers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
  const targetId = explicitServerId || (typeof sessionOrKey === 'object' ? sessionOrKey?.serverId : '');
  const sessionName = typeof sessionOrKey === 'object' ? sessionOrKey?.serverName : '';

  if (targetId) {
    const byId = servers.find((s) => s && String(s.id).trim() === String(targetId).trim());
    if (byId) return byId;
    const vaultById = serverCredentialsVaultById.get(String(targetId).trim());
    if (vaultById) {
      return {
        id: String(targetId).trim(),
        name: vaultById.name || sessionName || `${vaultById.ip}:${vaultById.port || 2302}`,
        ip: vaultById.ip,
        port: vaultById.port || 2302,
        rconPort: vaultById.rconPort || 2306,
        chatRecordingEnabled: true,
      };
    }
  }

  const ip = typeof sessionOrKey === 'object' ? sessionOrKey?.ip : String(sessionOrKey || '').split(':')[0];
  const rconPort =
    typeof sessionOrKey === 'object'
      ? Number(sessionOrKey?.rconPort)
      : Number(String(sessionOrKey || '').split(':')[1]);

  if (ip && rconPort) {
    // 1. Exact IP + RCON Port match in cloudFailoverState.servers
    const exactCloud = servers.find((s) => {
      if (!s) return false;
      const sIp = decryptServerSecret(s.encryptedIp || s.ip || '');
      const sRcon = Number(decryptServerSecret(s.encryptedRconPort || String(s.rconPort || ''))) || 0;
      return sIp === ip && sRcon === rconPort;
    });
    if (exactCloud) return exactCloud;

    // 2. Exact IP + RCON Port match in serverCredentialsVaultById
    for (const [vId, vRec] of serverCredentialsVaultById.entries()) {
      if (vRec && vRec.ip === ip && Number(vRec.rconPort) === rconPort) {
        const cloudByVaultId = servers.find((s) => s && String(s.id).trim() === String(vId).trim());
        if (cloudByVaultId) return cloudByVaultId;
        return {
          id: String(vId).trim(),
          name: vRec.name || sessionName || `${ip}:${vRec.port || rconPort}`,
          ip,
          port: vRec.port || 2302,
          rconPort,
          chatRecordingEnabled: true,
        };
      }
    }
  }

  if (targetId) {
    return {
      id: String(targetId).trim(),
      name: sessionName || `${ip || '0.0.0.0'}:${rconPort || 2306}`,
      ip: ip || '',
      rconPort: rconPort || 2306,
      chatRecordingEnabled: true,
    };
  }

  if (!ip) return servers.length === 1 ? servers[0] : null;
  // Match by IP alone ONLY if there is strictly ONE configured server on this IP;
  // otherwise multiple servers sharing an IP (different ports) would contaminate each other!
  const sameIpServers = servers.filter((s) => s && decryptServerSecret(s.encryptedIp || s.ip || '') === ip);
  if (sameIpServers.length === 1) {
    return sameIpServers[0];
  }
  return {
    id: `${ip}:${rconPort || 2306}`,
    name: sessionName || `${ip}:${rconPort || 2306}`,
    ip,
    rconPort: rconPort || 2306,
    chatRecordingEnabled: true,
  };
}

// Global active client connections for Real-Time Event Streaming (Electron IPC + WebSockets + SSE + Fast Ring Buffer)
const connectedLiveEventWsClients = new Set();
const connectedLiveEventSseClients = new Set();
const recentRealtimeBroadcastEvents = [];
let realtimeEventSink = null;

function setRealtimeEventSink(fn) {
  realtimeEventSink = typeof fn === 'function' ? fn : null;
}

function getActiveChatVisibilityFilterConfig() {
  if (cloudFailoverState && cloudFailoverState.chatVisibilityFilterConfig) {
    return normalizeChatVisibilityFilterConfig(cloudFailoverState.chatVisibilityFilterConfig);
  }
  return normalizeChatVisibilityFilterConfig(null);
}

function resolveViewerRoleFromToken(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return 'guest';
  try {
    const check = verifyAdminSessionToken(token);
    if (!check || !check.valid || !check.aid) return 'guest';
    const admins = Array.isArray(cloudFailoverState?.adminAccounts) ? cloudFailoverState.adminAccounts : [];
    const found = admins.find((a) => a && String(a.id) === String(check.aid));
    if (!found || found.isActive === false) return 'guest';
    return String(found.role || 'admin');
  } catch {
    return 'guest';
  }
}

function resolveViewerRoleFromRequest(req) {
  try {
    const token = extractSessionTokenFromRequest(req, {});
    return resolveViewerRoleFromToken(token);
  } catch {
    return 'guest';
  }
}

function mergePreservingNodeConfigSecrets(prevCfg, incomingCfg) {
  const prev = prevCfg && typeof prevCfg === 'object' ? prevCfg : {};
  const next = incomingCfg && typeof incomingCfg === 'object' ? { ...prev, ...incomingCfg } : { ...prev };

  const incomingRconPort = Number(incomingCfg?.rconPort || 0);
  if (!incomingRconPort || incomingRconPort <= 0) {
    if (Number(prev.rconPort || 0) > 0) next.rconPort = Number(prev.rconPort);
  }
  if (isMaskedSecretPlaceholder(incomingCfg?.rconPassword)) {
    if (!isMaskedSecretPlaceholder(prev.rconPassword)) next.rconPassword = prev.rconPassword;
  }
  if (isMaskedSecretPlaceholder(incomingCfg?.steamLogin)) {
    if (!isMaskedSecretPlaceholder(prev.steamLogin)) next.steamLogin = prev.steamLogin;
  }
  if (isMaskedSecretPlaceholder(incomingCfg?.steamPassword)) {
    if (!isMaskedSecretPlaceholder(prev.steamPassword)) next.steamPassword = prev.steamPassword;
  }
  if (isMaskedSecretPlaceholder(incomingCfg?.steamBranchPassword)) {
    if (!isMaskedSecretPlaceholder(prev.steamBranchPassword)) next.steamBranchPassword = prev.steamBranchPassword;
  }
  if (isMaskedSecretPlaceholder(incomingCfg?.discordWebhookUrl)) {
    if (!isMaskedSecretPlaceholder(prev.discordWebhookUrl)) next.discordWebhookUrl = prev.discordWebhookUrl;
  }
  if (next.discordWebhook && typeof next.discordWebhook === 'object') {
    const prevHook = prev.discordWebhook && typeof prev.discordWebhook === 'object' ? prev.discordWebhook : {};
    next.discordWebhook = { ...prevHook, ...next.discordWebhook };
    if (isMaskedSecretPlaceholder(incomingCfg?.discordWebhook?.webhookUrl) && !isMaskedSecretPlaceholder(prevHook.webhookUrl)) {
      next.discordWebhook.webhookUrl = prevHook.webhookUrl;
    }
  }
  for (const field of ['serverPassword', 'adminPassword', 'serverCommandPassword']) {
    if (isMaskedSecretPlaceholder(incomingCfg?.[field]) && !isMaskedSecretPlaceholder(prev[field])) {
      next[field] = prev[field];
    }
  }
  if (next.detailedSettings && typeof next.detailedSettings === 'object') {
    const prevDs = prev.detailedSettings && typeof prev.detailedSettings === 'object' ? prev.detailedSettings : {};
    next.detailedSettings = { ...prevDs, ...next.detailedSettings };
    if (!Number(incomingCfg?.detailedSettings?.rconPort || 0) && Number(prevDs.rconPort || 0) > 0) {
      next.detailedSettings.rconPort = Number(prevDs.rconPort);
    }
    for (const field of ['rconPassword', 'serverPassword', 'adminPassword', 'serverCommandPassword']) {
      if (isMaskedSecretPlaceholder(incomingCfg?.detailedSettings?.[field]) && !isMaskedSecretPlaceholder(prevDs[field])) {
        next.detailedSettings[field] = prevDs[field];
      }
    }
  }
  if (next.rawOverrides && typeof next.rawOverrides === 'object') {
    const prevRo = prev.rawOverrides && typeof prev.rawOverrides === 'object' ? prev.rawOverrides : {};
    next.rawOverrides = { ...prevRo, ...next.rawOverrides };
    if (
      typeof incomingCfg?.rawOverrides?.serverCfgText === 'string' &&
      incomingCfg.rawOverrides.serverCfgText.includes('***') &&
      typeof prevRo.serverCfgText === 'string' &&
      !prevRo.serverCfgText.includes('***')
    ) {
      next.rawOverrides.serverCfgText = prevRo.serverCfgText;
    }
  }
  return next;
}

/**
 * Pushes live real-time RCON events (chat, join/leave, bans) immediately to all connected admin clients
 * over Electron native IPC, WebSockets (/ws/events, /ws/rcon) and persistent Server-Sent Events (/api/rcon/events-stream).
 */
function broadcastRealtimeRconEvent(eventType, payload, meta = {}) {
  try {
    if (
      eventType === 'chat:message' ||
      eventType === 'chat:mutation' ||
      eventType === 'chat_visibility_filter:updated' ||
      eventType === 'player:connect' ||
      eventType === 'player:disconnect' ||
      eventType === 'player:ban' ||
      eventType === 'ban:mutation' ||
      eventType === 'comment:mutation' ||
      eventType === 'dossier:mutation' ||
      eventType === 'server:mutation' ||
      eventType === 'task:mutation' ||
      eventType === 'admin:mutation'
    ) {
      bumpServerSyncRevision(`event:${eventType}`);
    }

    let safePayload = payload;
    let isMasterOnlyEvent = Boolean(meta && meta.masterOnly);

    if (eventType === 'server:mutation' && payload && typeof payload === 'object') {
      safePayload = {
        ...payload,
        ...(payload.server ? { server: sanitizeServerForClient(payload.server) } : {}),
      };
    } else if (eventType === 'bec:config_updated' && payload && typeof payload === 'object') {
      safePayload = {
        ...payload,
        ...(payload.config ? { config: sanitizeModerationConfigForClient(payload.config) } : {}),
      };
    } else if (eventType === 'chat:message' && payload && typeof payload === 'object') {
      const filterCfg = getActiveChatVisibilityFilterConfig();
      if (doesChatMessageMatchVisibilityFilter(payload, filterCfg)) {
        isMasterOnlyEvent = true;
        safePayload = { ...payload, masterOnly: true };
      }
    }

    const eventId = `ev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const packet = {
      id: eventId,
      type: eventType,
      timestamp: Date.now(),
      serverId: meta.serverId || safePayload?.serverId,
      serverName: meta.serverName || safePayload?.serverName,
      data: safePayload,
      meta: {
        ...(meta || {}),
        ...(isMasterOnlyEvent ? { masterOnly: true } : {}),
      },
    };

    recentRealtimeBroadcastEvents.push(packet);
    if (recentRealtimeBroadcastEvents.length > 250) {
      recentRealtimeBroadcastEvents.splice(0, recentRealtimeBroadcastEvents.length - 250);
    }

    // 0. Native Electron Main->Renderer IPC push (0ms, works even if port 19845 is blocked/busy in compiled .exe)
    if (realtimeEventSink) {
      try {
        realtimeEventSink(packet);
      } catch {}
    }

    const jsonStr = JSON.stringify(packet);

    // 1. WebSocket push to all connected admin clients (masterOnly events go strictly to authenticated Master Admins)
    for (const ws of connectedLiveEventWsClients) {
      try {
        if (ws && ws.readyState === 1 /* OPEN */) {
          if (isMasterOnlyEvent && ws._armaViewerRole !== 'master') {
            continue;
          }
          ws.send(jsonStr);
        } else {
          connectedLiveEventWsClients.delete(ws);
        }
      } catch {
        connectedLiveEventWsClients.delete(ws);
      }
    }

    // 2. Server-Sent Events (SSE) push (masterOnly events go strictly to authenticated Master Admins)
    const sseChunk = `id: ${eventId}\nevent: ${eventType}\ndata: ${jsonStr}\n\n`;
    for (const res of connectedLiveEventSseClients) {
      try {
        if (res && !res.writableEnded && !res.finished) {
          if (isMasterOnlyEvent && res._armaViewerRole !== 'master') {
            continue;
          }
          res.write(sseChunk);
        } else {
          connectedLiveEventSseClients.delete(res);
        }
      } catch {
        connectedLiveEventSseClients.delete(res);
      }
    }

    // Direct Client <-> Server delivery relies exclusively on WS (/ws/events) & SSE (/api/rcon/events-stream)
  } catch (err) {
    console.error('Failed to broadcast realtime RCON event:', err.message);
  }
}

/**
 * Handles persistent Server-Sent Events (SSE) connection on /api/rcon/events-stream
 */
function handleRconEventStreamSse(req, res) {
  try {
    const sseOrigin = resolveCorsOrigin(req && req.headers ? req.headers.origin : '');
    res._armaViewerRole = resolveViewerRoleFromRequest(req);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': sseOrigin,
      'Vary': 'Origin',
    });
    res.write(`: connected to arma-commander live events stream\n\n`);
    res.write(`event: system:ready\ndata: ${JSON.stringify({ timestamp: Date.now(), source: 'rcon-stream', viewerRole: res._armaViewerRole })}\n\n`);

    connectedLiveEventSseClients.add(res);

    const keepAliveTimer = setInterval(() => {
      try {
        if (res.writableEnded || res.finished) {
          clearInterval(keepAliveTimer);
          connectedLiveEventSseClients.delete(res);
        } else {
          res.write(`: ping\n\n`);
        }
      } catch {
        clearInterval(keepAliveTimer);
        connectedLiveEventSseClients.delete(res);
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(keepAliveTimer);
      connectedLiveEventSseClients.delete(res);
    });
    req.on('error', () => {
      clearInterval(keepAliveTimer);
      connectedLiveEventSseClients.delete(res);
    });
  } catch (err) {
    console.error('Error in handleRconEventStreamSse:', err.message);
    try {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    } catch {}
  }
}

// Immediately persist live 0x02 RCON chat & player connect/disconnect broadcasts to MariaDB & Cloud Failover in parallel
async function persistLiveRconBroadcastToDatabase(session, rawText, evObj) {
  if (!session) return;
  const matchedSrv = findConfiguredServerForRconSession(session);
  if (!matchedSrv) return;
  if (matchedSrv.chatRecordingEnabled === false) return;

  const srvId = matchedSrv.id;
  const srvName = matchedSrv.name || `${session.ip}:${session.rconPort}`;
  const nowMs = (evObj && evObj.timestamp) || Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (evObj && (evObj.type === 'connect' || evObj.type === 'disconnect')) {
    const pName = String(evObj.name || '').trim();
    if (!pName) return;
    const rawEvGuid = String(evObj.guid || '').trim();
    const cleanEvGuid =
      rawEvGuid && !rawEvGuid.startsWith('connecting-') && !rawEvGuid.startsWith('a2s-')
        ? rawEvGuid
        : '';
    const knownDossier = (cloudFailoverState.dossiers || []).find(
      (d) =>
        d &&
        !String(d.playerGuid || '').startsWith('a2s-') &&
        !String(d.playerGuid || '').startsWith('connecting-') &&
        ((cleanEvGuid && String(d.playerGuid || '').toLowerCase() === cleanEvGuid.toLowerCase()) ||
          String(d.currentNickname || '').toLowerCase() === pName.toLowerCase())
    );
    const resolvedGuid = cleanEvGuid || knownDossier?.playerGuid || '';
    const resolvedIp =
      evObj.ipAddress && isValidPlayerIpv4Node(evObj.ipAddress)
        ? evObj.ipAddress
        : knownDossier?.lastIp && isValidPlayerIpv4Node(knownDossier.lastIp)
        ? knownDossier.lastIp
        : '0.0.0.0';
    const shortGuid = resolvedGuid ? `${resolvedGuid.substring(0, 8)}...` : '—';
    const msgText =
      evObj.type === 'connect'
        ? `[ИГРОК ПОДКЛЮЧИЛСЯ] ${pName} (IP: ${resolvedIp}, GUID: ${shortGuid})`
        : `[ИГРОК ОТКЛЮЧИЛСЯ] ${pName} (IP: ${resolvedIp}, GUID: ${shortGuid}) • Выход`;
    const senderGuid = evObj.type === 'connect' ? 'rcon-join-filter' : 'rcon-leave-filter';
    const chatId = buildDeterministicChatId(srvId, 'admin', '[СИСТЕМА]', msgText, nowMs);
    const chatLogPayload = {
      id: chatId,
      serverId: srvId,
      serverName: srvName,
      channel: 'admin',
      senderName: '[СИСТЕМА]',
      senderGuid,
      message: msgText,
      timestamp: nowMs,
      createdAt: nowIso,
    };

    const currentPlayersSnapshot = Array.isArray(session.lastKnownPlayers) ? [...session.lastKnownPlayers] : [];
    matchedSrv.playersOnline = currentPlayersSnapshot.length;

    // Push live event immediately to all connected admin clients via Electron IPC / WebSockets / SSE with authoritative live players snapshot!
    broadcastRealtimeRconEvent(
      evObj.type === 'connect' ? 'player:connect' : 'player:disconnect',
      {
        serverId: srvId,
        serverName: srvName,
        player: {
          name: pName,
          guid: resolvedGuid,
          ip: resolvedIp,
          slotId: evObj.slotId,
        },
        players: currentPlayersSnapshot,
        playersOnline: currentPlayersSnapshot.length,
        isAuthoritative: true,
        chatMessage: chatLogPayload,
      },
      { serverId: srvId, serverName: srvName }
    );

    await mutateMariaDB({
      config: activeMariaConfig,
      action: 'logChat',
      payload: chatLogPayload,
    });
    return;
  }

  const msgText = String(rawText || '').trim();
  if (!msgText || isNoisyRconSystemMessage(msgText)) return;
  // Arma Reforger status-and-players-only mode: never spam MySQL game_chat_logs with Reforger RCON system messages
  if (isReforgerServerDescriptor(matchedSrv)) {
    return;
  }
  if (/^Player\s+#\d+\s+.+?\s+(?:connected|disconnected|kicked)/i.test(msgText)) return;
  if (/^Verified\s+GUID\s+\([0-9a-fA-F-]{8,64}\)\s+of\s+player\s+#\d+/i.test(msgText)) return;

  // Capture admin RCON 'say -1 [Админ Nick]: text' broadcasts from other running admin copies so all 10 admins see them in 0ms!
  const adminSayBroadcastMatch = msgText.match(
    /^RCon\s+admin\s+#\d+:\s*\(Global\)\s*\[Админ\s+([^\]]+)\]:\s*(.+)$/i
  );
  if (adminSayBroadcastMatch) {
    const adminNick = adminSayBroadcastMatch[1].trim();
    const adminBody = adminSayBroadcastMatch[2].trim();
    if (adminNick && adminBody) {
      const formattedAdminMsg = `${adminBody} ✓ [Доставлено в системный чат игры]`;
      const chatId = buildDeterministicChatId(srvId, 'admin', `[Админ ${adminNick}]`, formattedAdminMsg, nowMs);
      const adminChatPayload = {
        id: chatId,
        serverId: srvId,
        serverName: srvName,
        channel: 'admin',
        senderName: `[Админ ${adminNick}]`,
        senderGuid: 'admin-console',
        message: formattedAdminMsg,
        timestamp: nowMs,
        createdAt: nowIso,
      };
      broadcastRealtimeRconEvent('chat:message', adminChatPayload, { serverId: srvId, serverName: srvName });
    }
    return;
  }

  if (/^RCon\s+admin\s+#\d+:\s*\((Global|To\s+)/i.test(msgText)) return;

  const knownOnlinePlayerNames = Array.isArray(session.lastKnownPlayers)
    ? session.lastKnownPlayers.map((p) => p && p.name).filter(Boolean)
    : [];
  const parsedChat = parseIncomingRconChatLine(msgText, knownOnlinePlayerNames);

  if (parsedChat) {
    const { channel, senderName, message: cleanBody } = parsedChat;
    if (/^RCon\s+admin\s+#\d+$/i.test(senderName) || /^Server$/i.test(senderName)) return;

    const matchedDossier = (cloudFailoverState.dossiers || []).find(
      (d) => d && String(d.currentNickname || '').toLowerCase() === senderName.toLowerCase()
    );
    const chatId = buildDeterministicChatId(srvId, channel, senderName, cleanBody, nowMs);
    const chatLogPayload = {
      id: chatId,
      serverId: srvId,
      serverName: srvName,
      channel,
      senderName,
      senderGuid: matchedDossier?.playerGuid || 'player-chat',
      message: cleanBody,
      timestamp: nowMs,
      createdAt: nowIso,
    };

    // Push live chat message immediately to all connected admin clients via WebSockets / SSE
    broadcastRealtimeRconEvent('chat:message', chatLogPayload, { serverId: srvId, serverName: srvName });

    // Dispatch live chat message to integrated server-side BEC engine (!commands, BadWords, FloodControl, ChannelFiles)
    try {
      if (becRuntimeHooks && typeof becRuntimeHooks.onChatMessage === 'function') {
        becRuntimeHooks.onChatMessage({
          server: matchedSrv,
          session,
          chat: chatLogPayload,
          adminAccounts: cloudFailoverState?.adminAccounts || [],
          dossiers: cloudFailoverState?.dossiers || [],
        });
      }
    } catch {}

    await mutateMariaDB({
      config: activeMariaConfig,
      action: 'logChat',
      payload: chatLogPayload,
    });
    return;
  }

  const fallbackChannel = msgText.toLowerCase().includes('(global)')
    ? 'global'
    : msgText.toLowerCase().includes('(group)')
    ? 'group'
    : msgText.toLowerCase().includes('(side)')
    ? 'side'
    : msgText.toLowerCase().includes('(command)')
    ? 'command'
    : msgText.toLowerCase().includes('(vehicle)')
    ? 'vehicle'
    : msgText.toLowerCase().includes('(direct)')
    ? 'direct'
    : 'admin';
  const chatId = buildDeterministicChatId(srvId, fallbackChannel, '[BATTLEYE СЕРВЕР]', msgText, nowMs);
  const fallbackPayload = {
    id: chatId,
    serverId: srvId,
    serverName: srvName,
    channel: fallbackChannel,
    senderName: '[BATTLEYE СЕРВЕР]',
    senderGuid: 'rcon-system-broadcast',
    message: msgText,
    timestamp: nowMs,
    createdAt: nowIso,
  };

  // Push fallback server broadcast immediately via WebSockets / SSE
  broadcastRealtimeRconEvent('chat:message', fallbackPayload, { serverId: srvId, serverName: srvName });

  await mutateMariaDB({
    config: activeMariaConfig,
    action: 'logChat',
    payload: fallbackPayload,
  });
}

// Immediately persist live players list to MariaDB & Cloud Failover in parallel
async function persistLivePlayersSnapshotFromSession(session, livePlayersList, isAuthoritative, explicitServerId) {
  const matchedSrv = findConfiguredServerForRconSession(session, explicitServerId);
  if (!matchedSrv || !matchedSrv.id) return;

  const srvId = matchedSrv.id;
  const srvName = matchedSrv.name || `${session.ip}:${session.rconPort}`;
  const nowIso = new Date().toISOString();
  const knownDossiers = Array.isArray(cloudFailoverState?.dossiers) ? cloudFailoverState.dossiers : [];
  const liveGuids = new Set();
  const liveNamesLower = new Set();
  const dossiersToUpsert = [];

  for (const p of Array.isArray(livePlayersList) ? livePlayersList : []) {
    if (!p || !p.guid) continue;
    const existing =
      knownDossiers.find((d) => d && d.playerGuid === p.guid) ||
      knownDossiers.find(
        (d) =>
          d &&
          !String(d.playerGuid || '').startsWith('a2s-') &&
          String(d.currentNickname || '').toLowerCase() === String(p.name || '').toLowerCase()
      );
    const canonicalGuid =
      (String(p.guid).startsWith('a2s-') || String(p.guid).startsWith('connecting-')) && existing?.playerGuid
        ? existing.playerGuid
        : p.guid;
    liveGuids.add(canonicalGuid.toLowerCase());
    if (p.name) liveNamesLower.add(String(p.name).trim().toLowerCase());

    const cleanIp = p.ipAddress && p.ipAddress !== '0.0.0.0' ? p.ipAddress : existing?.lastIp || '0.0.0.0';
    const country = detectCountryHeuristicNode(cleanIp) || existing?.country || 'RU';
    const prevNicks = Array.isArray(existing?.allNicknames) ? existing.allNicknames : [];
    const nextNicks = [
      { name: p.name, lastUsed: nowIso },
      ...prevNicks.filter((n) => n && String(n.name || '').toLowerCase() !== String(p.name || '').toLowerCase()),
    ].slice(0, 20);
    const prevIps = Array.isArray(existing?.allIps) ? existing.allIps : [];
    const nextIps =
      cleanIp && cleanIp !== '0.0.0.0'
        ? [
            { ip: cleanIp, lastUsed: nowIso, country },
            ...prevIps.filter((i) => i && i.ip !== cleanIp),
          ].slice(0, 20)
        : prevIps;
    const prevServers = Array.isArray(existing?.serversPlayed) ? existing.serversPlayed : [];
    const nextServers = [
      { serverId: srvId, serverName: srvName, lastSeen: nowIso },
      ...prevServers.filter((s) => s && s.serverId !== srvId),
    ].slice(0, 15);

    dossiersToUpsert.push({
      ...(existing || {}),
      id: existing?.id || `dos-${canonicalGuid.substring(0, 16)}`,
      playerGuid: canonicalGuid,
      steamId: p.steamId || existing?.steamId || steamIdCacheByGuid.get(canonicalGuid.toLowerCase()) || '',
      currentNickname: p.name || existing?.currentNickname || 'Player',
      allNicknames: nextNicks,
      allIps: nextIps,
      serversPlayed: nextServers,
      lastIp: cleanIp,
      country,
      firstSeen: existing?.firstSeen || nowIso,
      lastSeen: nowIso,
      totalSessions: Math.max(1, Number(existing?.totalSessions) || 1),
      totalPlayMinutes: Math.max(Number(p.durationMinutes) || 1, Number(existing?.totalPlayMinutes) || 1),
      totalBans: Number(existing?.totalBans) || 0,
      banHistory: Array.isArray(existing?.banHistory) ? existing.banHistory : [],
      kills: Number(existing?.kills) || 0,
      deaths: Number(p.deaths ?? existing?.deaths) || 0,
      score: Number(p.score ?? existing?.score) || 0,
      isOnlineNow: true,
      connectionState: 'in_game',
      serverId: srvId,
      serverName: srvName,
      side: p.side || existing?.side || 'BLUFOR',
      ping: Number(p.ping) || 25,
      slotId: typeof p.slotId === 'number' ? p.slotId : 0,
    });
  }

  const offlineGuids = [];
  if (isAuthoritative) {
    for (const d of knownDossiers) {
      if (
        d &&
        d.isOnlineNow &&
        d.serverId === srvId &&
        !liveGuids.has(String(d.playerGuid || '').toLowerCase()) &&
        !liveNamesLower.has(String(d.currentNickname || '').trim().toLowerCase())
      ) {
        offlineGuids.push(d.playerGuid);
      }
    }
  }

  if (dossiersToUpsert.length > 0 || offlineGuids.length > 0 || isAuthoritative) {
    await mutateMariaDB({
      config: activeMariaConfig,
      action: 'syncLivePlayers',
      payload: {
        serverId: srvId,
        serverName: srvName,
        dossiers: dossiersToUpsert,
        offlineGuids,
        isAuthoritative: Boolean(isAuthoritative),
        nowIso,
      },
    });
  }

  // Server-side automatic RCON kick for players with forbidden/offensive nicknames
  try {
    const fnCfg = cloudFailoverState?.forbiddenNicknamesConfig;
    if (fnCfg && fnCfg.autoKickEnabled !== false && Array.isArray(fnCfg.rules) && fnCfg.rules.length > 0) {
      const activeRules = fnCfg.rules.filter((r) => r && r.enabled !== false && String(r.pattern || '').trim());
      if (activeRules.length > 0 && typeof session?.sendCommand === 'function') {
        if (!global.__forbiddenNickKickCooldowns) {
          global.__forbiddenNickKickCooldowns = new Map();
        }
        const cooldownMap = global.__forbiddenNickKickCooldowns;
        const nowMs = Date.now();
        const adminGuids = new Set(
          (cloudFailoverState?.adminAccounts || [])
            .map((a) => String(a?.playerGuid || '').trim().toLowerCase())
            .filter(Boolean)
        );
        let cfgUpdated = false;

        for (const p of Array.isArray(livePlayersList) ? livePlayersList : []) {
          if (!p || !p.name || typeof p.slotId !== 'number' || p.slotId < 0) continue;
          const pGuidLower = String(p.guid || '').trim().toLowerCase();
          if (fnCfg.protectAdminsFromAutoKick !== false && pGuidLower && adminGuids.has(pGuidLower)) {
            continue;
          }
          const rawName = String(p.name || '').trim();
          const cleanNameNoTag = rawName.replace(/^(?:\[[^\]]{1,16}\]|\([^)]{1,16}\)|\{[^}]{1,16}\}|\s)+/g, '').trim();
          const lowerRaw = rawName.toLowerCase();
          const lowerClean = (cleanNameNoTag || rawName).toLowerCase();

          let matchedRule = null;
          for (const rule of activeRules) {
            const pat = String(rule.pattern || '').trim();
            const patLower = pat.toLowerCase();
            if (!patLower) continue;
            const mType = rule.matchType || 'contains';
            if (mType === 'exact') {
              if (lowerRaw === patLower || (fnCfg.ignoreSquadTagsOnExactMatch !== false && lowerClean === patLower)) {
                matchedRule = rule;
                break;
              }
            } else if (mType === 'regex') {
              try {
                const re = new RegExp(pat, 'i');
                if (re.test(rawName) || re.test(cleanNameNoTag)) {
                  matchedRule = rule;
                  break;
                }
              } catch {}
            } else {
              if (lowerRaw.includes(patLower) || lowerClean.includes(patLower)) {
                matchedRule = rule;
                break;
              }
            }
          }

          if (matchedRule) {
            const cdKey = `${srvId}:${pGuidLower || lowerRaw}:${matchedRule.id}`;
            const prevKickMs = cooldownMap.get(cdKey) || 0;
            if (nowMs - prevKickMs < 20000) continue;
            cooldownMap.set(cdKey, nowMs);

            const baseReason =
              String(matchedRule.customReason || '').trim() ||
              String(fnCfg.defaultKickReason || '').trim() ||
              'Запрещённый или оскорбительный никнейм — пожалуйста, смените никнейм в профиле игры';
            const kickReasonText = `[BattlEye] Смените никнейм! Ник "${rawName}" запрещён (${baseReason})`;

            session.sendCommand(`kick ${p.slotId} ${kickReasonText}`).catch(() => {});
            if (fnCfg.announceInGlobalChat !== false) {
              session
                .sendCommand(`say -1 [BattlEye]: Игрок ${rawName} кикнут с сервера (Причина: запрещённый никнейм — необходима смена ника)`)
                .catch(() => {});
            }

            matchedRule.kickCount = (Number(matchedRule.kickCount) || 0) + 1;
            matchedRule.lastTriggeredAt = nowIso;
            matchedRule.lastTriggeredPlayer = rawName;

            const logEntry = {
              id: `fnkick-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
              playerName: rawName,
              playerGuid: p.guid || '',
              ipAddress: p.ipAddress || '',
              serverId: srvId,
              serverName: srvName,
              matchedRuleId: matchedRule.id,
              matchedPattern: matchedRule.pattern,
              kickReason: kickReasonText,
              timestamp: nowMs,
              createdAt: nowIso,
            };
            fnCfg.recentKickLogs = [logEntry, ...(Array.isArray(fnCfg.recentKickLogs) ? fnCfg.recentKickLogs : [])].slice(0, 150);
            fnCfg.updatedAt = nowIso;
            cfgUpdated = true;
          }
        }

        if (cfgUpdated) {
          mutateMariaDB({
            config: activeMariaConfig,
            action: 'saveForbiddenNicknamesConfig',
            payload: fnCfg,
          }).catch(() => {});
        }
      }
    }
  } catch {}

  // Dispatch live players snapshot to integrated server-side BEC engine (NickValidation, Whitelist, SlotLimit, KickLobbyIdlers)
  try {
    if (becRuntimeHooks && typeof becRuntimeHooks.onPlayersPoll === 'function') {
      becRuntimeHooks.onPlayersPoll({
        server: matchedSrv,
        session,
        players: Array.isArray(livePlayersList) ? livePlayersList : [],
        isAuthoritative: Boolean(isAuthoritative),
        adminAccounts: cloudFailoverState?.adminAccounts || [],
      });
    }
  } catch {}
}

// Single-flight coalescing & micro-cache for concurrent connectAndInspectArmaServer calls across multiple clients
const inFlightInspectBySessionKey = new Map();
const recentInspectCacheBySessionKey = new Map();
const lastServerTelemetrySavedAtById = new Map();

// ============================================================================
// 6. COMBINED RCON + A2S SERVER INSPECTION (ARMA 2, ARMA 3, ARMA REFORGER)
// ============================================================================
async function connectAndInspectArmaServer(params = {}) {
  const {
    serverId,
    ip,
    port,
    rconPort,
    rconPassword,
    encryptedIp,
    encryptedPort,
    encryptedRconPort,
    encryptedRconPassword,
    gameType,
    forceRefresh,
    manualUserRefresh,
  } = params;

  const {
    resolvedServerId,
    resolvedServerName,
    cleanIp,
    cleanGamePort,
    cleanRconPort,
    cleanPass,
  } = resolveProtectedServerConnection({
    serverId,
    serverName: params.serverName,
    ip,
    port,
    rconPort,
    rconPassword,
    encryptedIp,
    encryptedPort,
    encryptedRconPort,
    encryptedRconPassword,
  });

  if (!cleanIp) {
    return {
      success: false,
      rconAuthenticated: false,
      a2sSuccess: false,
      rconError: null,
      serverName: '',
      currentMap: '',
      mission: '',
      playersOnline: 0,
      maxPlayers: 64,
      version: 'BattlEye / Enfusion RCON',
      players: [],
      isAuthoritativePlayers: false,
      playerEvents: [],
      availableMissions: [],
      rawPlayersOutput: '',
      rawMissionsOutput: '',
      serverMessages: [],
      latencyMs: 0,
    };
  }

  const sessionKey = `${cleanIp}:${cleanRconPort}`;
  const coalesceKey = `${resolvedServerId || cleanIp}:${cleanRconPort}:${cleanGamePort}`;

  // 1. If a recent authoritative inspection completed recently, reuse it across concurrent admin clients
  // unless an administrator explicitly clicked manual refresh (`manualUserRefresh: true`).
  const cachedSnap = recentInspectCacheBySessionKey.get(coalesceKey);
  const effectiveCacheWindowMs = manualUserRefresh ? 0 : forceRefresh ? 2500 : 3000;
  if (effectiveCacheWindowMs > 0 && cachedSnap && Date.now() - cachedSnap.timestamp < effectiveCacheWindowMs) {
    return {
      ...cachedSnap.result,
      serverMessages: [],
      playerEvents: [],
      coalescedCache: true,
      serverPersistedByServer: Boolean(cachedSnap.result?.serverPersistedByServer),
      telemetryPersistedByServer: Boolean(cachedSnap.result?.telemetryPersistedByServer),
    };
  }

  // 2. Single-flight coalescing: if another client is already inspecting this exact server right now,
  // share the in-flight promise so BattlEye UDP is not flooded with duplicate concurrent requests
  if (inFlightInspectBySessionKey.has(coalesceKey)) {
    return await inFlightInspectBySessionKey.get(coalesceKey);
  }

  const inspectPromise = (async () => {
    const existingSession = persistentRconSessions.get(sessionKey);

    const isReforgerTarget =
      String(gameType || '').toLowerCase().includes('reforger') ||
      String(resolvedServerName || params.serverName || '').toLowerCase().includes('reforger') ||
      Number(cleanGamePort) === 2001;

    // Query 'missions' on initial connection or once every 5 minutes (skip for Arma Reforger to avoid 37-line mission list spam!)
    const needsMetadata =
      !isReforgerTarget &&
      (!existingSession ||
        !existingSession.authenticated ||
        !existingSession.lastMetadataFetchAt ||
        Date.now() - existingSession.lastMetadataFetchAt > 5 * 60 * 1000);

    const commandsToRun = needsMetadata ? ['players', 'missions'] : ['players'];

    const [rconRes, a2sRes] = await Promise.all([
      executeBattlEyeSession({
        ip: cleanIp,
        rconPort: cleanRconPort,
        rconPassword: cleanPass,
        serverId: resolvedServerId || serverId,
        serverName: resolvedServerName || params.serverName,
        commands: commandsToRun,
        timeoutMs: 4500,
        drainMessages: true,
      }),
      querySteamA2SInfo(cleanIp, cleanGamePort, cleanRconPort, gameType, resolvedServerId || serverId),
    ]);

    const activeSession = persistentRconSessions.get(sessionKey);
    const rawPlayersOutput =
      rconRes.commandResults && rconRes.commandResults['players']
        ? rconRes.commandResults['players']
        : activeSession?.lastReforgerPlayersRaw || '';

    let rawMissionsOutput =
      rconRes.commandResults && rconRes.commandResults['missions'] !== undefined
        ? rconRes.commandResults['missions']
        : activeSession?.cachedMissionsRaw || '';

    let rawVersionOutput = activeSession?.cachedVersion || '';

    if (activeSession && rconRes.authenticated) {
      if (rawMissionsOutput) activeSession.cachedMissionsRaw = rawMissionsOutput;
      if (needsMetadata) {
        activeSession.lastMetadataFetchAt = Date.now();
      }
    }

    let parsedPlayers = parseBattlEyePlayers(rawPlayersOutput, activeSession);
    if (activeSession) {
      if (resolvedServerId || serverId) {
        activeSession.serverId = resolvedServerId || serverId;
      }
      parsedPlayers = reconcileSessionPlayersWithLiveSlots(activeSession, parsedPlayers, rawPlayersOutput);
    }
    const totalMatch =
      rawPlayersOutput.match(/\((\d+)\s+players?\s+in\s+total\)/i) ||
      rawPlayersOutput.match(/total\s+of\s+(\d+)\s+players?/i) ||
      rawPlayersOutput.match(/(\d+)\s+players?\s+in\s+total/i);
    const reportedBeTotal = totalMatch ? parseInt(totalMatch[1], 10) : null;
    const isStandardBeHeader = /players\s+on\s+server\s*:/i.test(rawPlayersOutput);
    const isReforgerTableHeader = /(?:number|id)\s*;\s*uid/i.test(rawPlayersOutput);
    const hasRconPlayers = parsedPlayers.length > 0;
    const hasA2SPlayersOnline = Boolean(
      a2sRes && a2sRes.success && (Number(a2sRes.playersOnline) > 0 || (Array.isArray(a2sRes.a2sPlayers) && a2sRes.a2sPlayers.length > 0))
    );
    const preservedForKey = preservedSessionStateByKey.get(sessionKey);
    const cachedSessionPlayers =
      activeSession && Array.isArray(activeSession.lastKnownPlayers) && activeSession.lastKnownPlayers.length > 0
        ? activeSession.lastKnownPlayers
        : Array.isArray(preservedForKey?.lastKnownPlayers)
        ? preservedForKey.lastKnownPlayers
        : [];
    const cachedSessionPlayersUpdatedAt =
      (activeSession && activeSession.lastPlayersUpdatedAt) || preservedForKey?.lastPlayersUpdatedAt || 0;

    const hasAuthoritativeBeResponse = Boolean(
      rconRes.authenticated &&
        ((isStandardBeHeader && reportedBeTotal !== null) ||
          (isReforgerTableHeader && !isStandardBeHeader && rawPlayersOutput.trim().length > 0))
    );

    // CRITICAL: When BattlEye RCON is authenticated and explicitly reports 0 players, respect it immediately even if Steam A2S_INFO lags behind!
    const explicitlyZeroPlayers =
      parsedPlayers.length === 0 &&
      ((rconRes.authenticated &&
        (reportedBeTotal === 0 || (isReforgerTableHeader && !isStandardBeHeader))) ||
        (!rconRes.authenticated &&
          !hasA2SPlayersOnline &&
          cachedSessionPlayers.length === 0 &&
          a2sRes &&
          a2sRes.success &&
          a2sRes.playersOnline === 0 &&
          Array.isArray(a2sRes.a2sPlayers) &&
          a2sRes.a2sPlayers.length === 0));

    const availableMissions = parseBattlEyeMissions(rawMissionsOutput);

    let currentMap = '';
    let mission = '';
    let serverName = '';
    let maxPlayers = 64;
    let version = rawVersionOutput.trim() || '';

    const stripClanTag = (nameStr) =>
      String(nameStr || '')
        .replace(/^\s*(?:\[[^\]]+\]|\([^)]+\))\s*/g, '')
        .replace(/\s*(?:\[[^\]]+\]|\([^)]+\))\s*$/g, '')
        .trim()
        .toLowerCase();

    let isAuthoritativePlayers = Boolean(
      hasAuthoritativeBeResponse ||
        (hasRconPlayers && (reportedBeTotal !== null ? parsedPlayers.length >= reportedBeTotal : true)) ||
        explicitlyZeroPlayers
    );
    if (activeSession) {
      if (parsedPlayers.length > 0) {
        const looksLikeTruncatedBeTable = isStandardBeTableTruncated(
          isStandardBeHeader,
          reportedBeTotal,
          parsedPlayers.length,
          a2sRes
        );
        if (
          looksLikeTruncatedBeTable &&
          cachedSessionPlayers.length > parsedPlayers.length &&
          Date.now() - cachedSessionPlayersUpdatedAt < 25000
        ) {
          parsedPlayers = [...cachedSessionPlayers];
          isAuthoritativePlayers = false;
        } else {
          activeSession.lastKnownPlayers = parsedPlayers;
          activeSession.lastPlayersUpdatedAt = Date.now();
          isAuthoritativePlayers = true;
        }
      } else if (explicitlyZeroPlayers) {
        activeSession.lastKnownPlayers = [];
        activeSession.lastPlayersUpdatedAt = Date.now();
        if (activeSession.livePlayersBySlot) activeSession.livePlayersBySlot.clear();
        preservedSessionStateByKey.delete(sessionKey);
        isAuthoritativePlayers = true;
      } else if (
        cachedSessionPlayers.length > 0 &&
        Date.now() - cachedSessionPlayersUpdatedAt < 300000
      ) {
        parsedPlayers = [...cachedSessionPlayers];
        activeSession.lastKnownPlayers = parsedPlayers;
        isAuthoritativePlayers = false;
      }
    } else if (!explicitlyZeroPlayers && cachedSessionPlayers.length > 0 && Date.now() - cachedSessionPlayersUpdatedAt < 300000) {
      parsedPlayers = [...cachedSessionPlayers];
      isAuthoritativePlayers = false;
    }

    const a2sMetaKey = `${cleanIp}:${cleanGamePort}`;
    const targetSrvForMeta = findConfiguredServerForRconSession(
      { ip: cleanIp, rconPort: cleanRconPort },
      resolvedServerId || serverId
    );

    if (a2sRes && a2sRes.success) {
      serverName = a2sRes.serverName || '';
      const norm = normalizeArmaMapAndMission(a2sRes.currentMap, a2sRes.mission);
      currentMap = norm.currentMap;
      mission = norm.mission;
      if (a2sRes.maxPlayers) maxPlayers = a2sRes.maxPlayers;
      if (a2sRes.version) version = a2sRes.version;
      if (currentMap || mission) {
        lastKnownA2SMetadataByServer.set(a2sMetaKey, {
          currentMap: currentMap || '',
          mission: mission || '',
          maxPlayers,
          version,
          updatedAt: Date.now(),
        });
      }

      if (Array.isArray(a2sRes.a2sPlayers) && a2sRes.a2sPlayers.length > 0) {
        lastKnownA2SPlayersByServer.set(a2sMetaKey, {
          players: a2sRes.a2sPlayers,
          updatedAt: Date.now(),
        });
      } else if (Number(a2sRes.playersOnline) > 0) {
        const cachedA2sP = lastKnownA2SPlayersByServer.get(a2sMetaKey);
        if (cachedA2sP && Array.isArray(cachedA2sP.players) && Date.now() - cachedA2sP.updatedAt < 180000) {
          a2sRes.a2sPlayers = cachedA2sP.players;
        }
      } else if (a2sRes.playersOnline === 0) {
        lastKnownA2SPlayersByServer.delete(a2sMetaKey);
      }

      // 2. Enrich RCON players with A2S_PLAYER score, session duration & squad-tag aliases (e.g. "Smolin [RU]" <-> "Smolin")
      if (Array.isArray(a2sRes.a2sPlayers) && a2sRes.a2sPlayers.length > 0) {
        if (parsedPlayers.length > 0) {
          for (const rp of parsedPlayers) {
            const rpBase = stripClanTag(rp.name);
            const matchA2s = a2sRes.a2sPlayers.find(
              (ap) =>
                ap.name.toLowerCase() === rp.name.toLowerCase() ||
                (rpBase && stripClanTag(ap.name) === rpBase)
            );
            if (matchA2s) {
              if (typeof matchA2s.score === 'number') {
                rp.score = matchA2s.score;
              }
              if (typeof matchA2s.durationSec === 'number' && matchA2s.durationSec > 0) {
                rp.durationMinutes = Math.max(1, Math.round(matchA2s.durationSec / 60));
              }
              if (matchA2s.name && matchA2s.name !== rp.name) {
                rp.allNicknames = Array.from(new Set([rp.name, matchA2s.name, ...(rp.allNicknames || [])]));
              }
            }
          }
        } else if (!explicitlyZeroPlayers) {
          // Use A2S_PLAYER whenever RCON did not return a player list on this tick
          isAuthoritativePlayers = Boolean(!rconRes.authenticated && a2sRes.a2sPlayers.length >= (a2sRes.playersOnline || 0));
          const knownDossiers = Array.isArray(cloudFailoverState?.dossiers) ? cloudFailoverState.dossiers : [];
          parsedPlayers = a2sRes.a2sPlayers.map((ap, idx) => {
            const baseName = stripClanTag(ap.name) || ap.name.toLowerCase();
            // Reuse existing real BattlEye GUID from known dossiers if this player was already seen via RCON
            const matchedDossier =
              knownDossiers.find(
                (d) =>
                  d &&
                  d.playerGuid &&
                  !String(d.playerGuid).startsWith('a2s-') &&
                  (String(d.currentNickname || '').toLowerCase() === ap.name.toLowerCase() ||
                    (baseName && stripClanTag(d.currentNickname) === baseName))
              ) ||
              knownDossiers.find(
                (d) =>
                  d &&
                  d.playerGuid &&
                  (String(d.currentNickname || '').toLowerCase() === ap.name.toLowerCase() ||
                    (baseName && stripClanTag(d.currentNickname) === baseName))
              );
            const pseudoGuid =
              matchedDossier?.playerGuid ||
              `a2s-${crypto
                .createHash('md5')
                .update(`a2s-player-${baseName}`)
                .digest('hex')
                .substring(0, 28)}`;
            const cachedSteamId = matchedDossier?.steamId || steamIdCacheByGuid.get(pseudoGuid) || '';
            const knownIp =
              matchedDossier?.lastIp && isValidPlayerIpv4Node(matchedDossier.lastIp)
                ? matchedDossier.lastIp
                : '0.0.0.0';
            return {
              id: `player-${pseudoGuid.substring(0, 12)}-${idx}`,
              slotId: typeof ap.slotId === 'number' ? ap.slotId : idx,
              name: ap.name,
              ping: a2sRes.latencyMs || 30,
              guid: pseudoGuid,
              steamId: cachedSteamId,
              side: 'BLUFOR',
              score: ap.score || 0,
              durationMinutes: ap.durationSec ? Math.max(1, Math.round(ap.durationSec / 60)) : 1,
              deaths: 0,
              isAlive: true,
              ipAddress: knownIp,
              allNicknames: [ap.name],
              allIps: knownIp !== '0.0.0.0' ? [knownIp] : [],
              country: matchedDossier?.country || 'RU',
            };
          });
          if (activeSession && parsedPlayers.length > 0) {
            activeSession.lastKnownPlayers = parsedPlayers;
            activeSession.lastPlayersUpdatedAt = Date.now();
          }
        }
      }
    } else {
      // A2S UDP did not respond on this tick: preserve last verified A2S or stored server map & mission
      // instead of overwriting with availableMissions[0] (alphabetical .pbo list from mpmissions folder)
      const cachedMeta = lastKnownA2SMetadataByServer.get(a2sMetaKey);
      if (cachedMeta) {
        if (!currentMap && cachedMeta.currentMap) currentMap = cachedMeta.currentMap;
        if (!mission && cachedMeta.mission) mission = cachedMeta.mission;
        if (cachedMeta.maxPlayers) maxPlayers = cachedMeta.maxPlayers;
        if (!version && cachedMeta.version) version = cachedMeta.version;
      }
      if (targetSrvForMeta) {
        if (!currentMap && targetSrvForMeta.currentMap) currentMap = targetSrvForMeta.currentMap;
        if (!mission && targetSrvForMeta.mission) mission = targetSrvForMeta.mission;
      }
      if (parsedPlayers.length === 0 && !explicitlyZeroPlayers) {
        const cachedA2sP = lastKnownA2SPlayersByServer.get(a2sMetaKey);
        if (cachedA2sP && Array.isArray(cachedA2sP.players) && Date.now() - cachedA2sP.updatedAt < 180000) {
          parsedPlayers = cachedA2sP.players.map((ap, idx) => ({
            id: `player-a2s-${idx}-${ap.name}`,
            slotId: typeof ap.slotId === 'number' ? ap.slotId : idx,
            name: ap.name,
            ping: 35,
            guid: `a2s-${crypto.createHash('md5').update(`a2s-player-${String(ap.name || '').toLowerCase()}`).digest('hex').substring(0, 28)}`,
            steamId: '',
            side: 'BLUFOR',
            score: ap.score || 0,
            durationMinutes: ap.durationSec ? Math.max(1, Math.round(ap.durationSec / 60)) : 1,
            deaths: 0,
            isAlive: true,
            ipAddress: '0.0.0.0',
            allNicknames: [ap.name],
            allIps: [],
            country: 'RU',
          }));
        }
      }
    }

    // Only infer map/mission from availableMissions[0] if the server has NO known map/mission at all
    if (!currentMap && !mission && availableMissions.length > 0) {
      const firstPbo = availableMissions[0].replace(/\.pbo$/i, '');
      const lastDot = firstPbo.lastIndexOf('.');
      if (lastDot > 0) {
        mission = firstPbo.substring(0, lastDot);
        currentMap = firstPbo.substring(lastDot + 1);
      } else {
        mission = firstPbo;
      }
    }

    const normFinal = normalizeArmaMapAndMission(currentMap, mission, gameType);
    currentMap = normFinal.currentMap;
    mission = normFinal.mission;

    const playersOnline =
      isAuthoritativePlayers || hasAuthoritativeBeResponse
        ? parsedPlayers.length
        : parsedPlayers.length > 0
        ? Math.max(parsedPlayers.length, a2sRes && a2sRes.success ? Number(a2sRes.playersOnline) || 0 : 0)
        : explicitlyZeroPlayers
        ? 0
        : a2sRes && a2sRes.success && typeof a2sRes.playersOnline === 'number'
        ? a2sRes.playersOnline
        : Number(targetSrvForMeta?.playersOnline) || 0;

    const finalResult = {
      success: Boolean(rconRes.authenticated || (a2sRes && a2sRes.success)),
      rconAuthenticated: Boolean(rconRes.authenticated),
      a2sSuccess: Boolean(a2sRes && a2sRes.success),
      rconError: sanitizeRconErrorForClient(rconRes.error, cleanIp, cleanGamePort, cleanRconPort),
      serverName: resolvedServerName || serverName,
      currentMap: currentMap || targetSrvForMeta?.currentMap || '',
      mission: mission || targetSrvForMeta?.mission || '',
      playersOnline,
      maxPlayers,
      version: version || 'BattlEye / Enfusion RCON',
      players: parsedPlayers,
      isAuthoritativePlayers,
      playerEvents: rconRes.playerEvents || [],
      availableMissions,
      rawPlayersOutput,
      rawMissionsOutput,
      serverMessages: rconRes.serverMessages || [],
      latencyMs: rconRes.latencyMs || (a2sRes && a2sRes.latencyMs) || 0,
    };

    if (finalResult.success) {
      // Parallel immediate persistence to database (server map/mission/playersOnline + live player dossiers + throttled telemetry)
      const targetSrv = targetSrvForMeta;
      if (targetSrv && targetSrv.id) {
        const nowPersistMs = Date.now();
        const nowIso = new Date(nowPersistMs).toISOString();
        const shouldBroadcastPlayers = parsedPlayers.length > 0 || (isAuthoritativePlayers && explicitlyZeroPlayers);
        const updatedSrvRecord = {
          ...targetSrv,
          currentMap: finalResult.currentMap || targetSrv.currentMap || 'Altis',
          mission: finalResult.mission || targetSrv.mission || '',
          playersOnline: shouldBroadcastPlayers
            ? finalResult.playersOnline
            : finalResult.playersOnline || targetSrv.playersOnline || 0,
          maxPlayers: finalResult.maxPlayers || targetSrv.maxPlayers || 64,
          version: finalResult.version || targetSrv.version || 'BattlEye RCON',
          isOnline: true,
          queryLatencyMs: finalResult.latencyMs || targetSrv.queryLatencyMs || 25,
          lastQueryTime: nowIso,
        };
        if (shouldBroadcastPlayers && typeof broadcastRealtimeRconEvent === 'function') {
          broadcastRealtimeRconEvent(
            'server:players_updated',
            {
              serverId: targetSrv.id,
              serverName: targetSrv.name,
              players: parsedPlayers,
              playersOnline: finalResult.playersOnline,
              isAuthoritative: isAuthoritativePlayers,
            },
            { serverId: targetSrv.id, serverName: targetSrv.name }
          );
        }
        const persistTasks = [
          mutateMariaDB({
            config: activeMariaConfig,
            action: 'saveServer',
            payload: updatedSrvRecord,
          }),
        ];
        if (shouldBroadcastPlayers) {
          persistTasks.push(
            persistLivePlayersSnapshotFromSession(
              { ip: cleanIp, rconPort: cleanRconPort },
              parsedPlayers,
              isAuthoritativePlayers,
              targetSrv.id
            )
          );
        }
        const lastTelSavedAt = lastServerTelemetrySavedAtById.get(targetSrv.id) || 0;
        if (nowPersistMs - lastTelSavedAt >= 60000) {
          lastServerTelemetrySavedAtById.set(targetSrv.id, nowPersistMs);
          persistTasks.push(
            mutateMariaDB({
              config: activeMariaConfig,
              action: 'recordTelemetry',
              payload: {
                serverId: targetSrv.id,
                timestamp: nowPersistMs,
                playersOnline: updatedSrvRecord.playersOnline || 0,
                maxPlayers: updatedSrvRecord.maxPlayers || 64,
                serverFps: targetSrv.serverFps || 50,
                latencyMs: finalResult.latencyMs || 0,
                isOnline: true,
                currentMap: updatedSrvRecord.currentMap || '',
              },
            })
          );
        }
        finalResult.serverPersistedByServer = true;
        finalResult.telemetryPersistedByServer = true;
        Promise.allSettled(persistTasks).catch(() => {});
      }

      recentInspectCacheBySessionKey.set(coalesceKey, {
        timestamp: Date.now(),
        result: finalResult,
      });
    }

    return finalResult;
  })();

  inFlightInspectBySessionKey.set(coalesceKey, inspectPromise);
  try {
    return await inspectPromise;
  } finally {
    inFlightInspectBySessionKey.delete(coalesceKey);
  }
}

// ============================================================================
// 6.5 MULTI-CLIENT PROTECTED DIRECT RCON COMMAND EXECUTION & DEDUPLICATION
// ============================================================================
const inFlightRconCommandsMap = new Map();
const recentRconCommandsHistoryMap = new Map();

function getCommandDeduplicationPolicy(cmdStr, isAutomatedOrScheduled) {
  const cleanCmd = String(cmdStr || '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!cleanCmd) return { keySuffix: '', cooldownMs: 0 };

  if (isAutomatedOrScheduled) {
    return { keySuffix: `auto:${cleanCmd}`, cooldownMs: 45000 };
  }
  // Never suppress manual interactive admin commands (cooldownMs: 0); only coalesce identical concurrent read queries
  return { keySuffix: `cmd:${cleanCmd}`, cooldownMs: 0 };
}

function findSlotInSessionPlayersList(playersList, targetPlayer) {
  return findVerifiedLiveSlot(playersList, targetPlayer);
}

async function resolveTargetSlotInNode({ cleanIp, cleanRconPort, cleanPass, serverId, targetPlayer, forceLiveQuery = false }) {
  if (!targetPlayer) return null;
  const requireLive = Boolean(forceLiveQuery || targetPlayer.requireLiveVerification);
  const targetRealGuid = normalizeRealGuid(targetPlayer.guid || targetPlayer.playerGuid);
  const key = `${cleanIp}:${cleanRconPort}`;

  if (!requireLive && typeof targetPlayer.slotId === 'number' && targetPlayer.slotId >= 0) {
    // Even for non-destructive commands, reject stale client slotId if live cache shows a different real GUID
    const sessCheck = persistentRconSessions.get(key);
    const cachedAtSlot = sessCheck?.livePlayersBySlot?.get(targetPlayer.slotId);
    const cachedGuid = normalizeRealGuid(cachedAtSlot?.guid);
    if (!targetRealGuid || !cachedGuid || cachedGuid === targetRealGuid) {
      return targetPlayer.slotId;
    }
  }

  if (!requireLive) {
    const sess = persistentRconSessions.get(key);
    if (sess) {
      if (sess.livePlayersBySlot && sess.livePlayersBySlot.size > 0) {
        const found = findSlotInSessionPlayersList(Array.from(sess.livePlayersBySlot.values()), targetPlayer);
        if (found !== null) return found;
      }
      if (Array.isArray(sess.lastKnownPlayers) && sess.lastKnownPlayers.length > 0) {
        const found = findSlotInSessionPlayersList(sess.lastKnownPlayers, targetPlayer);
        if (found !== null) return found;
      }
    }
  }

  // Fresh authoritative 'players' query on the live BattlEye UDP socket so ban/kick NEVER hits a reused slot!
  const lookupRes = await executeBattlEyeSession({
    ip: cleanIp,
    rconPort: cleanRconPort,
    rconPassword: cleanPass,
    serverId,
    commands: ['players'],
    timeoutMs: 2500,
  });
  if (lookupRes.authenticated) {
    const rawPlayers = (lookupRes.commandResults && lookupRes.commandResults.players) || '';
    const parsed = rawPlayers ? parseBattlEyePlayers(rawPlayers, persistentRconSessions.get(key) || null) : [];
    const found =
      findSlotInSessionPlayersList(parsed, targetPlayer) ??
      findSlotInSessionPlayersList(lookupRes.livePlayers, targetPlayer);
    if (found !== null) return found;
  }
  return null;
}

async function executeDirectRconCommand(body = {}) {
  const {
    serverId,
    ip,
    port,
    rconPort,
    rconPassword,
    encryptedIp,
    encryptedPort,
    encryptedRconPort,
    encryptedRconPassword,
    command,
    commands,
    forceReconnect,
    isAutomated,
    isScheduled,
    targetPlayer,
  } = body || {};

  let cmdList = Array.isArray(commands)
    ? commands.map((c) => String(c || '').trim()).filter(Boolean)
    : command
    ? [String(command).trim()].filter(Boolean)
    : [];

  const {
    resolvedServerId,
    cleanIp,
    cleanGamePort,
    cleanRconPort,
    cleanPass,
  } = resolveProtectedServerConnection({
    serverId,
    ip,
    port,
    rconPort,
    rconPassword,
    encryptedIp,
    encryptedPort,
    encryptedRconPort,
    encryptedRconPassword,
  });

  if (!cleanIp) {
    return {
      success: false,
      authenticated: false,
      error: 'Зашифрованный узел сервера не найден или не указан IP',
      response: '',
      commandResults: {},
      serverMessages: [],
      knownPlayers: [],
      livePlayers: [],
      latencyMs: 0,
    };
  }

  let resolvedSlotId =
    !targetPlayer?.requireLiveVerification && typeof targetPlayer?.slotId === 'number' && targetPlayer.slotId >= 0
      ? targetPlayer.slotId
      : null;
  const needsSlotResolution = cmdList.some((c) => c.includes('{SLOT}'));
  const hasDestructiveSlotCmd = cmdList.some((c) => /^(?:ban|kick)\s+\{SLOT\}(?=\s|$)/i.test(c));
  if (needsSlotResolution) {
    const foundSlot = await resolveTargetSlotInNode({
      cleanIp,
      cleanRconPort,
      cleanPass,
      serverId: resolvedServerId || serverId,
      targetPlayer,
      forceLiveQuery: hasDestructiveSlotCmd || Boolean(targetPlayer?.requireLiveVerification),
    });
    if (foundSlot !== null) {
      resolvedSlotId = foundSlot;
    } else if (hasDestructiveSlotCmd || targetPlayer?.requireLiveVerification) {
      // Never fall back to a stale client slotId when live verification did not find the target player!
      resolvedSlotId = null;
    }
    if (resolvedSlotId !== null) {
      cmdList = cmdList.map((c) => c.replace(/\{SLOT\}/g, String(resolvedSlotId)));
    } else {
      // Player not found online: never kick/ban/say slot #0 by accident; drop slot-based commands
      cmdList = cmdList.filter((c) => !/^(?:kick|ban|say)\s+\{SLOT\}(?=\s|$)/i.test(c));
      if (cmdList.length === 0) {
        return {
          success: false,
          authenticated: true,
          error: 'Игрок не найден в онлайн-слотах сервера',
          response: '',
          commandResults: {},
          serverMessages: [],
          knownPlayers: [],
          livePlayers: [],
          latencyMs: 0,
          resolvedSlotId: null,
        };
      }
    }
  }

  const serverTargetKey = `${resolvedServerId || cleanIp}:${cleanRconPort}`;
  const primaryCmd = cmdList[0] || '';

  if (primaryCmd) {
    const policy = getCommandDeduplicationPolicy(primaryCmd, Boolean(isAutomated || isScheduled));
    const dedupKey = `${serverTargetKey}|${policy.keySuffix}`;
    const isReadOnlyCmd = /^(?:players|missions|bans)$/i.test(primaryCmd.trim());

    // 1. Only coalesce in-flight requests if it is a read-only query or automated task
    if ((isReadOnlyCmd || isAutomated || isScheduled) && inFlightRconCommandsMap.has(dedupKey)) {
      const sharedRes = await inFlightRconCommandsMap.get(dedupKey);
      return { ...sharedRes, deduped: true };
    }

    // 2. Check time-window deduplication guard for automated/scheduled tasks
    const nowMs = Date.now();
    const prevExecutedAt = recentRconCommandsHistoryMap.get(dedupKey) || 0;
    if (policy.cooldownMs > 0 && prevExecutedAt > 0 && nowMs - prevExecutedAt < policy.cooldownMs) {
      return {
        success: true,
        authenticated: true,
        error: null,
        response: '[Дублирование авто-команды предотвращено]',
        commandResults: { [primaryCmd]: 'Suppressed duplicate automated command execution' },
        serverMessages: [],
        knownPlayers: [],
        livePlayers: [],
        latencyMs: 0,
        deduped: true,
        resolvedSlotId,
      };
    }

    if (policy.cooldownMs > 0) {
      recentRconCommandsHistoryMap.set(dedupKey, nowMs);
    }

    const execPromise = (async () => {
      let deadlineTimer = null;
      const result = await Promise.race([
        executeBattlEyeSession({
          ip: cleanIp,
          rconPort: cleanRconPort,
          rconPassword: cleanPass,
          serverId: resolvedServerId || serverId,
          commands: cmdList,
          timeoutMs: 3500,
          forceReconnect: Boolean(forceReconnect),
        }),
        new Promise((resolve) => {
          deadlineTimer = setTimeout(() => {
            resolve({
              success: false,
              authenticated: false,
              error: `Таймаут выполнения RCON-команды (${cleanIp}:${cleanRconPort})`,
              commandResults: {},
              serverMessages: [],
              playerEvents: [],
              knownPlayers: [],
              livePlayers: [],
              latencyMs: 7500,
            });
          }, 7500);
        }),
      ]).finally(() => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      });

      const combinedOutput = cmdList
        .map((c) => (result.commandResults && result.commandResults[c]) || '')
        .filter(Boolean)
        .join('\n');

      // If command changed mission, kicked, or banned a player, invalidate micro-cache and trigger parallel DB refresh
      const modifiesServerState = cmdList.some((c) =>
        /^(?:kick|ban|addban|removeban|#mission|#restart|#reassign)\b/i.test(String(c || '').trim())
      );
      if (modifiesServerState && result.authenticated) {
        recentInspectCacheBySessionKey.delete(`${resolvedServerId || cleanIp}:${cleanRconPort}:${cleanGamePort}`);
        recentInspectCacheBySessionKey.delete(`${cleanIp}:${cleanRconPort}:${cleanGamePort}`);
        const sess = persistentRconSessions.get(`${cleanIp}:${cleanRconPort}`);
        if (sess) {
          sess.lastMetadataFetchAt = 0;
          scheduleAutoPlayersRefresh(sess, 600);
        }
      }

      return {
        success: result.authenticated,
        authenticated: result.authenticated,
        error: sanitizeRconErrorForClient(result.error, cleanIp, cleanGamePort, cleanRconPort),
        response: combinedOutput,
        commandResults: result.commandResults,
        serverMessages: result.serverMessages || [],
        knownPlayers: result.knownPlayers || [],
        livePlayers: result.livePlayers || [],
        latencyMs: result.latencyMs,
        resolvedSlotId,
      };
    })();

    inFlightRconCommandsMap.set(dedupKey, execPromise);
    try {
      return await execPromise;
    } finally {
      inFlightRconCommandsMap.delete(dedupKey);
    }
  }

  const result = await executeBattlEyeSession({
    ip: cleanIp,
    rconPort: cleanRconPort,
    rconPassword: cleanPass,
    commands: cmdList,
    timeoutMs: 6500,
    forceReconnect: Boolean(forceReconnect),
  });

  return {
    success: result.authenticated,
    authenticated: result.authenticated,
    error: sanitizeRconErrorForClient(result.error, cleanIp, cleanGamePort, cleanRconPort),
    response: '',
    commandResults: result.commandResults || {},
    serverMessages: result.serverMessages || [],
    knownPlayers: result.knownPlayers || [],
    livePlayers: result.livePlayers || [],
    latencyMs: result.latencyMs,
  };
}

function isStandardBeTableTruncated(isStandardBeHeader, reportedBeTotal, parsedCount, a2sRes) {
  if (!isStandardBeHeader) return false;
  if (reportedBeTotal !== null) return parsedCount < reportedBeTotal;
  return false;
}

function peekRconLiveEvents(viewerIsMaster = false) {
  const nowMs = Date.now();
  const filterCfg = getActiveChatVisibilityFilterConfig();
  const sessions = [];
  for (const [, session] of persistentRconSessions.entries()) {
    const matchedSrv =
      typeof findConfiguredServerForRconSession === 'function'
        ? findConfiguredServerForRconSession(session)
        : null;
    const srvId = session.serverId || matchedSrv?.id || '';
    sessions.push({
      key: srvId || `session-${sessions.length + 1}`,
      serverId: srvId,
      serverName: session.serverName || matchedSrv?.name || '',
      ip: session.ip,
      rconPort: 0,
      hasRconPort: Number(session.rconPort || 0) > 0,
      authenticated: Boolean(session.authenticated),
      lastPlayerEventAt: session.lastPlayerEventAt || 0,
      lastMessageAt: session.lastMessageAt || 0,
      lastPlayersUpdatedAt: session.lastPlayersUpdatedAt || 0,
      pendingPlayerEventsCount: Array.isArray(session.playerEventsBuffer)
        ? session.playerEventsBuffer.length
        : 0,
      pendingMessagesCount: Array.isArray(session.serverMessagesBuffer)
        ? session.serverMessagesBuffer.length
        : 0,
      knownPlayersCount: Array.isArray(session.lastKnownPlayers) ? session.lastKnownPlayers.length : 0,
      players: Array.isArray(session.lastKnownPlayers) ? session.lastKnownPlayers : [],
    });
  }
  const recentEvents = recentRealtimeBroadcastEvents.filter((ev) => {
    if (!ev || nowMs - (ev.timestamp || 0) > 45000) return false;
    if (viewerIsMaster) return true;
    if (ev.meta && ev.meta.masterOnly) return false;
    if (ev.type === 'chat:message' && ev.data && doesChatMessageMatchVisibilityFilter(ev.data, filterCfg)) {
      return false;
    }
    return true;
  });
  return {
    success: true,
    sessions,
    recentEvents,
    timestamp: nowMs,
  };
}

// ============================================================================
// 7. MARIADB 13.0.2 / MYSQL + YANDEX DISK CLOUD FAILOVER SYNCHRONIZATION ENGINE
// Primary: MariaDB/MySQL (configured via environment variables or mariadb-config.json)
// Failover & Cloud Mirror: Yandex.Disk public folder
// ============================================================================
let mysqlModule = null;
try {
  mysqlModule = require('mysql2/promise');
} catch {
  // mysql2 not installed
}

const SERVER_DATA_DIR =
  process.env.ARMA_DATA_DIR ||
  process.env.PORTABLE_EXECUTABLE_DIR ||
  process.cwd();

const CONFIG_FILE_PATH = path.join(SERVER_DATA_DIR, 'mariadb-config.json');
const YANDEX_DISK_PUBLIC_URL = 'https://disk.yandex.ru/d/YOUR_PUBLIC_FOLDER';
const YANDEX_DISK_FOLDER_NAME = 'ArmaCommander';
const YANDEX_BACKUP_FILENAME = 'arma-commander-backup.json';
const LOCAL_CLOUD_BACKUP_PATH = path.join(SERVER_DATA_DIR, 'yandex-cloud-backup.json');

const SERVER_SETTINGS_FILE_PATH = path.join(SERVER_DATA_DIR, 'server-settings.json');

let activeMariaConfig = {
  host: process.env.ARMA_DB_HOST || '127.0.0.1',
  port: Number(process.env.ARMA_DB_PORT) || 3306,
  user: process.env.ARMA_DB_USER || 'root',
  password: process.env.ARMA_DB_PASSWORD || '',
  database: process.env.ARMA_DB_NAME || 'arma_commander',
  yandexDiskUrl: YANDEX_DISK_PUBLIC_URL,
  yandexOAuthToken: process.env.YANDEX_DISK_TOKEN || '',
  backupDatabases: [],
  allowLocalOfflineMode: true,
  forceLocalOfflineMode: false,
};

let serverRuntimeConfig = {
  listenPort: Number(process.env.PORT) || 3000,
  bindHost: '0.0.0.0',
  upnpEnabled: true,
  upnpTcpEnabled: true,
  upnpUdpEnabled: false,
  upnpLeaseTtlSec: 3600,
  upnpAutoRenew: true,
  upnpDescription: 'ArmaCommander-Server',
  upnpAdditionalPorts: [],
  rconPollTimeoutMs: 2500,
  rconMaintainerIntervalMs: 10000,
  sqlRefreshIntervalMs: 30000,
  autoCloudBackupEnabled: true,
  autoCloudBackupIntervalMs: 25000,
  requireTrustedDeviceForAutoLogin: true,
  allowRemoteClients: true,
};

function readEncryptedDiskJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('ENCv2:')) {
      const dec = decryptEncV2Utf8Node(raw.slice(6));
      return dec ? JSON.parse(dec) : null;
    }
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.__encryptedVaultPayload === 'string') {
      const dec = decryptServerSecret(parsed.__encryptedVaultPayload);
      return dec ? JSON.parse(dec) : null;
    }
    // Migrate legacy plaintext file to encrypted ENCv2 immediately
    writeEncryptedDiskJson(filePath, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function writeEncryptedDiskJson(filePath, dataObj) {
  try {
    const jsonStr = JSON.stringify(dataObj);
    const cipherPayload = encryptEncV2Utf8Node(jsonStr);
    // Compact single-line JSON wrapper to minimize disk usage
    const wrapped = JSON.stringify({
      __encryptedVaultVersion: 'AES-256-ENCv2',
      __updatedAt: new Date().toISOString(),
      __encryptedVaultPayload: cipherPayload,
    });
    atomicWriteFileSync(filePath, wrapped, 'utf8');
  } catch {
    // ignore write error in read-only dirs
  }
}

function normalizeServerRuntimeConfig(raw = {}) {
  const portNum = Number(raw.listenPort);
  const ttlNum = Number(raw.upnpLeaseTtlSec);
  const rconTimeoutNum = Number(raw.rconPollTimeoutMs);
  const rconMaintNum = Number(raw.rconMaintainerIntervalMs);
  const sqlRefNum = Number(raw.sqlRefreshIntervalMs);
  const backupIntNum = Number(raw.autoCloudBackupIntervalMs);
  const rawExtra = Array.isArray(raw.upnpAdditionalPorts) ? raw.upnpAdditionalPorts : [];
  const extraPorts = Array.from(
    new Set(
      rawExtra
        .map((p) => Number(p))
        .filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535)
    )
  ).slice(0, 8);

  return {
    listenPort: Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : serverRuntimeConfig.listenPort || 3000,
    bindHost: String(raw.bindHost || serverRuntimeConfig.bindHost || '0.0.0.0').trim() || '0.0.0.0',
    upnpEnabled: raw.upnpEnabled !== undefined ? Boolean(raw.upnpEnabled) : serverRuntimeConfig.upnpEnabled,
    upnpTcpEnabled: raw.upnpTcpEnabled !== undefined ? Boolean(raw.upnpTcpEnabled) : serverRuntimeConfig.upnpTcpEnabled,
    upnpUdpEnabled: raw.upnpUdpEnabled !== undefined ? Boolean(raw.upnpUdpEnabled) : serverRuntimeConfig.upnpUdpEnabled,
    upnpLeaseTtlSec: Number.isFinite(ttlNum) ? Math.min(86400, Math.max(120, ttlNum)) : serverRuntimeConfig.upnpLeaseTtlSec,
    upnpAutoRenew: raw.upnpAutoRenew !== undefined ? Boolean(raw.upnpAutoRenew) : serverRuntimeConfig.upnpAutoRenew,
    upnpDescription: String(raw.upnpDescription || serverRuntimeConfig.upnpDescription || 'ArmaCommander-Server').trim().slice(0, 64),
    upnpAdditionalPorts: extraPorts,
    rconPollTimeoutMs: Number.isFinite(rconTimeoutNum) ? Math.min(15000, Math.max(800, rconTimeoutNum)) : serverRuntimeConfig.rconPollTimeoutMs,
    rconMaintainerIntervalMs: Number.isFinite(rconMaintNum) ? Math.min(120000, Math.max(3000, rconMaintNum)) : serverRuntimeConfig.rconMaintainerIntervalMs,
    sqlRefreshIntervalMs: Number.isFinite(sqlRefNum) ? Math.min(300000, Math.max(5000, sqlRefNum)) : serverRuntimeConfig.sqlRefreshIntervalMs,
    autoCloudBackupEnabled: raw.autoCloudBackupEnabled !== undefined ? Boolean(raw.autoCloudBackupEnabled) : serverRuntimeConfig.autoCloudBackupEnabled,
    autoCloudBackupIntervalMs: Number.isFinite(backupIntNum) ? Math.min(600000, Math.max(10000, backupIntNum)) : serverRuntimeConfig.autoCloudBackupIntervalMs,
    requireTrustedDeviceForAutoLogin:
      raw.requireTrustedDeviceForAutoLogin !== undefined
        ? Boolean(raw.requireTrustedDeviceForAutoLogin)
        : serverRuntimeConfig.requireTrustedDeviceForAutoLogin,
    allowRemoteClients:
      raw.allowRemoteClients !== undefined
        ? Boolean(raw.allowRemoteClients)
        : serverRuntimeConfig.allowRemoteClients,
  };
}

function loadServerRuntimeConfig() {
  try {
    const saved = readEncryptedDiskJson(SERVER_SETTINGS_FILE_PATH);
    if (saved && typeof saved === 'object') {
      serverRuntimeConfig = normalizeServerRuntimeConfig(saved);
    }
  } catch {}
  return serverRuntimeConfig;
}

function saveServerRuntimeConfig(patch = {}) {
  serverRuntimeConfig = normalizeServerRuntimeConfig({
    ...serverRuntimeConfig,
    ...(patch && typeof patch === 'object' ? patch : {}),
  });
  writeEncryptedDiskJson(SERVER_SETTINGS_FILE_PATH, serverRuntimeConfig);
  return serverRuntimeConfig;
}

loadServerRuntimeConfig();

function normalizeBackupNodeConfig(node, idx = 0) {
  if (!node || typeof node !== 'object') return null;
  const host = String(node.host || '').trim();
  if (!host) return null;
  const user = decryptServerSecret(node.encryptedUser || node.user || '');
  const password = decryptServerSecret(node.encryptedPassword || node.password || '');
  return {
    id: String(node.id || `mysql-backup-${idx + 1}`),
    name: String(node.name || `Резервная MySQL #${idx + 1} (${host})`).trim(),
    host,
    port: Number(node.port) || 3306,
    user,
    password,
    encryptedUser: encryptEncV2Utf8Node(user),
    encryptedPassword: encryptEncV2Utf8Node(password),
    database: String(node.database || 'arma_commander').trim() || 'arma_commander',
    ssl: Boolean(node.ssl),
    enabled: node.enabled !== false,
    priority: Number(node.priority) || idx + 1,
    isConnected: Boolean(node.isConnected),
    lastChecked: node.lastChecked || '',
    lastError: node.lastError || '',
    latencyMs: Number(node.latencyMs) || 0,
    addedBy: node.addedBy || 'Master Admin',
    addedAt: node.addedAt || new Date().toISOString(),
  };
}

try {
  const saved = readEncryptedDiskJson(CONFIG_FILE_PATH);
  if (saved && saved.host) {
    const decUser = decryptServerSecret(saved.encryptedUser || saved.user || activeMariaConfig.user);
    const decPass = decryptServerSecret(saved.encryptedPassword || saved.password || activeMariaConfig.password);
    activeMariaConfig = {
      ...activeMariaConfig,
      ...saved,
      user: decUser || activeMariaConfig.user,
      password: decPass !== '' ? decPass : activeMariaConfig.password,
      backupDatabases: Array.isArray(saved.backupDatabases)
        ? saved.backupDatabases.map((b, i) => normalizeBackupNodeConfig(b, i)).filter(Boolean)
        : [],
    };
    delete activeMariaConfig.cascadePeers;
    delete activeMariaConfig.enableCascadeMesh;
  }
} catch {
  // ignore config read error
}

function updateActiveMariaConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return activeMariaConfig;
  const cleanHost = cfg.host ? String(cfg.host).trim() : '';
  const hasBackupList = Array.isArray(cfg.backupDatabases) && (cfg.backupDatabases.length > 0 || Boolean(cleanHost));
  const hasDiskUpdate = Boolean(
    cleanHost ||
      cfg.yandexDiskUrl ||
      (cfg.yandexOAuthToken !== undefined && String(cfg.yandexOAuthToken).trim()) ||
      hasBackupList
  );
  if (!hasDiskUpdate) {
    return activeMariaConfig;
  }

  let changed = false;
  if (cleanHost && activeMariaConfig.host !== cleanHost) {
    activeMariaConfig.host = cleanHost;
    changed = true;
  }
  if (cfg.port && Number(cfg.port) > 0 && activeMariaConfig.port !== (Number(cfg.port) || 3306)) {
    activeMariaConfig.port = Number(cfg.port) || 3306;
    changed = true;
  }
  if (cfg.encryptedUser || cfg.user) {
    const resolvedUser = decryptServerSecret(cfg.encryptedUser || cfg.user);
    if (resolvedUser && resolvedUser.trim() && activeMariaConfig.user !== resolvedUser.trim()) {
      activeMariaConfig.user = resolvedUser.trim();
      changed = true;
    }
  }
  if (cfg.encryptedPassword !== undefined || cfg.password !== undefined) {
    const resolvedPass = decryptServerSecret(cfg.encryptedPassword || cfg.password || '');
    if ((resolvedPass || (cleanHost && cfg.allowEmptyPassword)) && activeMariaConfig.password !== resolvedPass) {
      activeMariaConfig.password = resolvedPass;
      changed = true;
    }
  }
  if (cfg.database && String(cfg.database).trim() && activeMariaConfig.database !== String(cfg.database).trim()) {
    activeMariaConfig.database = String(cfg.database).trim();
    changed = true;
  }
  if (cfg.yandexDiskUrl && activeMariaConfig.yandexDiskUrl !== String(cfg.yandexDiskUrl).trim()) {
    activeMariaConfig.yandexDiskUrl = String(cfg.yandexDiskUrl).trim();
    changed = true;
  }
  if (cfg.yandexOAuthToken !== undefined && (String(cfg.yandexOAuthToken).trim() || cleanHost)) {
    const nextTok = String(cfg.yandexOAuthToken).trim();
    if (activeMariaConfig.yandexOAuthToken !== nextTok) {
      activeMariaConfig.yandexOAuthToken = nextTok;
      changed = true;
    }
  }
  if (hasBackupList) {
    const nextBackups = cfg.backupDatabases
      .map((b, i) => normalizeBackupNodeConfig(b, i))
      .filter(Boolean);
    if (JSON.stringify(activeMariaConfig.backupDatabases || []) !== JSON.stringify(nextBackups)) {
      activeMariaConfig.backupDatabases = nextBackups;
      changed = true;
    }
  }
  if (cfg.allowLocalOfflineMode !== undefined && cleanHost) {
    const nextAllow = Boolean(cfg.allowLocalOfflineMode);
    if (activeMariaConfig.allowLocalOfflineMode !== nextAllow) {
      activeMariaConfig.allowLocalOfflineMode = nextAllow;
      changed = true;
    }
  }
  if (cfg.forceLocalOfflineMode !== undefined && cleanHost) {
    const nextForce = Boolean(cfg.forceLocalOfflineMode);
    if (activeMariaConfig.forceLocalOfflineMode !== nextForce) {
      activeMariaConfig.forceLocalOfflineMode = nextForce;
      changed = true;
    }
  }
  delete activeMariaConfig.cascadePeers;
  delete activeMariaConfig.enableCascadeMesh;

  if (!changed) {
    return activeMariaConfig;
  }

  // Persist config on disk with AES-256 ENCv2 encryption (zero plaintext credentials on disk)
  const diskConfig = {
    ...activeMariaConfig,
    user: encryptEncV2Utf8Node(activeMariaConfig.user),
    password: encryptEncV2Utf8Node(activeMariaConfig.password),
    encryptedUser: encryptEncV2Utf8Node(activeMariaConfig.user),
    encryptedPassword: encryptEncV2Utf8Node(activeMariaConfig.password),
    backupDatabases: (activeMariaConfig.backupDatabases || []).map((b) => ({
      ...b,
      user: encryptEncV2Utf8Node(b.user),
      password: encryptEncV2Utf8Node(b.password),
      encryptedUser: encryptEncV2Utf8Node(b.user),
      encryptedPassword: encryptEncV2Utf8Node(b.password),
    })),
  };
  writeEncryptedDiskJson(CONFIG_FILE_PATH, diskConfig);
  return activeMariaConfig;
}

// --- Yandex Disk + Real-Time Multi-Client Cloud Failover State ---
let cloudFailoverState = {
  updatedAt: new Date(0).toISOString(),
  updatedAtMs: 0,
  yandexDiskUrl: YANDEX_DISK_PUBLIC_URL,
  yandexFolderName: YANDEX_DISK_FOLDER_NAME,
  servers: [],
  dossiers: [],
  bans: [],
  comments: [],
  chatLogs: [],
  scheduledTasks: [],
  adminAccounts: [],
  telemetryHistory: [],
  appVersionAnnouncement: null,
  forbiddenNicknamesConfig: null,
  automatedTasksConfig: { enableAutomatedTasks: true, allowAdminsToggleAutomatedTasks: false },
  chatVisibilityFilterConfig: normalizeChatVisibilityFilterConfig(null),
};

let becRuntimeHooks = null;
function setBecRuntimeHooks(hooks) {
  becRuntimeHooks = hooks || null;
}
function getCloudFailoverStateSnapshot() {
  return cloudFailoverState;
}

let isMysqlFailoverActive = false;
let hasHydratedFromPrimaryMysql = false;
let lastMysqlErrorText = '';
let lastCloudSyncAt = '';
let lastCloudPushAtMs = 0;
let lastCloudDiskWriteAtMs = 0;
let lastBackgroundReplicaSyncAtMs = 0;
let lastCloudPullAtMs = 0;
let cloudDirtyNeedsMysqlPush = false;
const pendingOfflineMutationsQueue = [];
let yandexDiskVerifiedMeta = {
  verified: false,
  folderName: YANDEX_DISK_FOLDER_NAME,
  publicUrl: YANDEX_DISK_PUBLIC_URL,
  lastCheckedAt: '',
  localYandexDiskDir: '',
};

function detectLocalYandexDiskFolder() {
  try {
    const home = os.homedir ? os.homedir() : '';
    if (!home) return '';
    const candidates = [
      path.join(home, 'YandexDisk', YANDEX_DISK_FOLDER_NAME),
      path.join(home, 'Yandex.Disk', YANDEX_DISK_FOLDER_NAME),
      path.join(home, 'Яндекс.Диск', YANDEX_DISK_FOLDER_NAME),
      path.join(home, 'YandexDisk'),
      path.join(home, 'Yandex.Disk'),
    ];
    for (const dir of candidates) {
      if (fs.existsSync(dir)) {
        const targetDir = dir.endsWith(YANDEX_DISK_FOLDER_NAME)
          ? dir
          : path.join(dir, YANDEX_DISK_FOLDER_NAME);
        try {
          if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
          return targetDir;
        } catch {
          return dir;
        }
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function sanitizeServerForCloudStorage(s) {
  if (!s || !s.id) return null;
  const vault = registerServerInVault(s);
  const realIp = resolveValidatedServerIpNode(vault && vault.ip, s.ip, s.encryptedIp);
  const realPort = (vault && vault.port) || Number(s.port) || Number(decryptServerSecret(s.encryptedPort || s.port)) || 2302;
  const realRconPort = (vault && vault.rconPort) || Number(s.rconPort || s.rcon_port) || Number(decryptServerSecret(s.encryptedRconPort || s.rconPort || s.rcon_port)) || 2306;
  const realPass = (vault && vault.rconPassword) || decryptServerSecret(s.encryptedRconPassword || s.rconPassword || s.rcon_password || '');

  // Keep IP and ports in plain validated format so client/server keys never corrupt endpoints; encrypt ONLY RCON password
  const encIp = realIp;
  const encPort = String(realPort);
  const encRconPort = String(realRconPort);
  const encPass = encryptServerSecret(realPass);

  const resolvedNodeId =
    s.nodeId !== undefined
      ? String(s.nodeId || '').trim() || undefined
      : s.node_id
      ? String(s.node_id).trim() || undefined
      : undefined;
  const resolvedInstallPath =
    s.installPath !== undefined
      ? String(s.installPath || '').trim() || undefined
      : s.install_path
      ? String(s.install_path).trim() || undefined
      : undefined;
  const resolvedModsPath =
    s.modsPath !== undefined
      ? String(s.modsPath || '').trim() || undefined
      : s.mods_path
      ? String(s.mods_path).trim() || undefined
      : undefined;
  const resolvedIsAutoStart =
    s.isAutoStart !== undefined
      ? Boolean(s.isAutoStart)
      : s.is_auto_start !== undefined
      ? Boolean(s.is_auto_start)
      : true;
  let resolvedNodeConfig;
  if (s.nodeConfig && typeof s.nodeConfig === 'object') {
    resolvedNodeConfig = s.nodeConfig;
  } else if (typeof s.config === 'string' && s.config.trim()) {
    try {
      resolvedNodeConfig = JSON.parse(s.config);
    } catch {
      resolvedNodeConfig = undefined;
    }
  } else if (s.config && typeof s.config === 'object') {
    resolvedNodeConfig = s.config;
  }

  return {
    id: String(s.id),
    name: String(s.name || 'Arma Server'),
    ip: realIp,
    port: realPort,
    rconPort: realRconPort,
    rconPassword: encPass,
    encryptedIp: encIp,
    encryptedPort: encPort,
    encryptedRconPort: encRconPort,
    encryptedRconPassword: encPass,
    gameType: s.gameType || s.game_type || 'Arma 3',
    currentMap: s.currentMap || s.current_map || '',
    mission: s.mission || '',
    playersOnline: Number(s.playersOnline ?? s.players_online) || 0,
    maxPlayers: Number(s.maxPlayers ?? s.max_players) || 64,
    serverFps: Number(s.serverFps ?? s.server_fps) || 50,
    uptime: s.uptime || '0h 0m',
    version: s.version || 'BattlEye RCON',
    battlEye: true,
    enabled: s.enabled === undefined || s.enabled === null ? true : Boolean(s.enabled),
    isOnline: Boolean(s.isOnline ?? s.is_online ?? true),
    queryLatencyMs: Number(s.queryLatencyMs ?? s.query_latency_ms) || 0,
    lastQueryTime: s.lastQueryTime || s.last_query_time || new Date().toISOString(),
    lastMapChange: s.lastMapChange || s.last_map_change || '',
    orderIndex: typeof s.orderIndex === 'number' ? s.orderIndex : (typeof s.order_index === 'number' ? s.order_index : 0),
    nodeId: resolvedNodeId,
    installPath: resolvedInstallPath,
    modsPath: resolvedModsPath,
    isAutoStart: resolvedIsAutoStart,
    nodeConfig: resolvedNodeConfig,
  };
}

function isRawIpPortServerNameNode(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return true;
  return /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(trimmed);
}

function scoreServerRecordQualityNode(s) {
  let score = 0;
  const trimmedName = String(s?.name || '').trim();
  if (trimmedName && !isRawIpPortServerNameNode(trimmedName) && trimmedName !== 'Arma Server') {
    score += 1000;
  }
  if (s?.isOnline) score += 500;
  if ((Number(s?.playersOnline) || 0) > 0) score += 200;
  const rconPort = Number(decryptServerSecret(s?.encryptedRconPort || String(s?.rconPort || ''))) || 2306;
  if (rconPort && rconPort !== 2306) score += 50;
  return score;
}

function deduplicateServersByEndpointNode(serversList) {
  const byEndpoint = new Map();
  const duplicateIds = [];
  for (const rawSrv of (serversList || [])) {
    if (!rawSrv || !rawSrv.id) continue;
    const srv = rawSrv;
    if (globalDeletedTombstones.servers.has(String(srv.id))) {
      duplicateIds.push(String(srv.id));
      continue;
    }
    const plainIp = decryptServerSecret(srv.encryptedIp || srv.ip || '');
    const plainPort = Number(decryptServerSecret(srv.encryptedPort || String(srv.port || ''))) || 0;
    const epKey = plainIp && !isMaskedOrEncryptedValue(plainIp) && plainPort > 0
      ? `${plainIp}:${plainPort}`
      : `id:${srv.id}`;
    const existing = byEndpoint.get(epKey);
    if (!existing) {
      byEndpoint.set(epKey, srv);
      continue;
    }
    if (String(existing.id) === String(srv.id)) {
      byEndpoint.set(
        epKey,
        scoreServerRecordQualityNode(srv) >= scoreServerRecordQualityNode(existing) ? srv : existing
      );
      continue;
    }
    if (scoreServerRecordQualityNode(srv) > scoreServerRecordQualityNode(existing)) {
      duplicateIds.push(String(existing.id));
      byEndpoint.set(epKey, srv);
    } else {
      duplicateIds.push(String(srv.id));
    }
  }
  return {
    uniqueServers: Array.from(byEndpoint.values()),
    duplicateIds,
  };
}

function hydrateCloudFailoverState(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if (hasHydratedFromPrimaryMysql) {
    return false;
  }
  const incomingMs = Number(parsed.updatedAtMs) || (parsed.updatedAt ? new Date(parsed.updatedAt).getTime() : 0) || 0;
  if (incomingMs < cloudFailoverState.updatedAtMs && cloudFailoverState.servers.length > 0) {
    return false;
  }

  const rawServers = Array.isArray(parsed.servers) ? parsed.servers : [];
  const hydratedServersRaw = [];
  for (const s of rawServers) {
    if (s && s.id && globalDeletedTombstones.servers.has(String(s.id))) continue;
    const clean = sanitizeServerForCloudStorage(s);
    if (clean) hydratedServersRaw.push(clean);
  }
  const { uniqueServers: hydratedServers } = deduplicateServersByEndpointNode(hydratedServersRaw);

  const hydratedAdmins =
    Array.isArray(parsed.adminAccounts) && parsed.adminAccounts.length > 0
      ? parsed.adminAccounts.map((a) => ({
          ...a,
          login: decryptServerSecret(a.encryptedLogin || a.login || ''),
          passwordHash: decryptServerSecret(a.encryptedPasswordHash || a.passwordHash || ''),
        }))
      : cloudFailoverState.adminAccounts;

  // Merge comments by ID so newer local edits or newly added comments are never lost
  let mergedComments = cloudFailoverState.comments;
  if (Array.isArray(parsed.comments)) {
    const byId = new Map();
    for (const c of cloudFailoverState.comments || []) {
      if (c && c.id && !globalDeletedTombstones.comments.has(String(c.id))) {
        byId.set(String(c.id), c);
      }
    }
    for (const c of parsed.comments) {
      if (!c || !c.id || globalDeletedTombstones.comments.has(String(c.id))) continue;
      const existing = byId.get(String(c.id));
      if (!existing) {
        byId.set(String(c.id), c);
      } else {
        const exMs = new Date(existing.updatedAt || existing.createdAt || 0).getTime() || 0;
        const inMs = new Date(c.updatedAt || c.createdAt || 0).getTime() || 0;
        if (inMs >= exMs) {
          byId.set(String(c.id), { ...existing, ...c });
        }
      }
    }
    mergedComments = Array.from(byId.values()).sort(
      (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
    );
  }

  if (Array.isArray(parsed.pendingOfflineMutations) && parsed.pendingOfflineMutations.length > 0) {
    const existingKeys = new Set(
      pendingOfflineMutationsQueue.map((m) => `${m.action}:${m.payload?.id || m.timestamp}`)
    );
    for (const item of parsed.pendingOfflineMutations) {
      if (item && item.action) {
        const k = `${item.action}:${item.payload?.id || item.timestamp}`;
        if (!existingKeys.has(k)) {
          existingKeys.add(k);
          pendingOfflineMutationsQueue.push(item);
        }
      }
    }
    cloudDirtyNeedsMysqlPush = true;
  }

  cloudFailoverState = {
    updatedAt: parsed.updatedAt || new Date().toISOString(),
    updatedAtMs: Math.max(incomingMs || 0, cloudFailoverState.updatedAtMs || 0) || Date.now(),
    yandexDiskUrl: parsed.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
    yandexFolderName: parsed.yandexFolderName || YANDEX_DISK_FOLDER_NAME,
    servers: hydratedServers.length > 0 ? hydratedServers : cloudFailoverState.servers,
    dossiers: Array.isArray(parsed.dossiers) ? parsed.dossiers : cloudFailoverState.dossiers,
    bans: Array.isArray(parsed.bans) ? parsed.bans : cloudFailoverState.bans,
    comments: mergedComments,
    chatLogs: Array.isArray(parsed.chatLogs) ? parsed.chatLogs : cloudFailoverState.chatLogs,
    scheduledTasks: Array.isArray(parsed.scheduledTasks) ? parsed.scheduledTasks : cloudFailoverState.scheduledTasks,
    adminAccounts: hydratedAdmins,
    telemetryHistory: Array.isArray(parsed.telemetryHistory)
      ? parsed.telemetryHistory.slice(-1500)
      : cloudFailoverState.telemetryHistory,
    pendingOfflineMutations: pendingOfflineMutationsQueue.slice(-500),
  };
  return true;
}

// Load initial local encrypted backup snapshot on startup
try {
  const raw = readEncryptedDiskJson(LOCAL_CLOUD_BACKUP_PATH);
  if (raw) {
    hydrateCloudFailoverState(raw);
  }
  const localYaDir = detectLocalYandexDiskFolder();
  if (localYaDir) {
    yandexDiskVerifiedMeta.localYandexDiskDir = localYaDir;
    const yaFile = path.join(localYaDir, YANDEX_BACKUP_FILENAME);
    const rawYa = readEncryptedDiskJson(yaFile);
    if (rawYa) {
      hydrateCloudFailoverState(rawYa);
    }
  }
} catch {
  // ignore initial load error
}

async function checkYandexDiskPublicFolder(force = false) {
  const now = Date.now();
  if (
    !force &&
    yandexDiskVerifiedMeta.lastCheckedAt &&
    now - new Date(yandexDiskVerifiedMeta.lastCheckedAt).getTime() < 45000
  ) {
    return yandexDiskVerifiedMeta;
  }

  try {
    const publicKeyUrl = activeMariaConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL;
    const apiUrl = `https://cloud-api.yandex.net/v1/disk/public/resources?public_key=${encodeURIComponent(publicKeyUrl)}&limit=50`;
    const rawJson = await fetchHttpsText(apiUrl, 3500);
    if (rawJson) {
      const meta = JSON.parse(rawJson);
      if (meta && meta.name) {
        yandexDiskVerifiedMeta = {
          verified: true,
          folderName: meta.name || YANDEX_DISK_FOLDER_NAME,
          publicUrl: publicKeyUrl,
          publicKey: meta.public_key || '',
          resourceId: meta.resource_id || '',
          lastCheckedAt: new Date().toISOString(),
          localYandexDiskDir: detectLocalYandexDiskFolder(),
        };

        // Check if arma-commander-backup.json exists inside the public Yandex Disk folder
        const items = (meta._embedded && Array.isArray(meta._embedded.items)) ? meta._embedded.items : [];
        const backupItem = items.find((it) => it && it.name === YANDEX_BACKUP_FILENAME);
        if (backupItem && backupItem.file) {
          const fileContent = await fetchHttpsText(backupItem.file, 4500);
          if (fileContent) {
            try {
              const parsedBackup = JSON.parse(fileContent);
              hydrateCloudFailoverState(parsedBackup);
            } catch {
              // ignore malformed JSON
            }
          }
        }
      }
    }
  } catch {
    // ignore network error
  }
  return yandexDiskVerifiedMeta;
}

async function pullCloudFailoverSnapshot(force = false) {
  const now = Date.now();
  if (!force && now - lastCloudPullAtMs < 2500) {
    return cloudFailoverState;
  }
  lastCloudPullAtMs = now;

  // 1. Check Yandex Disk public folder metadata & file in background
  checkYandexDiskPublicFolder(false).catch(() => {});

  // 2. Read local encrypted backup snapshot on disk
  try {
    const raw = readEncryptedDiskJson(LOCAL_CLOUD_BACKUP_PATH);
    if (raw) {
      hydrateCloudFailoverState(raw);
    }
  } catch {
    // ignore
  }

  return cloudFailoverState;
}

async function pushCloudFailoverSnapshot(stateToSave, forceImmediate = false) {
  const now = Date.now();
  const cleanServers = Array.isArray(stateToSave.servers)
    ? stateToSave.servers.map(sanitizeServerForCloudStorage).filter(Boolean)
    : cloudFailoverState.servers;

  const rawAdmins =
    Array.isArray(stateToSave.adminAccounts) && stateToSave.adminAccounts.length > 0
      ? stateToSave.adminAccounts
      : cloudFailoverState.adminAccounts;

  const decryptedAdminsInMemory = rawAdmins.map((a) => ({
    ...a,
    login: decryptServerSecret(a.encryptedLogin || a.login || ''),
    passwordHash: decryptServerSecret(a.encryptedPasswordHash || a.passwordHash || ''),
  }));

  const encryptedAdminsForStorage = decryptedAdminsInMemory.map((a) => {
    const encLogin = encryptEncV2Utf8Node(a.login || '');
    const encPass = encryptEncV2Utf8Node(a.passwordHash || '');
    return {
      ...a,
      login: encLogin,
      passwordHash: encPass,
      encryptedLogin: encLogin,
      encryptedPasswordHash: encPass,
    };
  });

  // Encrypted snapshot for external cloud & local disk storage (logins, passwords, RCON credentials encrypted)
  const snapshotForExternalCloud = {
    updatedAt: new Date(now).toISOString(),
    updatedAtMs: now,
    yandexDiskUrl: activeMariaConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
    yandexFolderName: yandexDiskVerifiedMeta.folderName || YANDEX_DISK_FOLDER_NAME,
    encryptionStandard: 'AES-256-ENCv2',
    servers: cleanServers.map((s) => ({
      ...s,
      ip: s.ip,
      port: s.port,
      rconPort: s.rconPort,
      rconPassword: s.encryptedRconPassword || encryptServerSecret(s.rconPassword),
      encryptedIp: s.ip,
      encryptedPort: String(s.port),
      encryptedRconPort: String(s.rconPort),
      encryptedRconPassword: s.encryptedRconPassword || encryptServerSecret(s.rconPassword),
    })),
    dossiers: Array.isArray(stateToSave.dossiers) ? stateToSave.dossiers.slice(0, 600) : cloudFailoverState.dossiers.slice(0, 600),
    bans: Array.isArray(stateToSave.bans) ? stateToSave.bans.slice(0, 400) : cloudFailoverState.bans.slice(0, 400),
    comments: Array.isArray(stateToSave.comments) ? stateToSave.comments : cloudFailoverState.comments,
    chatLogs: Array.isArray(stateToSave.chatLogs) ? stateToSave.chatLogs : cloudFailoverState.chatLogs,
    scheduledTasks: Array.isArray(stateToSave.scheduledTasks) ? stateToSave.scheduledTasks : cloudFailoverState.scheduledTasks,
    adminAccounts: encryptedAdminsForStorage,
    telemetryHistory: Array.isArray(stateToSave.telemetryHistory)
      ? stateToSave.telemetryHistory.slice(-400)
      : cloudFailoverState.telemetryHistory.slice(-400),
    pendingOfflineMutations: pendingOfflineMutationsQueue.slice(-500),
  };

  // Update in-memory failover state (with decrypted admin accounts & server IPs in RAM)
  cloudFailoverState = {
    ...snapshotForExternalCloud,
    servers: cleanServers,
    adminAccounts: decryptedAdminsInMemory,
  };
  lastCloudSyncAt = snapshotForExternalCloud.updatedAt;

  // Throttle local disk & cloud mirror writes during high-frequency syncs unless forceImmediate is true
  if (!forceImmediate && now - lastCloudDiskWriteAtMs < 25000) {
    return snapshotForExternalCloud;
  }
  lastCloudDiskWriteAtMs = now;

  // 1. Write to local backup file (`yandex-cloud-backup.json`) fully encrypted with AES-256 ENCv2
  writeEncryptedDiskJson(LOCAL_CLOUD_BACKUP_PATH, snapshotForExternalCloud);

  // 2. Write to local synced Yandex.Disk folder if present on PC
  const localYaDir = yandexDiskVerifiedMeta.localYandexDiskDir || detectLocalYandexDiskFolder();
  if (localYaDir) {
    writeEncryptedDiskJson(path.join(localYaDir, YANDEX_BACKUP_FILENAME), snapshotForExternalCloud);
  }

  // Throttle network cloud pushes unless forceImmediate is true
  if (!forceImmediate && now - lastCloudPushAtMs < 25000) {
    return snapshotForExternalCloud;
  }
  lastCloudPushAtMs = now;

  // 4. If Yandex OAuth token or YANDEX_DISK_TOKEN is configured, upload database backup to Yandex Disk REST API
  const token = activeMariaConfig.yandexOAuthToken || process.env.YANDEX_DISK_TOKEN;
  if (token) {
    try {
      const uploadPath = encodeURIComponent(`disk:/ArmaCommander/${YANDEX_BACKUP_FILENAME}`);
      const getUploadUrlRes = await fetch(
        `https://cloud-api.yandex.net/v1/disk/resources/upload?path=${uploadPath}&overwrite=true`,
        {
          method: 'GET',
          headers: { Authorization: `OAuth ${token.trim()}` },
        }
      );
      if (getUploadUrlRes.ok) {
        const uploadMeta = await getUploadUrlRes.json();
        if (uploadMeta && uploadMeta.href) {
          await fetch(uploadMeta.href, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: serializedEncrypted,
          });
        }
      }
    } catch {
      // ignore optional OAuth upload error
    }
  }

  return snapshotForExternalCloud;
}

function getCloudStateCounts() {
  return {
    servers: cloudFailoverState.servers.length,
    dossiers: cloudFailoverState.dossiers.length,
    bans: cloudFailoverState.bans.length,
    comments: cloudFailoverState.comments.length,
    chatLogs: cloudFailoverState.chatLogs.length,
    scheduledTasks: cloudFailoverState.scheduledTasks.length,
    adminAccounts: cloudFailoverState.adminAccounts.length,
    telemetryHistory: cloudFailoverState.telemetryHistory.length,
  };
}

// Authoritative Tombstone Registry synced via MariaDB ai_bot_state_store ('deleted_entities_tombstones')
// Prevents any client's local cache or failover state from ever resurrecting deleted comments, bans, dossiers, chats, or tasks.
const globalDeletedTombstones = {
  dossiers: new Set(),
  bans: new Set(),
  comments: new Set(),
  chatLogs: new Set(),
  tasks: new Set(),
  servers: new Set(),
  admins: new Set(),
  clearedChatServers: new Map(), // serverId ('all' or id) -> timestampMs
};

function recordDeletedTombstone(category, idOrKey, timestampMs = Date.now()) {
  if (!idOrKey) return;
  const cleanKey = String(idOrKey).trim();
  if (!cleanKey) return;
  if (category === 'clearedChatServers') {
    globalDeletedTombstones.clearedChatServers.set(cleanKey, Number(timestampMs) || Date.now());
    return;
  }
  const setRef = globalDeletedTombstones[category];
  if (setRef instanceof Set) {
    setRef.add(category === 'dossiers' ? cleanKey.toLowerCase() : cleanKey);
    if (setRef.size > 5000) {
      const firstVal = setRef.values().next().value;
      if (firstVal !== undefined) setRef.delete(firstVal);
    }
  }
}

function removeDeletedTombstone(category, idOrKey) {
  if (!idOrKey) return;
  const cleanKey = String(idOrKey).trim();
  const setRef = globalDeletedTombstones[category];
  if (setRef instanceof Set) {
    setRef.delete(category === 'dossiers' ? cleanKey.toLowerCase() : cleanKey);
  }
}

function serializeDeletedTombstones() {
  const clearedObj = {};
  for (const [k, v] of globalDeletedTombstones.clearedChatServers.entries()) {
    clearedObj[k] = v;
  }
  return {
    dossiers: Array.from(globalDeletedTombstones.dossiers).slice(-2000),
    bans: Array.from(globalDeletedTombstones.bans).slice(-2000),
    comments: Array.from(globalDeletedTombstones.comments).slice(-3000),
    chatLogs: Array.from(globalDeletedTombstones.chatLogs).slice(-3000),
    tasks: Array.from(globalDeletedTombstones.tasks).slice(-1000),
    servers: Array.from(globalDeletedTombstones.servers).slice(-500),
    admins: Array.from(globalDeletedTombstones.admins).slice(-500),
    clearedChatServers: clearedObj,
  };
}

function hydrateDeletedTombstones(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return;
  const loadSet = (cat, arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (item) recordDeletedTombstone(cat, item);
    }
  };
  loadSet('dossiers', rawObj.dossiers);
  loadSet('bans', rawObj.bans);
  loadSet('comments', rawObj.comments);
  loadSet('chatLogs', rawObj.chatLogs);
  loadSet('tasks', rawObj.tasks);
  loadSet('servers', rawObj.servers);
  loadSet('admins', rawObj.admins);
  if (rawObj.clearedChatServers && typeof rawObj.clearedChatServers === 'object') {
    for (const [srvKey, tsVal] of Object.entries(rawObj.clearedChatServers)) {
      const prevTs = globalDeletedTombstones.clearedChatServers.get(srvKey) || 0;
      const numTs = Number(tsVal) || 0;
      if (numTs > prevTs) {
        globalDeletedTombstones.clearedChatServers.set(srvKey, numTs);
      }
    }
  }
}

async function persistDeletedTombstonesToMaria(pool) {
  if (!pool) return;
  try {
    const payload = serializeDeletedTombstones();
    await pool.execute(
      `INSERT INTO \`ai_bot_state_store\` (\`store_key\`, \`payload_json\`) VALUES ('deleted_entities_tombstones', ?)
       ON DUPLICATE KEY UPDATE \`payload_json\` = VALUES(\`payload_json\`), \`updated_at\` = CURRENT_TIMESTAMP`,
      [JSON.stringify(payload)]
    );
  } catch {}
}

function isChatMessageTombstoned(m) {
  if (!m || !m.id) return true;
  if (globalDeletedTombstones.chatLogs.has(String(m.id))) return true;
  const msgTs = Number(m.timestamp) || 0;
  const clearAllTs = globalDeletedTombstones.clearedChatServers.get('all') || 0;
  if (clearAllTs > 0 && msgTs > 0 && msgTs <= clearAllTs) return true;
  const srvId = String(m.serverId || '').trim();
  if (srvId) {
    const clearSrvTs = globalDeletedTombstones.clearedChatServers.get(srvId) || 0;
    if (clearSrvTs > 0 && msgTs > 0 && msgTs <= clearSrvTs) return true;
  }
  return false;
}

function mergePushDataIntoCloudState(pushData) {
  if (!pushData || typeof pushData !== 'object') return false;
  let changed = false;

  if (Array.isArray(pushData.servers) && pushData.servers.length > 0) {
    const byId = new Map(cloudFailoverState.servers.map((s) => [s.id, s]));
    for (const incoming of pushData.servers) {
      if (!incoming || !incoming.id) continue;
      if (globalDeletedTombstones.servers.has(String(incoming.id))) continue;
      const prev = byId.get(incoming.id);
      const merged = sanitizeServerForCloudStorage({
        ...(prev || {}),
        ...incoming,
        name: prev && prev.name ? prev.name : incoming.name,
      });
      if (merged) {
        byId.set(merged.id, merged);
        changed = true;
      }
    }
    cloudFailoverState.servers = Array.from(byId.values()).sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0));
  }

  if (Array.isArray(pushData.dossiers) && pushData.dossiers.length > 0) {
    const byGuid = new Map(cloudFailoverState.dossiers.map((d) => [d.playerGuid, d]));
    for (const d of pushData.dossiers) {
      if (!d || !d.playerGuid) continue;
      if (globalDeletedTombstones.dossiers.has(String(d.playerGuid).toLowerCase())) continue;
      const prev = byGuid.get(d.playerGuid) || {};
      byGuid.set(d.playerGuid, {
        ...prev,
        ...d,
        totalSessions: Math.max(Number(prev.totalSessions) || 1, Number(d.totalSessions) || 1),
        totalPlayMinutes: Math.max(Number(prev.totalPlayMinutes) || 0, Number(d.totalPlayMinutes) || 0),
      });
      changed = true;
    }
    cloudFailoverState.dossiers = Array.from(byGuid.values());
  }

  if (Array.isArray(pushData.bans) && pushData.bans.length > 0) {
    const byId = new Map(cloudFailoverState.bans.map((b) => [b.id, b]));
    for (const b of pushData.bans) {
      if (b && b.id && !globalDeletedTombstones.bans.has(String(b.id))) {
        byId.set(b.id, { ...(byId.get(b.id) || {}), ...b });
        changed = true;
      }
    }
    cloudFailoverState.bans = Array.from(byId.values());
  }

  if (Array.isArray(pushData.comments) && pushData.comments.length > 0) {
    const byId = new Map(cloudFailoverState.comments.map((c) => [c.id, c]));
    for (const c of pushData.comments) {
      if (c && c.id && !globalDeletedTombstones.comments.has(String(c.id))) {
        byId.set(c.id, { ...(byId.get(c.id) || {}), ...c });
        changed = true;
      }
    }
    cloudFailoverState.comments = Array.from(byId.values());
  }

  if (Array.isArray(pushData.chatLogs) && pushData.chatLogs.length > 0) {
    const byId = new Map(cloudFailoverState.chatLogs.map((m) => [m.id, m]));
    for (const m of pushData.chatLogs) {
      if (!m || !m.id || isChatMessageTombstoned(m)) continue;
      const isExplicitAdminOrRcon =
        m.senderGuid === 'rcon-engine' || m.senderGuid === 'admin-console' || m.senderGuid === 'admin-pm';
      if (isExplicitAdminOrRcon || !isNoisyRconSystemMessage(m.message)) {
        byId.set(m.id, m);
        changed = true;
      }
    }
    cloudFailoverState.chatLogs = Array.from(byId.values())
      .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
  }

  if (Array.isArray(pushData.scheduledTasks) && pushData.scheduledTasks.length > 0) {
    const byId = new Map(cloudFailoverState.scheduledTasks.map((t) => [t.id, t]));
    for (const t of pushData.scheduledTasks) {
      if (t && t.id && !globalDeletedTombstones.tasks.has(String(t.id))) {
        byId.set(t.id, { ...(byId.get(t.id) || {}), ...t });
        changed = true;
      }
    }
    cloudFailoverState.scheduledTasks = Array.from(byId.values());
  }

  if (Array.isArray(pushData.adminAccounts) && pushData.adminAccounts.length > 0) {
    const byId = new Map(cloudFailoverState.adminAccounts.map((a) => [a.id, a]));
    for (const a of pushData.adminAccounts) {
      if (a && a.id && !globalDeletedTombstones.admins.has(String(a.id))) {
        byId.set(a.id, { ...(byId.get(a.id) || {}), ...a });
        changed = true;
      }
    }
    cloudFailoverState.adminAccounts = Array.from(byId.values());
  }

  return changed;
}

function applyMutationToCloudFailoverState(action, payload) {
  cloudFailoverState.updatedAtMs = Date.now();
  cloudFailoverState.updatedAt = new Date().toISOString();
  switch (action) {
    case 'saveServer': {
      const isExplicit = Boolean(payload?.isExplicitAdminSave || payload?.allowNew);
      const srvId = payload && payload.id ? String(payload.id).trim() : '';
      if (!srvId) break;
      if (!isExplicit && globalDeletedTombstones.servers.has(srvId)) {
        break;
      }
      const clean = sanitizeServerForCloudStorage(payload);
      if (clean) {
        if (isExplicit) {
          removeDeletedTombstone('servers', clean.id);
        }
        const idx = cloudFailoverState.servers.findIndex((s) => s.id === clean.id);
        if (idx >= 0) {
          const prev = cloudFailoverState.servers[idx];
          const nextNodeId =
            payload.nodeId !== undefined
              ? clean.nodeId
              : prev.nodeId;
          const nextInstallPath =
            payload.installPath !== undefined
              ? clean.installPath
              : prev.installPath;
          const nextModsPath =
            payload.modsPath !== undefined
              ? clean.modsPath
              : prev.modsPath;
          const nextIsAutoStart =
            payload.isAutoStart !== undefined
              ? clean.isAutoStart
              : prev.isAutoStart !== undefined
              ? prev.isAutoStart
              : true;
          const nextNodeConfig =
            clean.nodeConfig && typeof clean.nodeConfig === 'object'
              ? clean.nodeConfig
              : prev.nodeConfig;
          cloudFailoverState.servers[idx] = {
            ...prev,
            ...clean,
            enabled: payload.enabled !== undefined ? clean.enabled : prev.enabled !== false,
            nodeId: nextNodeId,
            installPath: nextInstallPath,
            modsPath: nextModsPath,
            isAutoStart: nextIsAutoStart,
            nodeConfig: nextNodeConfig,
            name:
              !isExplicit && !isRawIpPortServerNameNode(prev.name) && isRawIpPortServerNameNode(clean.name)
                ? prev.name
                : clean.name,
          };
        } else if (isExplicit) {
          cloudFailoverState.servers.push(clean);
        }
        const { uniqueServers } = deduplicateServersByEndpointNode(cloudFailoverState.servers);
        cloudFailoverState.servers = uniqueServers;
      }
      break;
    }
    case 'deleteServer':
      if (payload && payload.id) {
        const delId = String(payload.id).trim();
        recordDeletedTombstone('servers', delId);
        serverCredentialsVaultById.delete(delId);
        cloudFailoverState.servers = cloudFailoverState.servers.filter(
          (s) => s.id !== delId && s.ip !== delId
        );
        for (const [sessKey, sessObj] of persistentRconSessions.entries()) {
          if (sessObj && (String(sessObj.serverId || '') === delId || sessKey.startsWith(`${delId}:`))) {
            destroyPersistentRconSession(sessKey);
          }
        }
      }
      break;
    case 'saveServerOrder': {
      const { orderedIds = [] } = payload || {};
      cloudFailoverState.servers = cloudFailoverState.servers.map((s) => {
        const idx = orderedIds.indexOf(s.id);
        return idx >= 0 ? { ...s, orderIndex: idx } : s;
      }).sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0));
      break;
    }
    case 'saveDossier':
      if (payload && payload.playerGuid) {
        removeDeletedTombstone('dossiers', payload.playerGuid);
        const idx = cloudFailoverState.dossiers.findIndex(
          (d) => String(d.playerGuid || '').toLowerCase() === String(payload.playerGuid).toLowerCase()
        );
        if (idx >= 0) cloudFailoverState.dossiers[idx] = { ...cloudFailoverState.dossiers[idx], ...payload };
        else cloudFailoverState.dossiers.unshift(payload);
      }
      break;
    case 'deleteDossier': {
      const targetGuidLower = String((payload && (payload.playerGuid || payload.guid)) || '').trim().toLowerCase();
      const targetId = String((payload && payload.id) || '').trim();
      if (targetGuidLower) recordDeletedTombstone('dossiers', targetGuidLower);
      if (targetGuidLower || targetId) {
        cloudFailoverState.dossiers = cloudFailoverState.dossiers.filter((d) => {
          const g = String(d.playerGuid || '').trim().toLowerCase();
          if (targetGuidLower && g === targetGuidLower) return false;
          if (targetId && String(d.id || '') === targetId) return false;
          return true;
        });
      }
      break;
    }
    case 'batchImportDossiers': {
      const { dossiers = [], comments = [], isFinalChunk = true } = payload || {};
      if (Array.isArray(dossiers) && dossiers.length > 0 && isFinalChunk) {
        const recentSlice = dossiers.slice(0, 600);
        const byGuid = new Map(cloudFailoverState.dossiers.slice(0, 1200).map((d) => [d.playerGuid, d]));
        for (const d of recentSlice) {
          if (d && d.playerGuid && !globalDeletedTombstones.dossiers.has(String(d.playerGuid).toLowerCase())) {
            byGuid.set(d.playerGuid, { ...(byGuid.get(d.playerGuid) || {}), ...d });
          }
        }
        cloudFailoverState.dossiers = Array.from(byGuid.values()).slice(0, 1200);
      }
      if (Array.isArray(comments) && comments.length > 0) {
        const byId = new Map(cloudFailoverState.comments.slice(0, 1000).map((c) => [c.id, c]));
        for (const c of comments.slice(0, 500)) {
          if (c && c.id && !globalDeletedTombstones.comments.has(String(c.id))) byId.set(c.id, c);
        }
        cloudFailoverState.comments = Array.from(byId.values()).slice(0, 1000);
      }
      break;
    }
    case 'syncLivePlayers': {
      const { serverId, serverName, dossiers = [], offlineGuids = [], isAuthoritative = true, nowIso } = payload || {};
      const byGuid = new Map(cloudFailoverState.dossiers.map((d) => [d.playerGuid, d]));
      const liveGuidSet = new Set();
      for (const d of dossiers) {
        if (d && d.playerGuid) {
          removeDeletedTombstone('dossiers', d.playerGuid);
          liveGuidSet.add(String(d.playerGuid).toLowerCase());
          byGuid.set(d.playerGuid, { ...(byGuid.get(d.playerGuid) || {}), ...d });
        }
      }
      const offlineSet = new Set(
        Array.isArray(offlineGuids) ? offlineGuids.map((g) => String(g).toLowerCase()) : []
      );
      for (const [guidKey, existing] of byGuid.entries()) {
        if (!existing) continue;
        const gLower = String(guidKey || '').toLowerCase();
        const isOnTargetServer =
          Boolean(serverId && existing.serverId === serverId) ||
          Boolean(serverName && existing.serverName === serverName);
        if (
          offlineSet.has(gLower) ||
          (isAuthoritative !== false && serverId && existing.isOnlineNow && isOnTargetServer && !liveGuidSet.has(gLower))
        ) {
          byGuid.set(guidKey, {
            ...existing,
            isOnlineNow: false,
            lastSeen: nowIso || new Date().toISOString(),
          });
        }
      }
      cloudFailoverState.dossiers = Array.from(byGuid.values());
      break;
    }
    case 'addBan':
    case 'updateBan':
      if (payload && payload.id) {
        removeDeletedTombstone('bans', payload.id);
        const idx = cloudFailoverState.bans.findIndex((b) => b.id === payload.id);
        if (idx >= 0) cloudFailoverState.bans[idx] = payload;
        else cloudFailoverState.bans.unshift(payload);

        const targetGuidLower = String(payload.playerGuid || payload.targetGuid || '').trim().toLowerCase();
        const targetNameLower = String(payload.playerName || '').trim().toLowerCase();
        const nowIso = payload.bannedAt || new Date().toISOString();
        const newHistEntry = {
          id: String(payload.id),
          reason: String(payload.reason || 'Нарушение правил'),
          bannedBy: String(payload.bannedBy || 'Admin'),
          adminId: String(payload.adminId || ''),
          bannedAt: nowIso,
          expiresAt: String(payload.expiresAt || 'PERMANENT'),
          duration: String(payload.duration || 'Навсегда'),
          banType: String(payload.banType || 'guid'),
          serverId: payload.serverId ? String(payload.serverId) : undefined,
          serverName: payload.serverName ? String(payload.serverName) : undefined,
          playerName: payload.playerName ? String(payload.playerName) : undefined,
          targetGuid: normalizeRealGuid(payload.targetGuid || payload.playerGuid) || undefined,
          targetIp: payload.targetIp ? String(payload.targetIp) : undefined,
          active: payload.active !== false,
        };
        let matchedAnyDossier = false;

        cloudFailoverState.dossiers = cloudFailoverState.dossiers.map((d) => {
          const identity = extractPlayerIdentity(d);
          if (doesBanBelongToPlayer(payload, identity)) {
            matchedAnyDossier = true;
            const merged = mergeAndDeduplicateBanHistory({
              storedHistory: Array.isArray(d.banHistory) ? d.banHistory : [],
              matchedBans: [newHistEntry],
              resetAtIso: d.banCountResetAt || '',
              deletedBanIds: globalDeletedTombstones.bans,
              playerIdentity: identity,
            });
            return {
              ...d,
              totalBans: merged.length,
              banHistory: merged,
            };
          }
          return d;
        });

        if (!matchedAnyDossier && (targetGuidLower || targetNameLower)) {
          const synthGuid = payload.playerGuid || payload.targetGuid || `ban-guid-${Date.now()}`;
          cloudFailoverState.dossiers.unshift({
            id: `dos-${String(synthGuid).substring(0, 16)}`,
            playerGuid: String(synthGuid),
            steamId: targetSteam,
            currentNickname: String(payload.playerName || 'Unknown'),
            allNicknames: [{ name: String(payload.playerName || 'Unknown'), lastUsed: nowIso }],
            allIps: targetIp ? [{ ip: targetIp, lastUsed: nowIso, country: 'RU' }] : [],
            serversPlayed: [],
            lastIp: targetIp || '0.0.0.0',
            country: detectCountryHeuristicNode(targetIp || '0.0.0.0'),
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
            serverId: String(payload.serverId || ''),
            serverName: '',
            side: 'BLUFOR',
            ping: 0,
            slotId: 0,
          });
        }
      }
      break;
    case 'removeBan':
      if (payload && payload.id) {
        const unbanType = payload.unbanType === 'expired' ? 'expired' : 'admin';
        const unbannedBy = unbanType === 'expired' ? '' : String(payload.unbannedBy || 'Admin');
        const unbannedByAdminId = unbanType === 'expired' ? '' : String(payload.unbannedByAdminId || '');
        const unbanReason =
          payload.unbanReason ||
          (unbanType === 'expired'
            ? 'Вышел срок блокировки'
            : `Снят администратором (${unbannedBy})`);
        const unbannedAt = String(payload.unbannedAt || new Date().toISOString());
        cloudFailoverState.bans = cloudFailoverState.bans.map((b) =>
          b.id === payload.id
            ? { ...b, active: false, unbanType, unbanReason, unbannedBy, unbannedByAdminId, unbannedAt }
            : b
        );
        cloudFailoverState.dossiers = cloudFailoverState.dossiers.map((d) => {
          if (!Array.isArray(d.banHistory) || d.banHistory.length === 0) return d;
          const hasMatch = d.banHistory.some((h) => h && h.id === payload.id);
          if (!hasMatch) return d;
          return {
            ...d,
            banHistory: d.banHistory.map((h) =>
              h && h.id === payload.id
                ? { ...h, active: false, unbanType, unbanReason, unbannedBy, unbannedByAdminId, unbannedAt }
                : h
            ),
          };
        });
      }
      break;
    case 'resetPlayerBansCount': {
      const { playerGuid, steamId, playerName } = payload || {};
      const resetGuidLower = String(playerGuid || '').trim().toLowerCase();
      const resetSteam = String(steamId || '').trim();
      const resetNameLower = String(playerName || '').trim().toLowerCase();
      const resetIso = new Date().toISOString();
      cloudFailoverState.dossiers = cloudFailoverState.dossiers.map((d) => {
        const dGuidLower = String(d.playerGuid || '').trim().toLowerCase();
        const dSteam = String(d.steamId || '').trim();
        const dNameLower = String(d.currentNickname || '').trim().toLowerCase();
        if (
          (resetGuidLower && dGuidLower === resetGuidLower) ||
          (resetSteam && dSteam && dSteam === resetSteam) ||
          (resetNameLower && dNameLower === resetNameLower)
        ) {
          if (Array.isArray(d.banHistory)) {
            for (const h of d.banHistory) {
              if (h && h.id) recordDeletedTombstone('bans', h.id);
            }
          }
          return { ...d, totalBans: 0, banHistory: [], banCountResetAt: resetIso };
        }
        return d;
      });
      cloudFailoverState.bans = cloudFailoverState.bans.filter((b) => {
        if (b.active !== false) return true;
        const bGuidLower = String(b.playerGuid || b.targetGuid || '').trim().toLowerCase();
        const bSteam = String(b.steamId || '').trim();
        const bNameLower = String(b.playerName || '').trim().toLowerCase();
        if (
          (resetGuidLower && bGuidLower === resetGuidLower) ||
          (resetSteam && bSteam && bSteam === resetSteam) ||
          (resetNameLower && bNameLower === resetNameLower)
        ) {
          if (b.id) recordDeletedTombstone('bans', b.id);
          return false;
        }
        return true;
      });
      break;
    }
    case 'deleteSingleBanFromHistory': {
      const { playerGuid, steamId, playerName, banId } = payload || {};
      if (banId) {
        recordDeletedTombstone('bans', banId);
        cloudFailoverState.bans = cloudFailoverState.bans.filter((b) => b.id !== banId);
      }
      const cleanGuid = String(playerGuid || '').trim().toLowerCase();
      const cleanSteam = String(steamId || '').trim();
      const cleanName = String(playerName || '').trim().toLowerCase();
      cloudFailoverState.dossiers = cloudFailoverState.dossiers.map((d) => {
        const dGuid = String(d.playerGuid || '').trim().toLowerCase();
        const dSteam = String(d.steamId || '').trim();
        const dName = String(d.currentNickname || '').trim().toLowerCase();
        const match =
          (cleanGuid && dGuid === cleanGuid) ||
          (cleanSteam && dSteam === cleanSteam) ||
          (cleanName && dName === cleanName);
        if (!match) return d;
        const existingHistory = Array.isArray(d.banHistory) ? d.banHistory : [];
        const filteredHistory = existingHistory.filter((h) => h && String(h.id) !== String(banId));
        const currentTotal = typeof d.totalBans === 'number' ? d.totalBans : existingHistory.length || 1;
        const newTotal = Math.max(0, currentTotal - 1);
        return {
          ...d,
          totalBans: newTotal,
          banHistory: filteredHistory,
        };
      });
      break;
    }
    case 'addComment':
      if (payload && payload.id) {
        removeDeletedTombstone('comments', payload.id);
        const idx = cloudFailoverState.comments.findIndex((c) => c.id === payload.id);
        if (idx >= 0) cloudFailoverState.comments[idx] = payload;
        else cloudFailoverState.comments.unshift(payload);
      }
      break;
    case 'deleteComment':
      if (payload && payload.id) {
        recordDeletedTombstone('comments', payload.id);
        cloudFailoverState.comments = cloudFailoverState.comments.filter((c) => c.id !== payload.id);
      }
      break;
    case 'logChat': {
      const isExplicitAdminOrRcon =
        payload &&
        (payload.senderGuid === 'rcon-engine' ||
          payload.senderGuid === 'admin-console' ||
          payload.senderGuid === 'admin-pm');
      if (payload && payload.id && (isExplicitAdminOrRcon || !isNoisyRconSystemMessage(payload.message))) {
        const dedup = getCanonicalChatDedupInfo(
          payload.serverId,
          payload.channel,
          payload.senderName,
          payload.message
        );
        const ts = Number(payload.timestamp) || Date.now();
        const isSysJoinLeave = dedup.key.startsWith('sys-join|') || dedup.key.startsWith('sys-leave|');
        const oppositePrefix = dedup.key.startsWith('sys-join|')
          ? dedup.key.replace(/^sys-join\|/, 'sys-leave|')
          : dedup.key.startsWith('sys-leave|')
          ? dedup.key.replace(/^sys-leave\|/, 'sys-join|')
          : '';

        let isDuplicate = false;
        if (isSysJoinLeave) {
          const relatedEvents = cloudFailoverState.chatLogs
            .filter((m) => Math.abs((Number(m.timestamp) || 0) - ts) <= dedup.windowMs)
            .map((m) => ({
              m,
              d: getCanonicalChatDedupInfo(m.serverId, m.channel, m.senderName, m.message),
            }))
            .filter((x) => x.d.key === dedup.key || (oppositePrefix && x.d.key === oppositePrefix))
            .sort((a, b) => (Number(b.m.timestamp) || 0) - (Number(a.m.timestamp) || 0));

          if (relatedEvents.length > 0 && relatedEvents[0].d.key === dedup.key) {
            isDuplicate = true;
          }
        } else {
          isDuplicate = cloudFailoverState.chatLogs.some((m) => {
            if (m.id === payload.id) return true;
            if (Math.abs((Number(m.timestamp) || 0) - ts) > dedup.windowMs) return false;
            const d = getCanonicalChatDedupInfo(m.serverId, m.channel, m.senderName, m.message);
            return d.key === dedup.key;
          });
        }

        if (!isDuplicate) {
          cloudFailoverState.chatLogs = [payload, ...cloudFailoverState.chatLogs];
        }
      }
      break;
    }
    case 'deleteChatLog':
      if (payload && payload.id) {
        recordDeletedTombstone('chatLogs', payload.id);
        cloudFailoverState.chatLogs = cloudFailoverState.chatLogs.filter((m) => m.id !== payload.id);
      }
      break;
    case 'clearChatLogs': {
      const targetSrvId = payload && payload.serverId ? String(payload.serverId) : 'all';
      const targetSrvName =
        payload && payload.serverName ? String(payload.serverName).trim().toLowerCase() : '';
      recordDeletedTombstone('clearedChatServers', targetSrvId, Date.now());
      if (targetSrvId && targetSrvId !== 'all') {
        cloudFailoverState.chatLogs = cloudFailoverState.chatLogs.filter((m) => {
          if (String(m.serverId || '') === targetSrvId) {
            if (m.id) recordDeletedTombstone('chatLogs', m.id);
            return false;
          }
          if (targetSrvName && String(m.serverName || '').trim().toLowerCase() === targetSrvName) {
            if (m.id) recordDeletedTombstone('chatLogs', m.id);
            return false;
          }
          return true;
        });
      } else {
        for (const m of cloudFailoverState.chatLogs) {
          if (m && m.id) recordDeletedTombstone('chatLogs', m.id);
        }
        cloudFailoverState.chatLogs = [];
      }
      break;
    }
    case 'claimTaskExecution':
    case 'saveTask':
      if (payload && (payload.id || payload.taskId)) {
        const taskObj = payload.task || payload;
        const tId = String(taskObj.id || payload.taskId);
        removeDeletedTombstone('tasks', tId);
        const idx = cloudFailoverState.scheduledTasks.findIndex((t) => t.id === tId);
        if (idx >= 0) {
          cloudFailoverState.scheduledTasks[idx] = {
            ...cloudFailoverState.scheduledTasks[idx],
            ...taskObj,
            id: tId,
            lastExecuted: payload.nowIso || taskObj.lastExecuted || cloudFailoverState.scheduledTasks[idx].lastExecuted,
            executionCount:
              payload.executionCount !== undefined
                ? Number(payload.executionCount)
                : taskObj.executionCount !== undefined
                ? Number(taskObj.executionCount)
                : (Number(cloudFailoverState.scheduledTasks[idx].executionCount) || 0) + 1,
          };
        } else if (taskObj && taskObj.title) {
          cloudFailoverState.scheduledTasks.push(taskObj);
        }
      }
      break;
    case 'deleteTask':
      if (payload && payload.id) {
        cloudFailoverState.scheduledTasks = cloudFailoverState.scheduledTasks.filter((t) => t.id !== payload.id);
      }
      break;
    case 'toggleTask':
      if (payload && payload.id) {
        cloudFailoverState.scheduledTasks = cloudFailoverState.scheduledTasks.map((t) =>
          t.id === payload.id ? { ...t, enabled: Boolean(payload.enabled) } : t
        );
      }
      break;
    case 'saveAdmin':
      if (payload && payload.id) {
        const idx = cloudFailoverState.adminAccounts.findIndex((a) => a.id === payload.id);
        const existingAdmin = idx >= 0 ? cloudFailoverState.adminAccounts[idx] : null;
        const incomingPass = String(payload.passwordHash || payload.password || '').trim();
        const isMaskedPass = !incomingPass || incomingPass === '••••••••' || incomingPass === '***';
        const resolvedPass = isMaskedPass
          ? (existingAdmin ? existingAdmin.passwordHash : '')
          : incomingPass;
        const oldNick = (existingAdmin && existingAdmin.nickname) || payload.previousNickname || '';
        const newNick = String(payload.nickname || '').trim();
        const nextAdminRecord = {
          ...(existingAdmin || {}),
          ...payload,
          passwordHash: resolvedPass,
        };
        delete nextAdminRecord.password;
        if (idx >= 0) cloudFailoverState.adminAccounts[idx] = nextAdminRecord;
        else cloudFailoverState.adminAccounts.push(nextAdminRecord);
        try {
          if (typeof saveServerAdminsFile === 'function') saveServerAdminsFile();
        } catch {}

        if (newNick) {
          cloudFailoverState.comments = cloudFailoverState.comments.map((c) => {
            if (
              (c.adminId && c.adminId === payload.id) ||
              (oldNick && c.adminName === oldNick) ||
              (payload.login && c.adminEmail && c.adminEmail.toLowerCase() === String(payload.login).toLowerCase())
            ) {
              return { ...c, adminId: payload.id, adminName: newNick };
            }
            return c;
          });
          cloudFailoverState.bans = cloudFailoverState.bans.map((b) => {
            let nextBan = b;
            if (
              (b.adminId && b.adminId === payload.id) ||
              (oldNick && b.bannedBy === oldNick)
            ) {
              nextBan = { ...nextBan, adminId: payload.id, bannedBy: newNick };
            }
            if (
              (b.unbannedByAdminId && b.unbannedByAdminId === payload.id) ||
              (oldNick && b.unbannedBy === oldNick)
            ) {
              nextBan = {
                ...nextBan,
                unbannedByAdminId: payload.id,
                unbannedBy: newNick,
                unbanReason: `Снят администратором (${newNick})`,
              };
            }
            return nextBan;
          });
          cloudFailoverState.dossiers = cloudFailoverState.dossiers.map((d) => {
            if (!Array.isArray(d.banHistory) || d.banHistory.length === 0) return d;
            return {
              ...d,
              banHistory: d.banHistory.map((h) => {
                if (!h) return h;
                let nextH = h;
                if ((h.adminId && h.adminId === payload.id) || (oldNick && h.bannedBy === oldNick)) {
                  nextH = { ...nextH, adminId: payload.id, bannedBy: newNick };
                }
                if (
                  (h.unbannedByAdminId && h.unbannedByAdminId === payload.id) ||
                  (oldNick && h.unbannedBy === oldNick)
                ) {
                  nextH = {
                    ...nextH,
                    unbannedByAdminId: payload.id,
                    unbannedBy: newNick,
                    unbanReason: `Снят администратором (${newNick})`,
                  };
                }
                return nextH;
              }),
            };
          });
        }
      }
      break;
    case 'deleteAdmin':
      if (payload && payload.id) {
        cloudFailoverState.adminAccounts = cloudFailoverState.adminAccounts.filter((a) => a.id !== payload.id);
        try {
          if (typeof saveServerAdminsFile === 'function') saveServerAdminsFile();
        } catch {}
      }
      break;
    case 'announceAppVersion':
      if (payload) {
        cloudFailoverState.appVersionAnnouncement = {
          ...(cloudFailoverState.appVersionAnnouncement || {}),
          ...payload,
          announcedAt: payload.announcedAt || new Date().toISOString(),
        };
      }
      break;
    case 'saveForbiddenNicknamesConfig':
      if (payload && typeof payload === 'object') {
        cloudFailoverState.forbiddenNicknamesConfig = {
          ...(cloudFailoverState.forbiddenNicknamesConfig || {}),
          ...payload,
          updatedAt: payload.updatedAt || new Date().toISOString(),
        };
      }
      break;
    case 'saveAutomatedTasksConfig':
      if (payload && typeof payload === 'object') {
        cloudFailoverState.automatedTasksConfig = {
          ...(cloudFailoverState.automatedTasksConfig || { enableAutomatedTasks: true, allowAdminsToggleAutomatedTasks: false }),
          ...payload,
          updatedAt: payload.updatedAt || new Date().toISOString(),
        };
      }
      break;
    case 'saveChatVisibilityFilterConfig':
      if (payload && typeof payload === 'object') {
        cloudFailoverState.chatVisibilityFilterConfig = normalizeChatVisibilityFilterConfig(payload);
      }
      break;
    case 'heartbeatAdmin': {
      const { adminId, lastActiveAt } = payload || {};
      if (adminId && lastActiveAt) {
        cloudFailoverState.adminAccounts = cloudFailoverState.adminAccounts.map((a) =>
          a.id === adminId ? { ...a, lastActiveAt } : a
        );
      }
      break;
    }
    case 'updateAdminPermissions': {
      const { adminId, role, canManageServers, permissions } = payload || {};
      if (adminId) {
        cloudFailoverState.adminAccounts = cloudFailoverState.adminAccounts.map((a) => {
          if (a.id !== adminId) return a;
          const nextRole = role || a.role || 'admin';
          const isMaster = nextRole === 'master';
          return {
            ...a,
            ...(permissions || {}),
            role: nextRole,
            canManageServers: isMaster || (canManageServers !== undefined ? Boolean(canManageServers) : Boolean(permissions?.canManageServers ?? a.canManageServers)),
            enableAutomatedTasks: isMaster
              ? true
              : permissions?.enableAutomatedTasks !== undefined
              ? Boolean(permissions.enableAutomatedTasks)
              : a.enableAutomatedTasks ?? nextRole === 'server',
          };
        });
      }
      break;
    }
    case 'recordTelemetry':
      if (Array.isArray(payload)) {
        cloudFailoverState.telemetryHistory = [...cloudFailoverState.telemetryHistory, ...payload].slice(-1000);
      } else if (payload && payload.serverId) {
        cloudFailoverState.telemetryHistory = [...cloudFailoverState.telemetryHistory, payload].slice(-1000);
      }
      break;
    default:
      break;
  }
}

// Convert ISO string or timestamp to MariaDB 13.0.2 DATETIME string 'YYYY-MM-DD HH:MM:SS'
function toMariaDateTime(val) {
  if (!val) {
    return new Date().toISOString().slice(0, 19).replace('T', ' ');
  }
  if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(val)) {
    return val.slice(0, 19);
  }
  const d = new Date(val);
  if (isNaN(d.getTime())) {
    return new Date().toISOString().slice(0, 19).replace('T', ' ');
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

// Convert MariaDB DATETIME 'YYYY-MM-DD HH:MM:SS' back to ISO string for frontend
function fromMariaDateTime(val) {
  if (!val) return new Date().toISOString();
  if (val instanceof Date) return val.toISOString();
  const str = String(val).trim();
  if (str.includes('T')) return str;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)) {
    return str.slice(0, 19).replace(' ', 'T') + 'Z';
  }
  const d = new Date(str);
  return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function decryptArrayElementNode(item) {
  if (typeof item === 'string') {
    return decryptServerSecret(item);
  }
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const copy = { ...item };
    if (typeof copy.ip === 'string') copy.ip = unwrapAndCleanIpv4Node(copy.ip);
    if (typeof copy.name === 'string') copy.name = decryptServerSecret(copy.name);
    if (typeof copy.nickname === 'string') copy.nickname = decryptServerSecret(copy.nickname);
    if (typeof copy.reason === 'string') copy.reason = decryptServerSecret(copy.reason);
    if (typeof copy.country === 'string') copy.country = decryptServerSecret(copy.country);
    return copy;
  }
  return item;
}

function safeParseJsonArray(raw, fallback = []) {
  if (!raw) return fallback;
  if (Array.isArray(raw)) return raw.map(decryptArrayElementNode);
  if (typeof raw === 'string') {
    let str = raw.trim();
    if (str.startsWith('ENCv2:') || str.startsWith('ENCv1:') || str.startsWith('ENCc1:')) {
      str = decryptServerSecret(str);
    }
    try {
      const parsed = JSON.parse(str);
      return Array.isArray(parsed) ? parsed.map(decryptArrayElementNode) : fallback;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

const mariaPoolsByKey = new Map();
const mariaPoolInitPromisesByKey = new Map();
const mariaSchemaInitByKey = new Set();

async function getMariaPoolForNode(nodeCfg, connectTimeoutMs = 8500) {
  if (!mysqlModule) {
    throw new Error('Модуль mysql2 не найден. Выполните npm install mysql2.');
  }
  const host = String(nodeCfg.host || '').trim();
  const port = Number(nodeCfg.port) || 3306;
  const user = decryptServerSecret(nodeCfg.encryptedUser || nodeCfg.user || '');
  const password = decryptServerSecret(nodeCfg.encryptedPassword || nodeCfg.password || '');
  const dbName = String(nodeCfg.database || 'arma_commander').replace(/[^a-zA-Z0-9_$]/g, '') || 'arma_commander';
  const key = `${host}:${port}:${user}:${password}:${dbName}`;

  let pool = mariaPoolsByKey.get(key);
  if (pool) {
    const nowPoolMs = Date.now();
    if (!pool.__lastVerifiedAt || nowPoolMs - pool.__lastVerifiedAt > 25000) {
      let verifyTimer = null;
      try {
        await Promise.race([
          pool.query({ sql: 'SELECT 1', timeout: 3500 }),
          new Promise((_, reject) => {
            verifyTimer = setTimeout(() => reject(new Error('MySQL pool health-check timeout')), 3800);
          }),
        ]);
        pool.__lastVerifiedAt = nowPoolMs;
      } catch (verifyErr) {
        mariaPoolsByKey.delete(key);
        pool.end().catch(() => {});
        pool = null;
      } finally {
        if (verifyTimer) clearTimeout(verifyTimer);
      }
    }
    if (pool) {
      return pool;
    }
  }

  let initPromise = mariaPoolInitPromisesByKey.get(key);
  if (!initPromise) {
    initPromise = (async () => {
      const effectiveTimeout = Math.max(connectTimeoutMs, 7500);
      const createdPool = mysqlModule.createPool({
        host,
        port,
        user,
        password,
        database: dbName,
        charset: 'utf8mb4',
        connectTimeout: effectiveTimeout,
        waitForConnections: true,
        connectionLimit: 6,
        maxIdle: 6,
        idleTimeout: 300000,
        queueLimit: 0,
        enableKeepAlive: true,
        keepAliveInitialDelay: 5000,
        dateStrings: true,
      });

      try {
        await createdPool.query('SELECT 1');
        createdPool.__lastVerifiedAt = Date.now();
      } catch (err) {
        if (err && (err.code === 'ER_BAD_DB_ERROR' || err.errno === 1049)) {
          const bootstrapConn = await mysqlModule.createConnection({
            host,
            port,
            user,
            password,
            charset: 'utf8mb4',
            connectTimeout: effectiveTimeout,
          });
          await bootstrapConn.query(
            `CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
          );
          await bootstrapConn.end();
          await createdPool.query('SELECT 1');
          createdPool.__lastVerifiedAt = Date.now();
        } else {
          await createdPool.end().catch(() => {});
          throw err;
        }
      }

      mariaPoolsByKey.set(key, createdPool);

      if (!mariaSchemaInitByKey.has(key)) {
        mariaSchemaInitByKey.add(key);
        // Ensure critical tables in background so syncMariaDB / mutateMariaDB never block for 70 ALTER queries
        ensureMariaDbSchema(createdPool).catch(() => {
          mariaSchemaInitByKey.delete(key);
        });
      }

      return createdPool;
    })();
    mariaPoolInitPromisesByKey.set(key, initPromise);
  }

  try {
    pool = await initPromise;
    return pool;
  } finally {
    mariaPoolInitPromisesByKey.delete(key);
  }
}

async function resolveActiveMariaConnection(customConfig) {
  const cfg = updateActiveMariaConfig(customConfig);

  if (cfg.forceLocalOfflineMode) {
    throw new Error('Включен автономный локальный режим (AES-256 без обращения к MySQL)');
  }

  const candidateNodes = [
    {
      id: 'primary',
      name: `Основная MySQL (${cfg.host}:${cfg.port})`,
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database: cfg.database,
      isBackupNode: false,
    },
    ...(Array.isArray(cfg.backupDatabases) ? cfg.backupDatabases : [])
      .filter((b) => b && b.enabled !== false && b.host)
      .sort((a, b) => (Number(a.priority) || 1) - (Number(b.priority) || 1))
      .map((b) => ({
        id: b.id,
        name: b.name || `Резервная MySQL (${b.host}:${b.port})`,
        host: b.host,
        port: b.port,
        user: decryptServerSecret(b.encryptedUser || b.user || ''),
        password: decryptServerSecret(b.encryptedPassword || b.password || ''),
        database: b.database || 'arma_commander',
        isBackupNode: true,
      })),
  ];

  let activeResult = null;
  const replicaPools = [];
  const errors = [];

  for (const node of candidateNodes) {
    try {
      // Primary MySQL handshake may take ~3s on remote hosts with reverse-DNS check; allow 8500ms
      const pool = await getMariaPoolForNode(node, node.isBackupNode ? 5000 : 8500);
      if (!activeResult) {
        activeResult = {
          pool,
          activeNodeId: node.id,
          activeNodeLabel: node.name,
          isBackupNode: node.isBackupNode,
          nodeHost: node.host,
          nodePort: node.port,
        };
        break;
      }
    } catch (err) {
      errors.push(`${node.name}: ${err.message || 'недоступен'}`);
    }
  }

  if (!activeResult) {
    throw new Error(errors.join(' | ') || 'Все серверы MySQL (основной и резервные) недоступны');
  }

  activeResult.replicaPools = replicaPools;
  return activeResult;
}

async function getMariaConnection(customConfig) {
  const resolved = await resolveActiveMariaConnection(customConfig);
  return resolved.pool;
}

async function replicateFullStateToMysqlPool(targetPool, state) {
  if (!targetPool || !state) return;
  try {
    for (const s of state.servers || []) {
      await mariaUpsertServer(targetPool, s, { preserveExistingName: true });
    }
    if (Array.isArray(state.dossiers) && state.dossiers.length > 0) {
      await mariaBatchUpsertDossiers(targetPool, state.dossiers.slice(0, 1000));
    }
    if (Array.isArray(state.bans) && state.bans.length > 0) {
      await mariaBatchUpsertBans(targetPool, state.bans);
    }
    if (Array.isArray(state.comments) && state.comments.length > 0) {
      await mariaBatchUpsertComments(targetPool, state.comments);
    }
    for (const m of (state.chatLogs || []).slice(0, 200)) {
      await mariaUpsertChatLog(targetPool, m);
    }
    for (const t of state.scheduledTasks || []) {
      await mariaUpsertTask(targetPool, t);
    }
    for (const a of state.adminAccounts || []) {
      await mariaUpsertAdmin(targetPool, a);
    }
  } catch {
    // non-fatal background replication
  }
}

async function testSingleMySQLNode(nodeConfig) {
  const startTime = Date.now();
  try {
    const pool = await getMariaPoolForNode(nodeConfig, 4000);
    const [rows] = await pool.query('SELECT VERSION() AS version');
    const version = Array.isArray(rows) && rows[0] ? rows[0].version : 'MariaDB / MySQL';
    // Replicate current failover snapshot into this backup node so it is immediately warm & synced
    replicateFullStateToMysqlPool(pool, cloudFailoverState).catch(() => {});
    const state = await readAllFromMariaDB(pool);
    return {
      success: true,
      version,
      latencyMs: Date.now() - startTime,
      counts: state.counts,
      message: `Резервная СУБД ${version} (${nodeConfig.host}:${nodeConfig.port || 3306}/${nodeConfig.database || 'arma_commander'}) успешно подключена и синхронизирована!`,
    };
  } catch (err) {
    return {
      success: false,
      version: '',
      latencyMs: Date.now() - startTime,
      message: `Ошибка подключения к резервной MySQL (${nodeConfig?.host || ''}): ${err.message || 'Недоступен'}`,
    };
  }
}

async function safeAlter(pool, sql) {
  try {
    await pool.query(sql);
  } catch {
    if (/\bIF\s+NOT\s+EXISTS\b/i.test(sql)) {
      try {
        await pool.query(sql.replace(/\bIF\s+NOT\s+EXISTS\s+/gi, ''));
      } catch {
        // Ignore if column or index already exists
      }
    }
  }
}

async function ensureMariaDbSchema(pool) {
  try {
    const [existingTables] = await pool.query(
      `SELECT \`table_name\` AS tname FROM \`information_schema\`.\`tables\` WHERE \`table_schema\` = DATABASE()`
    );
    const tableSet = new Set(
      (existingTables || []).map((r) => String(r.tname || r.TABLE_NAME || '').toLowerCase())
    );
    const requiredCoreTables = [
      'arma_admins',
      'arma_servers',
      'arma_player_dossiers',
      'player_comments',
      'player_bans',
      'game_chat_logs',
      'scheduled_rcon_tasks',
      'arma_server_telemetry',
      'ai_bot_state_store',
    ];
    if (requiredCoreTables.every((t) => tableSet.has(t))) {
      await safeAlter(
        pool,
        `ALTER TABLE \`player_comments\` ADD COLUMN IF NOT EXISTS \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`
      );
      await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`node_id\` VARCHAR(50) NULL DEFAULT NULL`);
      await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`install_path\` VARCHAR(255) NULL DEFAULT NULL`);
      await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`mods_path\` VARCHAR(255) NULL DEFAULT NULL`);
      await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`game_type\` VARCHAR(20) DEFAULT 'arma3'`);
      await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`is_auto_start\` BOOLEAN NOT NULL DEFAULT TRUE`);
      await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`config\` LONGTEXT NULL DEFAULT NULL`);
      await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`order_index\` INT DEFAULT 0`);
      await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`enabled\` TINYINT(1) NOT NULL DEFAULT 1`);
      await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD INDEX \`idx_arma_servers_node_id\` (\`node_id\`)`);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS \`node_settings\` (
          \`node_id\` VARCHAR(50) PRIMARY KEY,
          \`steam_credentials_json\` LONGTEXT NULL DEFAULT NULL,
          \`last_heartbeat\` DATETIME NULL DEFAULT NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `).catch(() => {});
      await pool.query(`
        CREATE TABLE IF NOT EXISTS \`node_tokens\` (
          \`node_id\` VARCHAR(64) PRIMARY KEY,
          \`node_name\` VARCHAR(128) DEFAULT '',
          \`token_hash\` VARCHAR(128) NOT NULL,
          \`created_by\` VARCHAR(128) DEFAULT '',
          \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `).catch(() => {});
      return;
    }
  } catch {
    // Fall through to full schema initialization if information_schema check fails
  }

  // 1. arma_admins
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`arma_admins\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`login\` VARCHAR(64) NOT NULL UNIQUE,
      \`password_hash\` VARCHAR(255) NOT NULL,
      \`nickname\` VARCHAR(128) NOT NULL,
      \`role\` VARCHAR(32) NOT NULL DEFAULT 'admin',
      \`is_active\` TINYINT(1) DEFAULT 1,
      \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
      \`last_login\` DATETIME NULL,
      \`must_change_credentials\` TINYINT(1) DEFAULT 0,
      \`invited_by\` VARCHAR(128) NULL,
      \`trusted_device_id\` VARCHAR(128) NULL,
      \`trusted_hardware_sig\` VARCHAR(128) NULL,
      \`trusted_device_label\` VARCHAR(255) NULL,
      \`trusted_ip\` VARCHAR(64) NULL,
      \`remember_token\` VARCHAR(128) NULL,
      \`last_login_ip\` VARCHAR(64) NULL,
      \`last_login_device\` VARCHAR(255) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` MODIFY COLUMN \`password_hash\` VARCHAR(255) NOT NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`must_change_credentials\` TINYINT(1) DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`invited_by\` VARCHAR(128) NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`trusted_device_id\` VARCHAR(128) NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`trusted_hardware_sig\` VARCHAR(128) NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`trusted_device_label\` VARCHAR(255) NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`trusted_ip\` VARCHAR(64) NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`remember_token\` VARCHAR(128) NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`last_login_ip\` VARCHAR(64) NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`last_login_device\` VARCHAR(255) NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`last_active_at\` DATETIME NULL`);

  // Seed initial master admin ONLY if explicitly configured via env variables (no hardcoded 'admin123' fallback)
  const [adminCountRows] = await pool.query(`SELECT COUNT(*) AS cnt FROM \`arma_admins\``);
  const adminCount = Array.isArray(adminCountRows) && adminCountRows[0] ? Number(adminCountRows[0].cnt) : 0;
  if (adminCount === 0) {
    const seedLogin = String(process.env.ARMA_ADMIN_LOGIN || '').trim();
    const seedPass = String(process.env.ARMA_ADMIN_PASSWORD || '').trim();
    if (seedLogin && seedPass) {
      const seedNick = String(process.env.ARMA_ADMIN_NICKNAME || seedLogin).trim() || seedLogin;
      await pool.execute(
        `INSERT IGNORE INTO \`arma_admins\` (\`id\`, \`login\`, \`password_hash\`, \`nickname\`, \`role\`, \`is_active\`, \`created_at\`, \`must_change_credentials\`)
         VALUES ('admin-master-1', ?, ?, ?, 'master', 1, NOW(), 0)`,
        [seedLogin, hashPasswordScrypt(seedPass), seedNick]
      );
    }
  }

  // 2. arma_servers
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`arma_servers\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`name\` VARCHAR(255) NOT NULL,
      \`ip\` VARCHAR(128) NOT NULL,
      \`port\` INT NOT NULL DEFAULT 2302,
      \`rcon_port\` INT NOT NULL DEFAULT 2306,
      \`rcon_password\` VARCHAR(512) DEFAULT '',
      \`encrypted_credentials\` LONGTEXT NULL,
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
      \`enabled\` TINYINT(1) NOT NULL DEFAULT 1,
      \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX \`idx_arma_servers_node_id\` (\`node_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`rcon_password\` VARCHAR(512) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`encrypted_credentials\` LONGTEXT NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`node_id\` VARCHAR(50) NULL DEFAULT NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`install_path\` VARCHAR(255) NULL DEFAULT NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`mods_path\` VARCHAR(255) NULL DEFAULT NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`game_type\` VARCHAR(20) DEFAULT 'arma3'`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`is_auto_start\` BOOLEAN NOT NULL DEFAULT TRUE`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`config\` LONGTEXT NULL DEFAULT NULL`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD INDEX \`idx_arma_servers_node_id\` (\`node_id\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`server_fps\` INT DEFAULT 50`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`uptime\` VARCHAR(64) DEFAULT '0h 0m'`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`version\` VARCHAR(128) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`is_online\` TINYINT(1) DEFAULT 1`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`query_latency_ms\` INT DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`last_query_time\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`last_map_change\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`order_index\` INT DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_servers\` ADD COLUMN IF NOT EXISTS \`enabled\` TINYINT(1) NOT NULL DEFAULT 1`);

  // 3. arma_player_dossiers
  await pool.query(`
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
      \`servers_played_json\` LONGTEXT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`id\` VARCHAR(64)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`country\` VARCHAR(64) DEFAULT 'RU'`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`total_sessions\` INT DEFAULT 1`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`total_play_minutes\` INT DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`kills\` INT DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`deaths\` INT DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`score\` INT DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`is_online\` TINYINT(1) DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`server_id\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`server_name\` VARCHAR(255) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`side\` VARCHAR(32) DEFAULT 'BLUFOR'`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`ping\` INT DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`slot_id\` INT DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`all_nicknames_json\` LONGTEXT`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`all_ips_json\` LONGTEXT`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`servers_played_json\` LONGTEXT`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`total_bans\` INT DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`ban_count_reset_at\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`ban_history_json\` LONGTEXT`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD COLUMN IF NOT EXISTS \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD UNIQUE INDEX \`idx_unique_player_guid\` (\`player_guid\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_last_seen\` (\`last_seen\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_updated_at\` (\`updated_at\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_online_seen\` (\`is_online\`, \`last_seen\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_last_ip\` (\`last_ip\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_steam_id\` (\`steam_id\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_nickname\` (\`current_nickname\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_server_id\` (\`server_id\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_server_lastseen\` (\`server_id\`, \`last_seen\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_server_online\` (\`server_id\`, \`is_online\`, \`last_seen\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_bans_seen\` (\`total_bans\`, \`last_seen\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_playtime\` (\`total_play_minutes\`, \`last_seen\`)`);
  await safeAlter(pool, `ALTER TABLE \`arma_player_dossiers\` ADD INDEX \`idx_dossier_sessions\` (\`total_sessions\`, \`last_seen\`)`);

  // 4. arma_player_aliases & arma_player_ips (relational history tables)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`arma_player_aliases\` (
      \`id\` INT AUTO_INCREMENT PRIMARY KEY,
      \`player_guid\` VARCHAR(64) NOT NULL,
      \`nickname\` VARCHAR(128) NOT NULL,
      \`last_used\` DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_alias_guid\` (\`player_guid\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`arma_player_ips\` (
      \`id\` INT AUTO_INCREMENT PRIMARY KEY,
      \`player_guid\` VARCHAR(64) NOT NULL,
      \`ip_address\` VARCHAR(64) NOT NULL,
      \`country\` VARCHAR(64) DEFAULT 'RU',
      \`last_used\` DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_ip_guid\` (\`player_guid\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 5. player_comments
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`player_comments\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`player_guid\` VARCHAR(64) NOT NULL,
      \`steam_id\` VARCHAR(64) DEFAULT '',
      \`player_name\` VARCHAR(128) NOT NULL,
      \`comment\` TEXT NOT NULL,
      \`admin_id\` VARCHAR(64) DEFAULT '',
      \`admin_name\` VARCHAR(128) NOT NULL,
      \`admin_email\` VARCHAR(128) DEFAULT '',
      \`category\` VARCHAR(32) DEFAULT 'info',
      \`server_id\` VARCHAR(64) DEFAULT '',
      \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
      \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await safeAlter(pool, `ALTER TABLE \`player_comments\` ADD COLUMN IF NOT EXISTS \`admin_id\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_comments\` ADD COLUMN IF NOT EXISTS \`admin_email\` VARCHAR(128) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_comments\` ADD COLUMN IF NOT EXISTS \`server_id\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_comments\` ADD COLUMN IF NOT EXISTS \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP`);
  await safeAlter(pool, `ALTER TABLE \`player_comments\` ADD INDEX \`idx_comments_guid\` (\`player_guid\`)`);
  await safeAlter(pool, `ALTER TABLE \`player_comments\` ADD INDEX \`idx_comments_created\` (\`created_at\`)`);
  await safeAlter(pool, `ALTER TABLE \`player_comments\` ADD INDEX \`idx_comments_cursor\` (\`created_at\`, \`id\`)`);

  // 6. player_bans
  await pool.query(`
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
      \`admin_id\` VARCHAR(64) DEFAULT '',
      \`banned_by\` VARCHAR(128) NOT NULL,
      \`banned_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
      \`expires_at\` VARCHAR(64) DEFAULT 'PERMANENT',
      \`server_id\` VARCHAR(64) DEFAULT 'all',
      \`active\` TINYINT(1) DEFAULT 1,
      \`unban_type\` VARCHAR(32) DEFAULT '',
      \`unban_reason\` VARCHAR(255) DEFAULT '',
      \`unbanned_by\` VARCHAR(128) DEFAULT '',
      \`unbanned_by_admin_id\` VARCHAR(64) DEFAULT '',
      \`unbanned_at\` VARCHAR(64) DEFAULT ''
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD COLUMN IF NOT EXISTS \`player_guid\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD COLUMN IF NOT EXISTS \`admin_id\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD COLUMN IF NOT EXISTS \`unban_type\` VARCHAR(32) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD COLUMN IF NOT EXISTS \`unban_reason\` VARCHAR(255) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD COLUMN IF NOT EXISTS \`unbanned_by\` VARCHAR(128) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD COLUMN IF NOT EXISTS \`unbanned_by_admin_id\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD COLUMN IF NOT EXISTS \`unbanned_at\` VARCHAR(64) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD INDEX \`idx_bans_target_guid\` (\`target_guid\`)`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD INDEX \`idx_bans_player_guid\` (\`player_guid\`)`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD INDEX \`idx_bans_target_ip\` (\`target_ip\`)`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD INDEX \`idx_bans_active_banned\` (\`active\`, \`banned_at\`)`);
  await safeAlter(pool, `ALTER TABLE \`player_bans\` ADD INDEX \`idx_bans_cursor\` (\`banned_at\`, \`id\`)`);

  // 7. game_chat_logs
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`game_chat_logs\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`server_id\` VARCHAR(64) NOT NULL,
      \`server_name\` VARCHAR(255) DEFAULT '',
      \`channel\` VARCHAR(32) NOT NULL DEFAULT 'global',
      \`sender_name\` VARCHAR(128) NOT NULL,
      \`sender_guid\` VARCHAR(64) NOT NULL,
      \`message\` TEXT NOT NULL,
      \`timestamp_ms\` BIGINT NOT NULL,
      \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await safeAlter(pool, `ALTER TABLE \`game_chat_logs\` ADD COLUMN IF NOT EXISTS \`timestamp_ms\` BIGINT NOT NULL DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`game_chat_logs\` ADD INDEX \`idx_chat_server_ts\` (\`server_id\`, \`timestamp_ms\`)`);
  await safeAlter(pool, `ALTER TABLE \`game_chat_logs\` ADD INDEX \`idx_chat_ts\` (\`timestamp_ms\`)`);
  await safeAlter(pool, `ALTER TABLE \`game_chat_logs\` ADD INDEX \`idx_chat_server_channel_ts\` (\`server_id\`, \`channel\`, \`timestamp_ms\`)`);
  await safeAlter(pool, `ALTER TABLE \`game_chat_logs\` ADD INDEX \`idx_chat_channel_ts\` (\`channel\`, \`timestamp_ms\`)`);
  await safeAlter(pool, `ALTER TABLE \`game_chat_logs\` ADD INDEX \`idx_chat_sender_guid_ts\` (\`sender_guid\`, \`timestamp_ms\`)`);
  await safeAlter(pool, `ALTER TABLE \`game_chat_logs\` ADD INDEX \`idx_chat_sender_name_ts\` (\`sender_name\`(32), \`timestamp_ms\`)`);
  await safeAlter(pool, `ALTER TABLE \`game_chat_logs\` ADD FULLTEXT INDEX \`idx_chat_fulltext\` (\`message\`, \`sender_name\`)`);
  try {
    await pool
      .query(
        `UPDATE \`game_chat_logs\` SET \`timestamp_ms\` = UNIX_TIMESTAMP(\`created_at\`) * 1000 WHERE (\`timestamp_ms\` IS NULL OR \`timestamp_ms\` = 0) AND \`created_at\` IS NOT NULL`
      )
      .catch(async () => {
        const [missingTsRows] = await pool.query(
          `SELECT \`id\`, \`created_at\` FROM \`game_chat_logs\` WHERE (\`timestamp_ms\` IS NULL OR \`timestamp_ms\` = 0) AND \`created_at\` IS NOT NULL LIMIT 5000`
        );
        if (Array.isArray(missingTsRows) && missingTsRows.length > 0) {
          for (const row of missingTsRows) {
            const parsedMs = new Date(fromMariaDateTime(row.created_at)).getTime();
            if (Number.isFinite(parsedMs) && parsedMs > 0) {
              await pool
                .execute(`UPDATE \`game_chat_logs\` SET \`timestamp_ms\` = ? WHERE \`id\` = ?`, [
                  parsedMs,
                  String(row.id),
                ])
                .catch(() => {});
            }
          }
        }
      });
  } catch {}

  // 8. scheduled_rcon_tasks
  await pool.query(`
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
      \`bec_meta_json\` TEXT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await safeAlter(pool, `ALTER TABLE \`scheduled_rcon_tasks\` ADD COLUMN IF NOT EXISTS \`server_name\` VARCHAR(255) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`scheduled_rcon_tasks\` ADD COLUMN IF NOT EXISTS \`created_by\` VARCHAR(128) DEFAULT ''`);
  await safeAlter(pool, `ALTER TABLE \`scheduled_rcon_tasks\` ADD COLUMN IF NOT EXISTS \`bec_meta_json\` TEXT NULL`);

  // 9. arma_server_telemetry (Server Analytics & Online History synchronized across all admins)
  await pool.query(`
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
  `);

  // 10. arma_admins
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`arma_admins\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`login\` VARCHAR(64) NOT NULL UNIQUE,
      \`password_hash\` VARCHAR(255) NOT NULL,
      \`nickname\` VARCHAR(128) NOT NULL,
      \`role\` VARCHAR(32) NOT NULL DEFAULT 'admin',
      \`is_active\` TINYINT(1) DEFAULT 1,
      \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
      \`last_login\` DATETIME NULL,
      \`must_change_credentials\` TINYINT(1) DEFAULT 0,
      \`invited_by\` VARCHAR(128) NULL,
      \`trusted_device_id\` VARCHAR(128) NULL,
      \`trusted_hardware_sig\` VARCHAR(128) NULL,
      \`trusted_device_label\` VARCHAR(128) NULL,
      \`trusted_ip\` VARCHAR(64) NULL,
      \`remember_token\` VARCHAR(255) NULL,
      \`last_login_ip\` VARCHAR(64) NULL,
      \`last_login_device\` VARCHAR(255) NULL,
      \`can_manage_servers\` TINYINT(1) DEFAULT 0,
      \`permissions_json\` LONGTEXT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`can_manage_servers\` TINYINT(1) DEFAULT 0`);
  await safeAlter(pool, `ALTER TABLE \`arma_admins\` ADD COLUMN IF NOT EXISTS \`permissions_json\` LONGTEXT NULL`);

  // 12. arma_backup_databases
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`arma_backup_databases\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`name\` VARCHAR(128) NOT NULL,
      \`host\` VARCHAR(128) NOT NULL,
      \`port\` INT NOT NULL DEFAULT 3306,
      \`user\` VARCHAR(128) NOT NULL DEFAULT '',
      \`encrypted_user\` TEXT NULL,
      \`password\` VARCHAR(255) DEFAULT '',
      \`encrypted_password\` TEXT NULL,
      \`database\` VARCHAR(128) NOT NULL DEFAULT 'arma_commander',
      \`priority\` INT NOT NULL DEFAULT 1,
      \`enabled\` TINYINT(1) DEFAULT 1,
      \`is_online\` TINYINT(1) DEFAULT 0,
      \`latency_ms\` INT DEFAULT 0,
      \`version\` VARCHAR(128) DEFAULT '',
      \`created_by\` VARCHAR(128) DEFAULT '',
      \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 12. Shared JSON state store (tombstones, version announcements, forbidden nicknames, app settings in MariaDB)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`ai_bot_state_store\` (
      \`store_key\` VARCHAR(64) PRIMARY KEY,
      \`payload_json\` LONGTEXT NULL,
      \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 14. system_nodes (P2P Mesh Worker & Relay Nodes Discovery Table)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`system_nodes\` (
      \`id\` VARCHAR(96) PRIMARY KEY,
      \`name\` VARCHAR(128) NOT NULL DEFAULT '',
      \`local_ip\` VARCHAR(64) NOT NULL DEFAULT '127.0.0.1',
      \`external_ip\` VARCHAR(64) DEFAULT '',
      \`port\` INT NOT NULL DEFAULT 19845,
      \`ws_endpoint\` VARCHAR(255) NOT NULL DEFAULT '',
      \`http_endpoint\` VARCHAR(255) NOT NULL DEFAULT '',
      \`role\` VARCHAR(32) NOT NULL DEFAULT 'worker',
      \`status\` VARCHAR(32) NOT NULL DEFAULT 'online',
      \`nat_method\` VARCHAR(32) DEFAULT 'NONE',
      \`upnp_mapped\` TINYINT(1) DEFAULT 0,
      \`latency_ms\` INT DEFAULT 0,
      \`peers_json\` LONGTEXT NULL,
      \`capabilities_json\` LONGTEXT NULL,
      \`last_seen_ms\` BIGINT NOT NULL DEFAULT 0,
      \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX \`idx_system_nodes_seen\` (\`last_seen_ms\`, \`status\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 15. backup_nodes (Failover Server Nodes for Automatic Failover without Command Loss)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`backup_nodes\` (
      \`id\` VARCHAR(96) PRIMARY KEY,
      \`name\` VARCHAR(128) NOT NULL DEFAULT '',
      \`endpoint\` VARCHAR(255) NOT NULL DEFAULT '',
      \`ws_endpoint\` VARCHAR(255) NOT NULL DEFAULT '',
      \`priority\` INT NOT NULL DEFAULT 1,
      \`is_active\` TINYINT(1) DEFAULT 1,
      \`status\` VARCHAR(32) NOT NULL DEFAULT 'standby',
      \`latency_ms\` INT DEFAULT 0,
      \`last_checked_ms\` BIGINT NOT NULL DEFAULT 0,
      \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 16. node_settings (Remote Node Steam Credentials encrypted with AES-256-GCM & Heartbeat)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`node_settings\` (
      \`node_id\` VARCHAR(50) PRIMARY KEY,
      \`steam_credentials_json\` LONGTEXT,
      \`last_heartbeat\` DATETIME
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 17. arma_mods (Workshop Mods & Steam Update Checker State)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`arma_mods\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`name\` VARCHAR(255) NOT NULL,
      \`mod_type\` VARCHAR(20) NOT NULL DEFAULT 'workshop',
      \`workshop_id\` VARCHAR(64) NULL DEFAULT NULL,
      \`last_steam_update\` BIGINT UNSIGNED NOT NULL DEFAULT 0,
      \`is_update_available\` BOOLEAN NOT NULL DEFAULT FALSE,
      \`updated_at\` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX \`idx_arma_mods_workshop\` (\`mod_type\`, \`workshop_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 18. admin_audit_log (Centralized Security & Administration Audit Trail, TTL 180 days)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`admin_audit_log\` (
      \`id\` VARCHAR(64) PRIMARY KEY,
      \`timestamp_ms\` BIGINT NOT NULL,
      \`admin_id\` VARCHAR(64) DEFAULT '',
      \`admin_login\` VARCHAR(64) DEFAULT '',
      \`admin_nickname\` VARCHAR(128) DEFAULT '',
      \`admin_role\` VARCHAR(32) DEFAULT '',
      \`action\` VARCHAR(64) NOT NULL,
      \`target_type\` VARCHAR(64) DEFAULT '',
      \`target_id\` VARCHAR(128) DEFAULT '',
      \`target_label\` VARCHAR(255) DEFAULT '',
      \`details\` TEXT NULL,
      \`ip_address\` VARCHAR(64) DEFAULT '',
      \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_audit_ts\` (\`timestamp_ms\`),
      INDEX \`idx_audit_admin\` (\`admin_id\`, \`timestamp_ms\`),
      INDEX \`idx_audit_action\` (\`action\`, \`timestamp_ms\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await safeAlter(pool, `ALTER TABLE \`admin_audit_log\` ADD INDEX \`idx_audit_cursor\` (\`timestamp_ms\`, \`id\`)`);

  // 19. admin_revoked_sessions (Persistent Session Revocation List surviving server restarts)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`admin_revoked_sessions\` (
      \`token_jti\` VARCHAR(96) PRIMARY KEY,
      \`admin_id\` VARCHAR(64) NOT NULL DEFAULT '',
      \`invalid_before_ms\` BIGINT NOT NULL DEFAULT 0,
      \`expires_at_ms\` BIGINT NOT NULL DEFAULT 0,
      \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_revoked_admin\` (\`admin_id\`),
      INDEX \`idx_revoked_exp\` (\`expires_at_ms\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  await loadPersistedSessionRevocations(pool).catch(() => {});

  // Automatically purge technical BattlEye & Arma Reforger RCON spam from game_chat_logs
  await pool
    .query(
      `DELETE FROM \`game_chat_logs\` WHERE \`message\` LIKE 'RCon admin #% logged in%' OR \`message\` LIKE 'RCon admin #% logged out%' OR \`message\` LIKE '%BE Master%' OR \`message\` LIKE 'Master query timed out%' OR \`message\` LIKE 'unknown command %' OR \`message\` LIKE 'Found % mission(s) matching filter%' OR \`message\` LIKE '{%}Missions/%.conf%'`
    )
    .catch(() => {});
}

// --- Upsert Helpers for MariaDB 13.0.2 ---
async function mariaUpsertBackupDatabase(pool, node) {
  if (!node || !node.id) return;
  const currentBackups = Array.isArray(activeMariaConfig.backupDatabases) ? activeMariaConfig.backupDatabases : [];
  const existing = currentBackups.find((b) => b && String(b.id) === String(node.id)) || null;
  const incomingUser = !isMaskedSecretPlaceholder(node.user)
    ? String(node.user).trim()
    : !isMaskedSecretPlaceholder(node.encryptedUser)
    ? decryptServerSecret(node.encryptedUser)
    : '';
  const incomingPass = !isMaskedSecretPlaceholder(node.password)
    ? String(node.password)
    : !isMaskedSecretPlaceholder(node.encryptedPassword)
    ? decryptServerSecret(node.encryptedPassword)
    : '';
  const realUser =
    incomingUser ||
    (existing && decryptServerSecret(existing.encryptedUser || existing.user || '')) ||
    '';
  const realPass =
    incomingPass !== ''
      ? incomingPass
      : (existing && decryptServerSecret(existing.encryptedPassword || existing.password || '')) || '';
  const encUser = encryptServerSecret(realUser);
  const encPass = encryptServerSecret(realPass);

  await pool.execute(
    `INSERT INTO \`arma_backup_databases\` (\`id\`, \`name\`, \`host\`, \`port\`, \`user\`, \`encrypted_user\`, \`password\`, \`encrypted_password\`, \`database\`, \`priority\`, \`enabled\`, \`is_online\`, \`latency_ms\`, \`created_by\`)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       \`name\` = VALUES(\`name\`),
       \`host\` = VALUES(\`host\`),
       \`port\` = VALUES(\`port\`),
       \`user\` = VALUES(\`user\`),
       \`encrypted_user\` = VALUES(\`encrypted_user\`),
       \`password\` = VALUES(\`password\`),
       \`encrypted_password\` = VALUES(\`encrypted_password\`),
       \`database\` = VALUES(\`database\`),
       \`priority\` = VALUES(\`priority\`),
       \`enabled\` = VALUES(\`enabled\`),
       \`is_online\` = VALUES(\`is_online\`),
       \`latency_ms\` = VALUES(\`latency_ms\`)`,
    [
      String(node.id),
      String(node.name || 'Резервная БД'),
      String(node.host || ''),
      Number(node.port) || 3306,
      realUser,
      encUser,
      realPass,
      encPass,
      String(node.database || 'arma_commander'),
      Number(node.priority) || 1,
      node.enabled !== false ? 1 : 0,
      node.isOnline ? 1 : 0,
      Number(node.latencyMs) || 0,
      String(node.addedBy || 'Master Admin'),
    ]
  );

  const storedRecord = {
    ...(existing || {}),
    ...node,
    user: realUser,
    password: realPass,
    encryptedUser: encUser,
    encryptedPassword: encPass,
  };
  const idx = currentBackups.findIndex((b) => b && String(b.id) === String(node.id));
  if (idx >= 0) {
    currentBackups[idx] = storedRecord;
  } else {
    currentBackups.push(storedRecord);
  }
  activeMariaConfig.backupDatabases = currentBackups;
  cloudFailoverState.backupDatabases = currentBackups;
}

async function mariaUpsertServer(pool, s, options = {}) {
  if (!s || !s.id) return;
  const isExplicit = Boolean(options?.isExplicitAdminSave || s.isExplicitAdminSave || s.allowNew || options?.allowInsert);
  const srvId = String(s.id).trim();
  if (!isExplicit && globalDeletedTombstones.servers.has(srvId)) {
    return;
  }

  // Background RCON polls must ONLY update runtime telemetry on existing rows,
  // never INSERT a deleted server or overwrite custom names/IPs/ports/passwords.
  if (options && options.updateStatusOnly) {
    await pool.execute(
      `UPDATE \`arma_servers\`
       SET \`current_map\` = ?, \`mission\` = ?, \`players_online\` = ?, \`max_players\` = ?,
           \`server_fps\` = ?, \`uptime\` = ?, \`version\` = ?, \`is_online\` = ?,
           \`query_latency_ms\` = ?, \`last_query_time\` = ?, \`last_map_change\` = ?
       WHERE \`id\` = ?`,
      [
        String(s.currentMap || ''),
        String(s.mission || ''),
        Number(s.playersOnline) || 0,
        Number(s.maxPlayers) || 64,
        Number(s.serverFps) || 50,
        String(s.uptime || '0h 0m'),
        String(s.version || ''),
        s.isOnline ? 1 : 0,
        Number(s.queryLatencyMs) || 0,
        String(s.lastQueryTime || new Date().toISOString()),
        String(s.lastMapChange || ''),
        srvId,
      ]
    );
    return;
  }

  const existingCloudSrv = (cloudFailoverState.servers || []).find((x) => x && String(x.id) === srvId) || null;
  const existingVault = serverCredentialsVaultById.get(srvId) || null;
  const mergedNodeConfig =
    s.nodeConfig && typeof s.nodeConfig === 'object'
      ? mergePreservingNodeConfigSecrets(existingCloudSrv?.nodeConfig, s.nodeConfig)
      : existingCloudSrv?.nodeConfig || null;
  const incomingRconPort = Number(s.rconPort || s.rcon_port || 0);
  const incomingRconPass = !isMaskedSecretPlaceholder(s.rconPassword)
    ? String(s.rconPassword)
    : !isMaskedSecretPlaceholder(s.rcon_password)
    ? String(s.rcon_password)
    : '';
  const serverInputForVault = {
    ...s,
    rconPort:
      incomingRconPort > 0
        ? incomingRconPort
        : Number(existingVault?.rconPort || existingCloudSrv?.rconPort || mergedNodeConfig?.rconPort || 0) || 2306,
    rconPassword:
      incomingRconPass ||
      (existingVault && !isMaskedSecretPlaceholder(existingVault.rconPassword) ? existingVault.rconPassword : '') ||
      (existingCloudSrv && !isMaskedSecretPlaceholder(existingCloudSrv.rconPassword) ? existingCloudSrv.rconPassword : '') ||
      (mergedNodeConfig && !isMaskedSecretPlaceholder(mergedNodeConfig.rconPassword) ? mergedNodeConfig.rconPassword : '') ||
      '',
  };
  const vault = registerServerInVault(serverInputForVault);
  let realIp = resolveValidatedServerIpNode(vault && vault.ip, s.ip, s.encryptedIp, existingCloudSrv?.ip);
  const realPort = (vault && vault.port) || Number(s.port) || Number(decryptServerSecret(s.encryptedPort || s.port)) || 2302;
  const realRconPort = (vault && vault.rconPort) || Number(serverInputForVault.rconPort) || 2306;
  const realPass = (vault && vault.rconPassword) || serverInputForVault.rconPassword || '';

  // If this is an explicit admin/node save without a public IP yet, fall back to localhost so node config still persists
  if (!isValidServerEndpointIp(realIp)) {
    if (isExplicit || s.nodeId !== undefined || s.nodeConfig) {
      realIp = '127.0.0.1';
    } else {
      return;
    }
  }

  const encryptedPass = encryptServerSecret(realPass);
  const encryptedCredsJson = JSON.stringify({
    encryptedIp: String(realIp),
    encryptedPort: String(realPort),
    encryptedRconPort: String(realRconPort),
    encryptedRconPassword: encryptedPass,
    algorithm: 'AES-256-ENCv1',
  });

  const orderIdx = typeof s.orderIndex === 'number' ? s.orderIndex : 0;
  const isEnabled = s.enabled === false ? 0 : 1;
  const hasNodeIdProp = s.nodeId !== undefined;
  const hasInstallPathProp = s.installPath !== undefined;
  const hasModsPathProp = s.modsPath !== undefined;
  const nodeIdVal = hasNodeIdProp ? String(s.nodeId || '').trim() : null;
  const installPathVal = hasInstallPathProp ? String(s.installPath || '').trim() : null;
  const modsPathVal = hasModsPathProp ? String(s.modsPath || '').trim() : null;
  const isAutoStartVal =
    typeof s.isAutoStart === 'boolean' ? (s.isAutoStart ? 1 : 0) : null;
  const nodeConfigJson =
    mergedNodeConfig && typeof mergedNodeConfig === 'object'
      ? JSON.stringify(mergedNodeConfig)
      : null;

  const preserveName = Boolean(options && options.preserveExistingName);
  const nameUpdateClause = preserveName
    ? `\`name\` = IF(\`name\` IS NOT NULL AND \`name\` != '', \`name\`, VALUES(\`name\`)),`
    : `\`name\` = VALUES(\`name\`),`;
  await pool.execute(
    `INSERT INTO \`arma_servers\` (
      \`id\`, \`name\`, \`ip\`, \`port\`, \`rcon_port\`, \`rcon_password\`, \`encrypted_credentials\`, \`game_type\`,
      \`current_map\`, \`mission\`, \`players_online\`, \`max_players\`, \`server_fps\`,
      \`uptime\`, \`version\`, \`is_online\`, \`query_latency_ms\`, \`last_query_time\`, \`last_map_change\`,
      \`order_index\`, \`enabled\`, \`node_id\`, \`install_path\`, \`mods_path\`, \`is_auto_start\`, \`config\`
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 1), ?)
    ON DUPLICATE KEY UPDATE
      ${nameUpdateClause}
      \`ip\` = VALUES(\`ip\`),
      \`port\` = VALUES(\`port\`),
      \`rcon_port\` = VALUES(\`rcon_port\`),
      \`rcon_password\` = IF(VALUES(\`rcon_password\`) != '', VALUES(\`rcon_password\`), \`rcon_password\`),
      \`encrypted_credentials\` = VALUES(\`encrypted_credentials\`),
      \`game_type\` = VALUES(\`game_type\`),
      \`current_map\` = VALUES(\`current_map\`),
      \`mission\` = VALUES(\`mission\`),
      \`players_online\` = VALUES(\`players_online\`),
      \`max_players\` = VALUES(\`max_players\`),
      \`server_fps\` = VALUES(\`server_fps\`),
      \`uptime\` = VALUES(\`uptime\`),
      \`version\` = VALUES(\`version\`),
      \`is_online\` = VALUES(\`is_online\`),
      \`query_latency_ms\` = VALUES(\`query_latency_ms\`),
      \`last_query_time\` = VALUES(\`last_query_time\`),
      \`last_map_change\` = VALUES(\`last_map_change\`),
      \`order_index\` = IF(VALUES(\`order_index\`) IS NOT NULL, VALUES(\`order_index\`), \`order_index\`),
      \`enabled\` = VALUES(\`enabled\`),
      \`node_id\` = IF(VALUES(\`node_id\`) IS NOT NULL, NULLIF(VALUES(\`node_id\`), ''), \`node_id\`),
      \`install_path\` = IF(VALUES(\`install_path\`) IS NOT NULL, NULLIF(VALUES(\`install_path\`), ''), \`install_path\`),
      \`mods_path\` = IF(VALUES(\`mods_path\`) IS NOT NULL, NULLIF(VALUES(\`mods_path\`), ''), \`mods_path\`),
      \`is_auto_start\` = IF(? IS NOT NULL, VALUES(\`is_auto_start\`), \`is_auto_start\`),
      \`config\` = IF(VALUES(\`config\`) IS NOT NULL, VALUES(\`config\`), \`config\`)`,
    [
      String(s.id),
      String(s.name || 'Arma Server'),
      String(realIp),
      Number(realPort) || 2302,
      Number(realRconPort) || 2306,
      String(encryptedPass || ''),
      encryptedCredsJson,
      String(s.gameType || 'Arma 3'),
      String(s.currentMap || ''),
      String(s.mission || ''),
      isEnabled ? (Number(s.playersOnline) || 0) : 0,
      Number(s.maxPlayers) || 64,
      Number(s.serverFps) || 50,
      isEnabled ? String(s.uptime || '0h 0m') : 'Выключен',
      String(s.version || ''),
      isEnabled && s.isOnline ? 1 : 0,
      isEnabled ? (Number(s.queryLatencyMs) || 0) : 0,
      String(s.lastQueryTime || new Date().toISOString()),
      String(s.lastMapChange || ''),
      orderIdx,
      isEnabled,
      nodeIdVal,
      installPathVal,
      modsPathVal,
      isAutoStartVal,
      nodeConfigJson,
      isAutoStartVal,
    ]
  );

  // Propagate administrator-assigned server name to scheduled_rcon_tasks, game_chat_logs & arma_player_dossiers
  if (!preserveName && s.name && String(s.name).trim()) {
    const cleanAdminSrvName = String(s.name).trim();
    pool
      .execute(`UPDATE \`scheduled_rcon_tasks\` SET \`server_name\` = ? WHERE \`server_id\` = ?`, [
        cleanAdminSrvName,
        String(s.id),
      ])
      .catch(() => {});
    pool
      .execute(`UPDATE \`game_chat_logs\` SET \`server_name\` = ? WHERE \`server_id\` = ?`, [
        cleanAdminSrvName,
        String(s.id),
      ])
      .catch(() => {});
    pool
      .execute(`UPDATE \`arma_player_dossiers\` SET \`server_name\` = ? WHERE \`server_id\` = ?`, [
        cleanAdminSrvName,
        String(s.id),
      ])
      .catch(() => {});
  }
}

async function mariaUpsertDossier(pool, d) {
  if (!d || !d.playerGuid) return;
  const docId = d.id || `dos-${d.playerGuid.substring(0, 16)}`;
  const nicknamesArr = Array.isArray(d.allNicknames) ? d.allNicknames : [{ name: d.currentNickname, lastUsed: d.lastSeen }];
  const { validList: ipsArr, resolvedLastIp } = sanitizeDossierIpsNode(
    d.allIps,
    d.lastIp,
    d.lastSeen,
    d.country || 'RU'
  );
  d.lastIp = resolvedLastIp;
  const serversPlayedArr = Array.isArray(d.serversPlayed)
    ? d.serversPlayed
    : d.serverId
    ? [{ serverId: d.serverId, serverName: d.serverName || '', lastSeen: d.lastSeen }]
    : [];

  if (d.steamId && d.playerGuid) {
    steamIdCacheByGuid.set(d.playerGuid.toLowerCase(), d.steamId);
  }

  const banHistoryArr = Array.isArray(d.banHistory) ? d.banHistory : [];
  const isDirectOverwrite = Boolean(d.forceDirectOverwrite);

  if (isDirectOverwrite) {
    await pool.execute(
      `INSERT INTO \`arma_player_dossiers\` (
        \`id\`, \`player_guid\`, \`steam_id\`, \`current_nickname\`, \`last_ip\`, \`country\`,
        \`first_seen\`, \`last_seen\`, \`total_sessions\`, \`total_play_minutes\`, \`total_bans\`, \`ban_count_reset_at\`, \`ban_history_json\`,
        \`kills\`, \`deaths\`, \`score\`, \`is_online\`, \`server_id\`, \`server_name\`,
        \`side\`, \`ping\`, \`slot_id\`, \`all_nicknames_json\`, \`all_ips_json\`, \`servers_played_json\`
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        \`id\` = VALUES(\`id\`),
        \`steam_id\` = VALUES(\`steam_id\`),
        \`current_nickname\` = VALUES(\`current_nickname\`),
        \`last_ip\` = VALUES(\`last_ip\`),
        \`country\` = VALUES(\`country\`),
        \`first_seen\` = VALUES(\`first_seen\`),
        \`last_seen\` = VALUES(\`last_seen\`),
        \`total_sessions\` = VALUES(\`total_sessions\`),
        \`total_play_minutes\` = VALUES(\`total_play_minutes\`),
        \`total_bans\` = VALUES(\`total_bans\`),
        \`ban_count_reset_at\` = VALUES(\`ban_count_reset_at\`),
        \`ban_history_json\` = VALUES(\`ban_history_json\`),
        \`kills\` = VALUES(\`kills\`),
        \`deaths\` = VALUES(\`deaths\`),
        \`score\` = VALUES(\`score\`),
        \`is_online\` = VALUES(\`is_online\`),
        \`server_id\` = VALUES(\`server_id\`),
        \`server_name\` = VALUES(\`server_name\`),
        \`side\` = VALUES(\`side\`),
        \`ping\` = VALUES(\`ping\`),
        \`slot_id\` = VALUES(\`slot_id\`),
        \`all_nicknames_json\` = VALUES(\`all_nicknames_json\`),
        \`all_ips_json\` = VALUES(\`all_ips_json\`),
        \`servers_played_json\` = VALUES(\`servers_played_json\`)`,
      [
        String(docId),
        String(d.playerGuid),
        String(d.steamId || ''),
        String(d.currentNickname || 'Unknown'),
        String(d.lastIp || '0.0.0.0'),
        String(d.country || 'RU'),
        toMariaDateTime(d.firstSeen),
        toMariaDateTime(d.lastSeen),
        Number(d.totalSessions) || 1,
        Number(d.totalPlayMinutes) || 0,
        Number(d.totalBans) || 0,
        String(d.banCountResetAt || ''),
        JSON.stringify(banHistoryArr),
        Number(d.kills) || 0,
        Number(d.deaths) || 0,
        Number(d.score) || 0,
        d.isOnlineNow ? 1 : 0,
        String(d.serverId || ''),
        String(d.serverName || ''),
        String(d.side || 'BLUFOR'),
        Number(d.ping) || 0,
        typeof d.slotId === 'number' ? d.slotId : 0,
        JSON.stringify(nicknamesArr),
        JSON.stringify(ipsArr),
        JSON.stringify(serversPlayedArr),
      ]
    );

    // Sync auxiliary tables arma_player_aliases & arma_player_ips when Master Admin directly modifies nicknames or IPs
    try {
      await pool.execute(`DELETE FROM \`arma_player_aliases\` WHERE LOWER(\`player_guid\`) = LOWER(?)`, [String(d.playerGuid)]);
      for (const nItem of nicknamesArr) {
        const nName = typeof nItem === 'string' ? nItem : nItem && nItem.name;
        const nUsed = (typeof nItem === 'object' && nItem && nItem.lastUsed) || d.lastSeen;
        if (nName) {
          await pool
            .execute(
              `INSERT IGNORE INTO \`arma_player_aliases\` (\`player_guid\`, \`nickname\`, \`last_used\`) VALUES (?, ?, ?)`,
              [String(d.playerGuid), String(nName), toMariaDateTime(nUsed)]
            )
            .catch(() => {});
        }
      }
      await pool.execute(`DELETE FROM \`arma_player_ips\` WHERE LOWER(\`player_guid\`) = LOWER(?)`, [String(d.playerGuid)]);
      for (const ipItem of ipsArr) {
        const ipVal = typeof ipItem === 'string' ? ipItem : ipItem && ipItem.ip;
        const ipUsed = (typeof ipItem === 'object' && ipItem && ipItem.lastUsed) || d.lastSeen;
        if (ipVal && ipVal !== '0.0.0.0') {
          await pool
            .execute(
              `INSERT IGNORE INTO \`arma_player_ips\` (\`player_guid\`, \`ip_address\`, \`country\`, \`last_used\`) VALUES (?, ?, ?, ?)`,
              [String(d.playerGuid), String(ipVal), String(d.country || 'RU'), toMariaDateTime(ipUsed)]
            )
            .catch(() => {});
        }
      }
    } catch {}
    return;
  }

  await pool.execute(
    `INSERT INTO \`arma_player_dossiers\` (
      \`id\`, \`player_guid\`, \`steam_id\`, \`current_nickname\`, \`last_ip\`, \`country\`,
      \`first_seen\`, \`last_seen\`, \`total_sessions\`, \`total_play_minutes\`, \`total_bans\`, \`ban_count_reset_at\`, \`ban_history_json\`,
      \`kills\`, \`deaths\`, \`score\`, \`is_online\`, \`server_id\`, \`server_name\`,
      \`side\`, \`ping\`, \`slot_id\`, \`all_nicknames_json\`, \`all_ips_json\`, \`servers_played_json\`
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      \`id\` = VALUES(\`id\`),
      \`steam_id\` = IF(VALUES(\`steam_id\`) != '', VALUES(\`steam_id\`), \`steam_id\`),
      \`current_nickname\` = VALUES(\`current_nickname\`),
      \`last_ip\` = IF(VALUES(\`last_ip\`) != '' AND VALUES(\`last_ip\`) != '0.0.0.0', VALUES(\`last_ip\`), IF(\`last_ip\` LIKE 'ENC%' OR \`last_ip\` LIKE '%:%' OR \`last_ip\` = '', '0.0.0.0', \`last_ip\`)),
      \`country\` = VALUES(\`country\`),
      \`last_seen\` = VALUES(\`last_seen\`),
      \`total_sessions\` = GREATEST(\`total_sessions\`, VALUES(\`total_sessions\`)),
      \`total_play_minutes\` = GREATEST(\`total_play_minutes\`, VALUES(\`total_play_minutes\`)),
      \`total_bans\` = IF(VALUES(\`ban_count_reset_at\`) != '' AND VALUES(\`ban_count_reset_at\`) != COALESCE(\`ban_count_reset_at\`, ''), VALUES(\`total_bans\`), GREATEST(COALESCE(\`total_bans\`, 0), VALUES(\`total_bans\`))),
      \`ban_count_reset_at\` = IF(VALUES(\`ban_count_reset_at\`) != '', VALUES(\`ban_count_reset_at\`), \`ban_count_reset_at\`),
      \`ban_history_json\` = IF(VALUES(\`ban_count_reset_at\`) != '' AND VALUES(\`ban_count_reset_at\`) != COALESCE(\`ban_count_reset_at\`, ''), VALUES(\`ban_history_json\`), IF(VALUES(\`ban_history_json\`) IS NOT NULL AND VALUES(\`ban_history_json\`) != '[]', VALUES(\`ban_history_json\`), \`ban_history_json\`)),
      \`kills\` = VALUES(\`kills\`),
      \`deaths\` = VALUES(\`deaths\`),
      \`score\` = VALUES(\`score\`),
      \`is_online\` = VALUES(\`is_online\`),
      \`server_id\` = VALUES(\`server_id\`),
      \`server_name\` = VALUES(\`server_name\`),
      \`side\` = VALUES(\`side\`),
      \`ping\` = VALUES(\`ping\`),
      \`slot_id\` = VALUES(\`slot_id\`),
      \`all_nicknames_json\` = VALUES(\`all_nicknames_json\`),
      \`all_ips_json\` = VALUES(\`all_ips_json\`),
      \`servers_played_json\` = VALUES(\`servers_played_json\`)`,
    [
      String(docId),
      String(d.playerGuid),
      String(d.steamId || ''),
      String(d.currentNickname || 'Unknown'),
      String(d.lastIp || '0.0.0.0'),
      String(d.country || 'RU'),
      toMariaDateTime(d.firstSeen),
      toMariaDateTime(d.lastSeen),
      Number(d.totalSessions) || 1,
      Number(d.totalPlayMinutes) || 0,
      Number(d.totalBans) || 0,
      String(d.banCountResetAt || ''),
      JSON.stringify(banHistoryArr),
      Number(d.kills) || 0,
      Number(d.deaths) || 0,
      Number(d.score) || 0,
      d.isOnlineNow ? 1 : 0,
      String(d.serverId || ''),
      String(d.serverName || ''),
      String(d.side || 'BLUFOR'),
      Number(d.ping) || 0,
      typeof d.slotId === 'number' ? d.slotId : 0,
      JSON.stringify(nicknamesArr),
      JSON.stringify(ipsArr),
      JSON.stringify(serversPlayedArr),
    ]
  );
}

let serverSyncRevisionSeq = 1;
let cachedSyncSnapshot = null;
const healedDossierServerSyncGuids = new Set();

function bumpServerSyncRevision(_reason = '') {
  serverSyncRevisionSeq += 1;
  cachedSyncSnapshot = null;
}

// In-memory delta cache for readAllFromMariaDB so 150,000+ row databases don't re-read the entire table every 10s
const mariaDossiersDeltaCache = {
  poolRef: null,
  lastFetchWatermarkMs: 0,
  rawRowByGuid: new Map(),
  dirty: true,
};

function invalidateMariaDossiersDeltaCache() {
  mariaDossiersDeltaCache.dirty = true;
  bumpServerSyncRevision('dossiers_dirty');
}

// High-speed chunked multi-row bulk upsert for large MySQL databases (400 rows per SQL statement, 3 parallel workers)
async function mariaBatchUpsertDossiers(pool, dossiers) {
  if (!Array.isArray(dossiers) || dossiers.length === 0) return;
  const valid = dossiers.filter((d) => d && d.playerGuid);
  if (valid.length === 0) return;

  const CHUNK_SIZE = 400;
  const CONCURRENCY = 3;
  const chunks = [];
  for (let offset = 0; offset < valid.length; offset += CHUNK_SIZE) {
    chunks.push(valid.slice(offset, offset + CHUNK_SIZE));
  }

  const executeChunk = async (chunk) => {
    const rowPlaceholders = [];
    const params = [];

    for (const d of chunk) {
      const docId = d.id || `dos-${String(d.playerGuid).substring(0, 16)}`;
      const nicknamesArr = Array.isArray(d.allNicknames)
        ? d.allNicknames.slice(0, 40)
        : [{ name: d.currentNickname, lastUsed: d.lastSeen }];
      const { validList: cleanedBatchIps, resolvedLastIp: cleanedLastIp } = sanitizeDossierIpsNode(
        d.allIps,
        d.lastIp,
        d.lastSeen,
        d.country || 'RU'
      );
      const ipsArr = cleanedBatchIps.slice(0, 40);
      const serversPlayedArr = Array.isArray(d.serversPlayed)
        ? d.serversPlayed.slice(0, 25)
        : d.serverId
        ? [{ serverId: d.serverId, serverName: d.serverName || '', lastSeen: d.lastSeen }]
        : [];
      const banHistoryArr = Array.isArray(d.banHistory) ? d.banHistory.slice(0, 50) : [];

      if (d.steamId && d.playerGuid) {
        steamIdCacheByGuid.set(String(d.playerGuid).toLowerCase(), String(d.steamId));
      }

      rowPlaceholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      params.push(
        String(docId),
        String(d.playerGuid),
        String(d.steamId || ''),
        String(d.currentNickname || 'Unknown').slice(0, 120),
        String(cleanedLastIp || '0.0.0.0').slice(0, 60),
        String(d.country || 'RU').slice(0, 60),
        toMariaDateTime(d.firstSeen),
        toMariaDateTime(d.lastSeen),
        Number(d.totalSessions) || 1,
        Number(d.totalPlayMinutes) || 0,
        Number(d.totalBans) || 0,
        String(d.banCountResetAt || ''),
        JSON.stringify(banHistoryArr),
        Number(d.kills) || 0,
        Number(d.deaths) || 0,
        Number(d.score) || 0,
        d.isOnlineNow ? 1 : 0,
        String(d.serverId || ''),
        String(d.serverName || ''),
        String(d.side || 'BLUFOR'),
        Number(d.ping) || 0,
        typeof d.slotId === 'number' ? d.slotId : 0,
        JSON.stringify(nicknamesArr),
        JSON.stringify(ipsArr),
        JSON.stringify(serversPlayedArr)
      );
    }

    await pool.query(
      `INSERT INTO \`arma_player_dossiers\` (
        \`id\`, \`player_guid\`, \`steam_id\`, \`current_nickname\`, \`last_ip\`, \`country\`,
        \`first_seen\`, \`last_seen\`, \`total_sessions\`, \`total_play_minutes\`, \`total_bans\`, \`ban_count_reset_at\`, \`ban_history_json\`,
        \`kills\`, \`deaths\`, \`score\`, \`is_online\`, \`server_id\`, \`server_name\`,
        \`side\`, \`ping\`, \`slot_id\`, \`all_nicknames_json\`, \`all_ips_json\`, \`servers_played_json\`
      ) VALUES ${rowPlaceholders.join(', ')}
      ON DUPLICATE KEY UPDATE
        \`id\` = VALUES(\`id\`),
        \`steam_id\` = IF(VALUES(\`steam_id\`) != '', VALUES(\`steam_id\`), \`steam_id\`),
        \`current_nickname\` = IF(VALUES(\`current_nickname\`) != '' AND VALUES(\`current_nickname\`) NOT LIKE 'Player_%', VALUES(\`current_nickname\`), \`current_nickname\`),
        \`last_ip\` = IF(VALUES(\`last_ip\`) != '' AND VALUES(\`last_ip\`) != '0.0.0.0', VALUES(\`last_ip\`), \`last_ip\`),
        \`country\` = IF(VALUES(\`country\`) != '' AND VALUES(\`country\`) != 'RU', VALUES(\`country\`), \`country\`),
        \`first_seen\` = LEAST(COALESCE(\`first_seen\`, VALUES(\`first_seen\`)), COALESCE(VALUES(\`first_seen\`), \`first_seen\`)),
        \`last_seen\` = GREATEST(COALESCE(\`last_seen\`, VALUES(\`last_seen\`)), COALESCE(VALUES(\`last_seen\`), \`last_seen\`)),
        \`total_sessions\` = GREATEST(\`total_sessions\`, VALUES(\`total_sessions\`)),
        \`total_play_minutes\` = GREATEST(\`total_play_minutes\`, VALUES(\`total_play_minutes\`)),
        \`total_bans\` = VALUES(\`total_bans\`),
        \`ban_count_reset_at\` = IF(VALUES(\`ban_count_reset_at\`) != '', VALUES(\`ban_count_reset_at\`), \`ban_count_reset_at\`),
        \`ban_history_json\` = VALUES(\`ban_history_json\`),
        \`kills\` = GREATEST(\`kills\`, VALUES(\`kills\`)),
        \`deaths\` = GREATEST(\`deaths\`, VALUES(\`deaths\`)),
        \`score\` = GREATEST(\`score\`, VALUES(\`score\`)),
        \`is_online\` = VALUES(\`is_online\`),
        \`server_id\` = IF(VALUES(\`server_id\`) != '', VALUES(\`server_id\`), \`server_id\`),
        \`server_name\` = IF(VALUES(\`server_name\`) != '', VALUES(\`server_name\`), \`server_name\`),
        \`side\` = VALUES(\`side\`),
        \`ping\` = VALUES(\`ping\`),
        \`slot_id\` = VALUES(\`slot_id\`),
        \`all_nicknames_json\` = VALUES(\`all_nicknames_json\`),
        \`all_ips_json\` = VALUES(\`all_ips_json\`),
        \`servers_played_json\` = VALUES(\`servers_played_json\`)`,
      params
    );
  };

  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    const batch = chunks.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(executeChunk));
  }
  invalidateMariaDossiersDeltaCache();
}

async function mariaBatchUpsertBans(pool, bans) {
  if (!Array.isArray(bans) || bans.length === 0) return;
  const valid = bans.filter((b) => b && b.id);
  const CHUNK_SIZE = 200;
  for (let offset = 0; offset < valid.length; offset += CHUNK_SIZE) {
    const chunk = valid.slice(offset, offset + CHUNK_SIZE);
    const placeholders = [];
    const params = [];
    for (const b of chunk) {
      placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      params.push(
        String(b.id),
        String(b.playerName || 'Unknown'),
        String(b.playerGuid || b.targetGuid || ''),
        String(b.banType || 'guid'),
        String(b.targetGuid || b.playerGuid || ''),
        String(b.targetIp || ''),
        String(b.steamId || ''),
        String(b.reason || 'Нарушение правил'),
        String(b.duration || 'Навсегда'),
        String(b.adminId || ''),
        String(b.bannedBy || 'Admin'),
        toMariaDateTime(b.bannedAt),
        String(b.expiresAt || 'PERMANENT'),
        String(b.serverId || 'all'),
        b.active !== false ? 1 : 0,
        String(b.unbanType || ''),
        String(b.unbanReason || ''),
        String(b.unbannedBy || ''),
        String(b.unbannedByAdminId || ''),
        String(b.unbannedAt || '')
      );
    }
    await pool.execute(
      `INSERT INTO \`player_bans\` (
        \`id\`, \`player_name\`, \`player_guid\`, \`ban_type\`, \`target_guid\`, \`target_ip\`,
        \`steam_id\`, \`reason\`, \`duration\`, \`admin_id\`, \`banned_by\`, \`banned_at\`, \`expires_at\`, \`server_id\`,
        \`active\`, \`unban_type\`, \`unban_reason\`, \`unbanned_by\`, \`unbanned_by_admin_id\`, \`unbanned_at\`
      ) VALUES ${placeholders.join(', ')}
      ON DUPLICATE KEY UPDATE
        \`player_name\` = VALUES(\`player_name\`),
        \`ban_type\` = VALUES(\`ban_type\`),
        \`target_guid\` = VALUES(\`target_guid\`),
        \`target_ip\` = VALUES(\`target_ip\`),
        \`reason\` = VALUES(\`reason\`),
        \`duration\` = VALUES(\`duration\`),
        \`admin_id\` = IF(VALUES(\`admin_id\`) != '', VALUES(\`admin_id\`), \`admin_id\`),
        \`banned_by\` = VALUES(\`banned_by\`),
        \`expires_at\` = VALUES(\`expires_at\`),
        \`active\` = VALUES(\`active\`),
        \`unban_type\` = IF(VALUES(\`unban_type\`) != '', VALUES(\`unban_type\`), \`unban_type\`),
        \`unban_reason\` = IF(VALUES(\`unban_reason\`) != '', VALUES(\`unban_reason\`), \`unban_reason\`),
        \`unbanned_by\` = IF(VALUES(\`unbanned_by\`) != '', VALUES(\`unbanned_by\`), \`unbanned_by\`),
        \`unbanned_by_admin_id\` = IF(VALUES(\`unbanned_by_admin_id\`) != '', VALUES(\`unbanned_by_admin_id\`), \`unbanned_by_admin_id\`),
        \`unbanned_at\` = IF(VALUES(\`unbanned_at\`) != '', VALUES(\`unbanned_at\`), \`unbanned_at\`)`,
      params
    );
  }
}

async function mariaBatchUpsertComments(pool, comments) {
  if (!Array.isArray(comments) || comments.length === 0) return;
  const valid = comments.filter((c) => c && c.id);
  const CHUNK_SIZE = 200;
  for (let offset = 0; offset < valid.length; offset += CHUNK_SIZE) {
    const chunk = valid.slice(offset, offset + CHUNK_SIZE);
    const placeholders = [];
    const params = [];
    for (const c of chunk) {
      placeholders.push('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      params.push(
        String(c.id),
        String(c.playerGuid || ''),
        String(c.steamId || ''),
        String(c.playerName || 'Player'),
        String(c.comment || ''),
        String(c.adminId || ''),
        String(c.adminName || 'Admin'),
        String(c.adminEmail || ''),
        String(c.category || 'info'),
        String(c.serverId || ''),
        toMariaDateTime(c.createdAt)
      );
    }
    await pool.execute(
      `INSERT INTO \`player_comments\` (
        \`id\`, \`player_guid\`, \`steam_id\`, \`player_name\`, \`comment\`,
        \`admin_id\`, \`admin_name\`, \`admin_email\`, \`category\`, \`server_id\`, \`created_at\`
      ) VALUES ${placeholders.join(', ')}
      ON DUPLICATE KEY UPDATE
        \`player_guid\` = IF(VALUES(\`player_guid\`) != '', VALUES(\`player_guid\`), \`player_guid\`),
        \`steam_id\` = IF(VALUES(\`steam_id\`) != '', VALUES(\`steam_id\`), \`steam_id\`),
        \`player_name\` = IF(VALUES(\`player_name\`) != '', VALUES(\`player_name\`), \`player_name\`),
        \`comment\` = VALUES(\`comment\`),
        \`admin_id\` = IF(VALUES(\`admin_id\`) != '', VALUES(\`admin_id\`), \`admin_id\`),
        \`admin_name\` = VALUES(\`admin_name\`),
        \`admin_email\` = IF(VALUES(\`admin_email\`) != '', VALUES(\`admin_email\`), \`admin_email\`),
        \`category\` = VALUES(\`category\`),
        \`server_id\` = IF(VALUES(\`server_id\`) != '', VALUES(\`server_id\`), \`server_id\`)`,
      params
    );
  }
}

async function mariaUpsertBan(pool, b) {
  if (!b || !b.id) return;
  await pool.execute(
    `INSERT INTO \`player_bans\` (
      \`id\`, \`player_name\`, \`player_guid\`, \`ban_type\`, \`target_guid\`, \`target_ip\`,
      \`steam_id\`, \`reason\`, \`duration\`, \`admin_id\`, \`banned_by\`, \`banned_at\`, \`expires_at\`, \`server_id\`,
      \`active\`, \`unban_type\`, \`unban_reason\`, \`unbanned_by\`, \`unbanned_by_admin_id\`, \`unbanned_at\`
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      \`player_name\` = VALUES(\`player_name\`),
      \`ban_type\` = VALUES(\`ban_type\`),
      \`target_guid\` = VALUES(\`target_guid\`),
      \`target_ip\` = VALUES(\`target_ip\`),
      \`reason\` = VALUES(\`reason\`),
      \`duration\` = VALUES(\`duration\`),
      \`admin_id\` = IF(VALUES(\`admin_id\`) != '', VALUES(\`admin_id\`), \`admin_id\`),
      \`banned_by\` = VALUES(\`banned_by\`),
      \`expires_at\` = VALUES(\`expires_at\`),
      \`active\` = VALUES(\`active\`),
      \`unban_type\` = IF(VALUES(\`unban_type\`) != '', VALUES(\`unban_type\`), \`unban_type\`),
      \`unban_reason\` = IF(VALUES(\`unban_reason\`) != '', VALUES(\`unban_reason\`), \`unban_reason\`),
      \`unbanned_by\` = IF(VALUES(\`unbanned_by\`) != '', VALUES(\`unbanned_by\`), \`unbanned_by\`),
      \`unbanned_by_admin_id\` = IF(VALUES(\`unbanned_by_admin_id\`) != '', VALUES(\`unbanned_by_admin_id\`), \`unbanned_by_admin_id\`),
      \`unbanned_at\` = IF(VALUES(\`unbanned_at\`) != '', VALUES(\`unbanned_at\`), \`unbanned_at\`)`,
    [
      String(b.id),
      String(b.playerName || 'Unknown'),
      String(b.playerGuid || b.targetGuid || ''),
      String(b.banType || 'guid'),
      String(b.targetGuid || b.playerGuid || ''),
      String(b.targetIp || ''),
      String(b.steamId || ''),
      String(b.reason || 'Нарушение правил'),
      String(b.duration || 'Навсегда'),
      String(b.adminId || ''),
      String(b.bannedBy || 'Admin'),
      toMariaDateTime(b.bannedAt),
      String(b.expiresAt || 'PERMANENT'),
      String(b.serverId || 'all'),
      b.active !== false ? 1 : 0,
      String(b.unbanType || ''),
      String(b.unbanReason || ''),
      String(b.unbannedBy || ''),
      String(b.unbannedByAdminId || ''),
      String(b.unbannedAt || ''),
    ]
  );
}

async function mariaUpsertComment(pool, c) {
  if (!c || !c.id) return;
  try {
    await pool.execute(
      `INSERT INTO \`player_comments\` (
        \`id\`, \`player_guid\`, \`steam_id\`, \`player_name\`, \`comment\`,
        \`admin_id\`, \`admin_name\`, \`admin_email\`, \`category\`, \`server_id\`, \`created_at\`
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        \`player_guid\` = IF(VALUES(\`player_guid\`) != '', VALUES(\`player_guid\`), \`player_guid\`),
        \`steam_id\` = IF(VALUES(\`steam_id\`) != '', VALUES(\`steam_id\`), \`steam_id\`),
        \`player_name\` = IF(VALUES(\`player_name\`) != '', VALUES(\`player_name\`), \`player_name\`),
        \`comment\` = VALUES(\`comment\`),
        \`admin_id\` = IF(VALUES(\`admin_id\`) != '', VALUES(\`admin_id\`), \`admin_id\`),
        \`admin_name\` = VALUES(\`admin_name\`),
        \`admin_email\` = IF(VALUES(\`admin_email\`) != '', VALUES(\`admin_email\`), \`admin_email\`),
        \`category\` = VALUES(\`category\`),
        \`server_id\` = IF(VALUES(\`server_id\`) != '', VALUES(\`server_id\`), \`server_id\`)`,
      [
        String(c.id),
        String(c.playerGuid || ''),
        String(c.steamId || ''),
        String(c.playerName || 'Player'),
        String(c.comment || ''),
        String(c.adminId || ''),
        String(c.adminName || 'Admin'),
        String(c.adminEmail || ''),
        String(c.category || 'info'),
        String(c.serverId || ''),
        toMariaDateTime(c.createdAt),
      ]
    );
  } catch {
    await pool.execute(
      `INSERT INTO \`player_comments\` (
        \`id\`, \`player_guid\`, \`steam_id\`, \`player_name\`, \`comment\`,
        \`admin_name\`, \`category\`, \`created_at\`
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        \`player_guid\` = IF(VALUES(\`player_guid\`) != '', VALUES(\`player_guid\`), \`player_guid\`),
        \`player_name\` = IF(VALUES(\`player_name\`) != '', VALUES(\`player_name\`), \`player_name\`),
        \`comment\` = VALUES(\`comment\`),
        \`admin_name\` = VALUES(\`admin_name\`),
        \`category\` = VALUES(\`category\`)`,
      [
        String(c.id),
        String(c.playerGuid || ''),
        String(c.steamId || ''),
        String(c.playerName || 'Player'),
        String(c.comment || ''),
        String(c.adminName || 'Admin'),
        String(c.category || 'info'),
        toMariaDateTime(c.createdAt),
      ]
    );
  }
}

// Helper to extract full canonical player nickname from any connect/disconnect system log format
function extractCanonicalPlayerNameFromSystemLog(rawMsg) {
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

// Canonical deduplication key for chat messages, system connect/disconnect logs & automated scheduled messages
// Prevents duplicate records when multiple instances/programs of the admin panel are running simultaneously
function getCanonicalChatDedupInfo(serverId, channel, senderName, message) {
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
      windowMs: 55000, // 55 seconds deduplication window across multiple running admin instances
    };
  }

  // 4. Regular In-Game Chat or Admin Broadcast (8000ms anti-echo window across multi-client PC clock differences)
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

// In-memory lock map for scheduled tasks when MariaDB is offline or in hybrid mode
const claimedTaskExecutionSlots = new Map();

async function mariaUpsertChatLog(pool, m) {
  if (!m || !m.id) return;
  const isAdminChannel = m.channel === 'admin_team' || m.channel === 'admin_dm';
  const isExplicitAdminOrRconMsg =
    isAdminChannel ||
    m.senderGuid === 'rcon-engine' ||
    m.senderGuid === 'admin-console' ||
    m.senderGuid === 'admin-pm';
  if (!isExplicitAdminOrRconMsg && isNoisyRconSystemMessage(m.message)) return;
  const ts = Number(m.timestamp) || Date.now();
  const srvId = String(m.serverId || 'all');
  const chan = String(m.channel || 'global');
  const sender = String(m.senderName || 'Player');
  const msgText = String(m.message || '');

  // Check if another running instance/program already inserted this exact chat or connect/disconnect event within the deduplication window
  try {
    const dedup = getCanonicalChatDedupInfo(srvId, chan, sender, msgText);
    const isSysJoinLeave = dedup.key.startsWith('sys-join|') || dedup.key.startsWith('sys-leave|');
    const oppositeKey = dedup.key.startsWith('sys-join|')
      ? dedup.key.replace(/^sys-join\|/, 'sys-leave|')
      : dedup.key.startsWith('sys-leave|')
      ? dedup.key.replace(/^sys-leave\|/, 'sys-join|')
      : '';

    const [recentRows] = await pool.execute(
      `SELECT \`id\`, \`server_id\`, \`channel\`, \`sender_name\`, \`message\`, \`timestamp_ms\`
       FROM \`game_chat_logs\`
       WHERE \`server_id\` = ? AND ABS(\`timestamp_ms\` - ?) <= ?
       ORDER BY \`timestamp_ms\` DESC
       LIMIT 80`,
      [srvId, ts, dedup.windowMs]
    );
    if (Array.isArray(recentRows) && recentRows.length > 0) {
      if (isSysJoinLeave) {
        // Find the most recent join or leave for this exact player on this server
        for (const r of recentRows) {
          if (String(r.id) === String(m.id)) continue;
          const rowDedup = getCanonicalChatDedupInfo(r.server_id, r.channel, r.sender_name, r.message);
          if (rowDedup.key === dedup.key) {
            // If the new message has a real IP (not 0.0.0.0) while existing had 0.0.0.0, enrich existing row in place
            if (
              String(r.message || '').includes('0.0.0.0') &&
              !msgText.includes('0.0.0.0') &&
              msgText.includes('IP:')
            ) {
              await pool.execute(
                `UPDATE \`game_chat_logs\` SET \`message\` = ?, \`sender_guid\` = ? WHERE \`id\` = ?`,
                [msgText, String(m.senderGuid || 'system'), String(r.id)]
              );
            }
            return; // Duplicate join/leave from another running admin instance — ignore!
          }
          if (oppositeKey && rowDedup.key === oppositeKey && Number(r.timestamp_ms) <= ts) {
            // Player legitimately disconnected/reconnected in between! Allow this new event.
            break;
          }
        }
      } else {
        const alreadyExists = recentRows.some((r) => {
          if (String(r.id) === String(m.id)) return false;
          const rowDedup = getCanonicalChatDedupInfo(r.server_id, r.channel, r.sender_name, r.message);
          return rowDedup.key === dedup.key;
        });
        if (alreadyExists) {
          return; // Duplicate from another running instance — ignore!
        }
      }
    }
  } catch {
    // non-fatal fallback to standard insert
  }

  await pool.execute(
    `INSERT INTO \`game_chat_logs\` (
      \`id\`, \`server_id\`, \`server_name\`, \`channel\`, \`sender_name\`,
      \`sender_guid\`, \`message\`, \`timestamp_ms\`, \`created_at\`
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      \`message\` = VALUES(\`message\`)`,
    [
      String(m.id),
      srvId,
      String(m.serverName || ''),
      chan,
      sender,
      String(m.senderGuid || 'system'),
      msgText,
      ts,
      toMariaDateTime(m.createdAt || ts),
    ]
  );
}

async function mariaUpsertTask(pool, t) {
  if (!t || !t.id) return;
  const becMeta = {
    executionMode: t.executionMode || 'client_leader',
    daysOfWeek: Array.isArray(t.daysOfWeek) ? t.daysOfWeek : undefined,
    delayFromStartMinutes:
      typeof t.delayFromStartMinutes === 'number' && t.delayFromStartMinutes > 0
        ? Number(t.delayFromStartMinutes)
        : undefined,
    maxLoops:
      typeof t.maxLoops === 'number' && t.maxLoops > 0 ? Number(t.maxLoops) : undefined,
    nodeScriptCmd: t.nodeScriptCmd ? String(t.nodeScriptCmd) : undefined,
  };
  const becMetaJson = JSON.stringify(becMeta);

  await pool.execute(
    `INSERT INTO \`scheduled_rcon_tasks\` (
      \`id\`, \`server_id\`, \`server_name\`, \`type\`, \`title\`, \`content\`,
      \`channel\`, \`schedule_mode\`, \`interval_minutes\`, \`exact_time\`,
      \`enabled\`, \`last_executed\`, \`execution_count\`, \`created_by\`, \`bec_meta_json\`
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      \`server_id\` = VALUES(\`server_id\`),
      \`server_name\` = VALUES(\`server_name\`),
      \`type\` = VALUES(\`type\`),
      \`title\` = VALUES(\`title\`),
      \`content\` = VALUES(\`content\`),
      \`channel\` = VALUES(\`channel\`),
      \`schedule_mode\` = VALUES(\`schedule_mode\`),
      \`interval_minutes\` = VALUES(\`interval_minutes\`),
      \`exact_time\` = VALUES(\`exact_time\`),
      \`enabled\` = VALUES(\`enabled\`),
      \`last_executed\` = VALUES(\`last_executed\`),
      \`execution_count\` = VALUES(\`execution_count\`),
      \`bec_meta_json\` = VALUES(\`bec_meta_json\`)`,
    [
      String(t.id),
      String(t.serverId || 'all'),
      String(t.serverName || ''),
      String(t.type || 'message'),
      String(t.title || ''),
      String(t.content || ''),
      String(t.channel || 'global'),
      String(t.mode || 'interval'),
      t.intervalMinutes !== undefined && t.intervalMinutes !== null ? Number(t.intervalMinutes) : null,
      t.exactTime ? String(t.exactTime) : null,
      t.enabled ? 1 : 0,
      t.lastExecuted ? String(t.lastExecuted) : null,
      Number(t.executionCount) || 0,
      String(t.createdBy || 'Admin'),
      becMetaJson,
    ]
  );
}

async function mariaUpsertAdmin(pool, a) {
  if (!a || !a.id) return;
  let oldNickFromDb = String(a.previousNickname || '').trim();
  let oldLoginFromDb = String(a.login || '').trim();
  let existingPasswordHashFromDb = '';
  let existingPermsFromDb = {};
  try {
    const [existingRows] = await pool.execute(
      `SELECT \`nickname\`, \`login\`, \`password_hash\`, \`permissions_json\` FROM \`arma_admins\` WHERE \`id\` = ? LIMIT 1`,
      [String(a.id)]
    );
    if (Array.isArray(existingRows) && existingRows[0]) {
      if (existingRows[0].nickname) oldNickFromDb = String(existingRows[0].nickname).trim();
      if (existingRows[0].login) oldLoginFromDb = String(existingRows[0].login).trim();
      if (existingRows[0].password_hash) existingPasswordHashFromDb = String(existingRows[0].password_hash);
      if (existingRows[0].permissions_json) {
        try {
          existingPermsFromDb = JSON.parse(existingRows[0].permissions_json) || {};
        } catch {
          existingPermsFromDb = {};
        }
      }
    }
  } catch {
    // ignore
  }
  const incomingPassRaw = String(a.passwordHash || a.password || '').trim();
  const safePasswordHashToStore =
    incomingPassRaw && incomingPassRaw !== '••••••••' && incomingPassRaw !== '***'
      ? ensurePasswordHashedScrypt(decryptServerSecret(incomingPassRaw))
      : existingPasswordHashFromDb || '';

  const isMaster = a.role === 'master';
  const resolveBool = (key, defaultVal) => {
    if (isMaster) return true;
    if (a[key] !== undefined) return Boolean(a[key]);
    if (existingPermsFromDb[key] !== undefined) return Boolean(existingPermsFromDb[key]);
    return defaultVal;
  };
  const canManageServers = resolveBool('canManageServers', false);
  const permsObj = {
    ...existingPermsFromDb,
    canManageServers,
    canKickPlayers: resolveBool('canKickPlayers', true),
    canBanPlayers: resolveBool('canBanPlayers', a.role !== 'moderator'),
    canUnbanPlayers: resolveBool('canUnbanPlayers', a.role !== 'moderator'),
    canResetBanCounter: resolveBool('canResetBanCounter', a.role !== 'moderator'),
    canChangeMission: resolveBool('canChangeMission', a.role !== 'moderator'),
    canManageTasks: resolveBool('canManageTasks', a.role !== 'moderator'),
    canSendRconCommands: resolveBool('canSendRconCommands', a.role !== 'moderator'),
    enableAutomatedTasks: resolveBool('enableAutomatedTasks', isMaster || a.role === 'server'),
    canSendDirectMessages: resolveBool('canSendDirectMessages', true),
    canManageNotes: resolveBool('canManageNotes', true),
    canViewChat: resolveBool('canViewChat', true),
    canSendChatMessages: resolveBool('canSendChatMessages', true),
    canExportChatHistory: resolveBool('canExportChatHistory', true),
    canViewStats: resolveBool('canViewStats', true),
    canManageBackups: resolveBool('canManageBackups', false),
    canViewPlayers: resolveBool('canViewPlayers', true),
    canViewDossiers: resolveBool('canViewDossiers', true),
    canViewBans: resolveBool('canViewBans', true),
    canViewNotes: resolveBool('canViewNotes', true),
    canViewSchedule: resolveBool('canViewSchedule', true),
    canQueryServer: resolveBool('canQueryServer', true),
    allowedServerIds: Array.isArray(a.allowedServerIds)
      ? a.allowedServerIds
      : Array.isArray(existingPermsFromDb.allowedServerIds)
      ? existingPermsFromDb.allowedServerIds
      : undefined,
    serverPermissions:
      a.serverPermissions && typeof a.serverPermissions === 'object'
        ? a.serverPermissions
        : existingPermsFromDb.serverPermissions && typeof existingPermsFromDb.serverPermissions === 'object'
        ? existingPermsFromDb.serverPermissions
        : undefined,
    customMainTabOrder: Array.isArray(a.customMainTabOrder)
      ? a.customMainTabOrder
      : Array.isArray(existingPermsFromDb.customMainTabOrder)
      ? existingPermsFromDb.customMainTabOrder
      : undefined,
    customSettingsTabOrder: Array.isArray(a.customSettingsTabOrder)
      ? a.customSettingsTabOrder
      : Array.isArray(existingPermsFromDb.customSettingsTabOrder)
      ? existingPermsFromDb.customSettingsTabOrder
      : undefined,
  };
  const nextNick = String(a.nickname || a.login).trim();
  await pool.execute(
    `INSERT INTO \`arma_admins\` (
      \`id\`, \`login\`, \`password_hash\`, \`nickname\`, \`role\`,
      \`is_active\`, \`can_manage_servers\`, \`permissions_json\`,
      \`created_at\`, \`last_login\`, \`must_change_credentials\`, \`invited_by\`,
      \`trusted_device_id\`, \`trusted_hardware_sig\`, \`trusted_device_label\`,
      \`trusted_ip\`, \`remember_token\`, \`last_login_ip\`, \`last_login_device\`, \`last_active_at\`
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      \`login\` = VALUES(\`login\`),
      \`password_hash\` = VALUES(\`password_hash\`),
      \`nickname\` = VALUES(\`nickname\`),
      \`role\` = VALUES(\`role\`),
      \`is_active\` = VALUES(\`is_active\`),
      \`can_manage_servers\` = VALUES(\`can_manage_servers\`),
      \`permissions_json\` = VALUES(\`permissions_json\`),
      \`last_login\` = VALUES(\`last_login\`),
      \`last_active_at\` = IF(VALUES(\`last_active_at\`) IS NOT NULL, VALUES(\`last_active_at\`), \`last_active_at\`),
      \`must_change_credentials\` = VALUES(\`must_change_credentials\`),
      \`invited_by\` = VALUES(\`invited_by\`),
      \`trusted_device_id\` = VALUES(\`trusted_device_id\`),
      \`trusted_hardware_sig\` = VALUES(\`trusted_hardware_sig\`),
      \`trusted_device_label\` = VALUES(\`trusted_device_label\`),
      \`trusted_ip\` = VALUES(\`trusted_ip\`),
      \`remember_token\` = VALUES(\`remember_token\`),
      \`last_login_ip\` = VALUES(\`last_login_ip\`),
      \`last_login_device\` = VALUES(\`last_login_device\`)`,
    [
      String(a.id),
      String(a.login),
      safePasswordHashToStore,
      nextNick,
      String(a.role || 'admin'),
      a.isActive !== false ? 1 : 0,
      canManageServers ? 1 : 0,
      JSON.stringify(permsObj),
      toMariaDateTime(a.createdAt),
      a.lastLogin ? toMariaDateTime(a.lastLogin) : null,
      a.mustChangeCredentials ? 1 : 0,
      a.invitedBy ? String(a.invitedBy) : null,
      a.trustedDeviceId ? String(a.trustedDeviceId) : null,
      a.trustedHardwareSig ? String(a.trustedHardwareSig) : null,
      a.trustedDeviceLabel ? String(a.trustedDeviceLabel) : null,
      a.trustedIp ? String(a.trustedIp) : null,
      a.rememberToken ? String(a.rememberToken) : null,
      a.lastLoginIp ? String(a.lastLoginIp) : null,
      a.lastLoginDevice ? String(a.lastLoginDevice) : null,
      a.lastActiveAt ? toMariaDateTime(a.lastActiveAt) : null,
    ]
  );

  // Automatically propagate admin nickname (callsign) changes to all authored notes and bans
  if (nextNick) {
    try {
      const prevNickParam = oldNickFromDb || String(a.previousNickname || '').trim() || nextNick;
      const loginParam = String(a.login || oldLoginFromDb || '').trim();
      await pool.execute(
        `UPDATE \`player_comments\`
         SET \`admin_name\` = ?, \`admin_id\` = IF(\`admin_id\` = '' OR \`admin_id\` IS NULL, ?, \`admin_id\`)
         WHERE \`admin_id\` = ?
            OR \`admin_name\` = ?
            OR (? != '' AND \`admin_email\` = ?)`,
        [nextNick, String(a.id), String(a.id), prevNickParam, loginParam, loginParam]
      );
      await pool.execute(
        `UPDATE \`player_bans\`
         SET \`banned_by\` = ?, \`admin_id\` = IF(\`admin_id\` = '' OR \`admin_id\` IS NULL, ?, \`admin_id\`)
         WHERE \`admin_id\` = ?
            OR \`banned_by\` = ?`,
        [nextNick, String(a.id), String(a.id), prevNickParam]
      );
      await pool.execute(
        `UPDATE \`player_bans\`
         SET \`unbanned_by\` = ?,
             \`unbanned_by_admin_id\` = IF(\`unbanned_by_admin_id\` = '' OR \`unbanned_by_admin_id\` IS NULL, ?, \`unbanned_by_admin_id\`),
             \`unban_reason\` = ?
         WHERE \`unbanned_by_admin_id\` = ?
            OR (\`unbanned_by\` != '' AND \`unbanned_by\` = ?)`,
        [nextNick, String(a.id), `Снят администратором (${nextNick})`, String(a.id), prevNickParam]
      );
    } catch {
      // non-fatal
    }
  }
}

async function mariaUpsertTelemetry(pool, pt) {
  if (!pt || !pt.serverId) return;
  const ts = Number(pt.timestamp) || Date.now();
  const id = pt.id || `tel-${pt.serverId}-${Math.floor(ts / 60000)}`;
  await pool.execute(
    `INSERT INTO \`arma_server_telemetry\` (
      \`id\`, \`server_id\`, \`timestamp_ms\`, \`players_online\`, \`max_players\`,
      \`server_fps\`, \`latency_ms\`, \`is_online\`, \`current_map\`, \`created_at\`
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON DUPLICATE KEY UPDATE
      \`players_online\` = GREATEST(\`players_online\`, VALUES(\`players_online\`)),
      \`max_players\` = VALUES(\`max_players\`),
      \`server_fps\` = VALUES(\`server_fps\`),
      \`latency_ms\` = VALUES(\`latency_ms\`),
      \`is_online\` = VALUES(\`is_online\`),
      \`current_map\` = VALUES(\`current_map\`)`,
    [
      String(id),
      String(pt.serverId),
      ts,
      Number(pt.playersOnline) || 0,
      Number(pt.maxPlayers) || 64,
      Number(pt.serverFps) || 50,
      Number(pt.latencyMs) || 0,
      pt.isOnline !== false ? 1 : 0,
      String(pt.currentMap || ''),
      toMariaDateTime(ts),
    ]
  );
}

const mariaHeavyQueryCache = {
  playerIpRows: [],
  playerIpFetchedAt: 0,
  telemetryRows: [],
  telemetryFetchedAt: 0,
  dossierCount: 0,
  banCount: 0,
  commentCount: 0,
  chatCount: 0,
  chatServerCountRows: [],
  countsFetchedAt: 0,
  lastGoodCommentRows: [],
  lastGoodBanRows: [],
};

function matchConfiguredServerForList(serversList, spId, spNameRaw) {
  const servers = Array.isArray(serversList) ? serversList : [];
  const cleanId = String(spId || '').trim();
  const cleanName = String(spNameRaw || '').trim();
  const lowerName = cleanName.toLowerCase();
  if (!cleanId && !cleanName) return null;

  for (const s of servers) {
    if (!s) continue;
    if (cleanId && String(s.id || '').trim() === cleanId) return s;
    if (lowerName && String(s.name || '').trim().toLowerCase() === lowerName) return s;
    if (cleanName && s.ip && s.port && `${s.ip}:${s.port}` === cleanName) return s;
    if (cleanName && s.ip && s.rconPort && `${s.ip}:${s.rconPort}` === cleanName) return s;
  }

  if (cleanName && servers.length > 0) {
    if (lowerName.includes('test')) {
      const testSrv = servers.find((s) => String(s?.name || '').toLowerCase().includes('test'));
      if (testSrv) return testSrv;
    }
    if (lowerName.includes('reforger')) {
      const refSrv = servers.find(
        (s) => String(s?.name || '').toLowerCase().includes('reforger') || s?.gameType === 'Arma Reforger'
      );
      if (refSrv) return refSrv;
    }
    if (lowerName.includes('lite')) {
      const liteSrv = servers.find((s) => String(s?.name || '').toLowerCase().includes('lite'));
      if (liteSrv) return liteSrv;
    }
    if (lowerName.includes('backup')) {
      const bkpSrv = servers.find((s) => String(s?.name || '').toLowerCase().includes('backup'));
      if (bkpSrv) return bkpSrv;
    }
    if (lowerName.includes('cup') || lowerName.includes('rhs')) {
      const cupSrv = servers.find(
        (s) => String(s?.name || '').toLowerCase().includes('cup') || String(s?.name || '').toLowerCase().includes('rhs')
      );
      if (cupSrv) return cupSrv;
    }
    if (lowerName.includes('arma 2') || lowerName.includes('arma2')) {
      const a2Srv = servers.find(
        (s) => String(s?.name || '').toLowerCase().includes('arma 2') || s?.gameType === 'Arma 2'
      );
      if (a2Srv) return a2Srv;
    }
    if (lowerName.includes('arma 3') || lowerName.includes('arma3')) {
      const a3Srv = servers.find(
        (s) => String(s?.name || '').toLowerCase().includes('arma 3') || s?.gameType === 'Arma 3'
      );
      if (a3Srv) return a3Srv;
    }
  }
  return servers.length === 1 ? servers[0] : null;
}

async function readAllFromMariaDB(pool) {
  const canUseDeltaDossiers =
    !mariaDossiersDeltaCache.dirty &&
    mariaDossiersDeltaCache.poolRef === pool &&
    mariaDossiersDeltaCache.rawRowByGuid.size > 0 &&
    mariaDossiersDeltaCache.lastFetchWatermarkMs > 0;

  const deltaSinceDateStr = canUseDeltaDossiers
    ? toMariaDateTime(new Date(mariaDossiersDeltaCache.lastFetchWatermarkMs - 30000).toISOString())
    : '';

  const queryStartTimeMs = Date.now();
  const needPlayerIps =
    !canUseDeltaDossiers ||
    mariaHeavyQueryCache.playerIpRows.length === 0 ||
    queryStartTimeMs - mariaHeavyQueryCache.playerIpFetchedAt > 120000;
  const needTelemetry =
    mariaHeavyQueryCache.telemetryRows.length === 0 ||
    queryStartTimeMs - mariaHeavyQueryCache.telemetryFetchedAt > 45000;
  const needCounts =
    !canUseDeltaDossiers ||
    mariaHeavyQueryCache.dossierCount === 0 ||
    queryStartTimeMs - mariaHeavyQueryCache.countsFetchedAt > 30000;

  const [
    [serverRows],
    [fetchedDossierRows],
    [banRows],
    [commentRows],
    [gameChatRows],
    [adminChatRows],
    [taskRows],
    [adminRows],
    [telemetryRows],
    [dossierCountRows],
    [banCountRows],
    [commentCountRows],
    [chatCountRows],
    [chatServerCountRows],
    [aiStateRows],
    [playerIpRows],
  ] = await Promise.all([
    pool
      .query(`SELECT * FROM \`arma_servers\` ORDER BY \`order_index\` ASC, \`name\` ASC, \`id\` ASC`)
      .catch(() => pool.query(`SELECT * FROM \`arma_servers\` ORDER BY \`name\` ASC, \`id\` ASC`))
      .catch(() => [[]]),
    canUseDeltaDossiers
      ? pool
          .query(
            `SELECT * FROM \`arma_player_dossiers\` WHERE \`updated_at\` >= ? OR \`is_online\` = 1 ORDER BY \`is_online\` DESC, \`last_seen\` DESC LIMIT 1500`,
            [deltaSinceDateStr]
          )
          .catch(() =>
            pool.query(`SELECT * FROM \`arma_player_dossiers\` ORDER BY \`is_online\` DESC, \`last_seen\` DESC LIMIT 1500`)
          )
          .catch(() => [[]])
      : pool
          .query(`SELECT * FROM \`arma_player_dossiers\` ORDER BY \`is_online\` DESC, \`last_seen\` DESC LIMIT 1500`)
          .catch(() => [[]]),
    pool
      .query(`SELECT * FROM \`player_bans\` ORDER BY \`banned_at\` DESC LIMIT 10000`)
      .then(([rows]) => {
        if (Array.isArray(rows) && rows.length > 0) mariaHeavyQueryCache.lastGoodBanRows = rows;
        return [rows];
      })
      .catch(() => [mariaHeavyQueryCache.lastGoodBanRows]),
    pool
      .query(`SELECT * FROM \`player_comments\` ORDER BY \`created_at\` DESC LIMIT 2000`)
      .then(([rows]) => {
        if (Array.isArray(rows) && rows.length > 0) mariaHeavyQueryCache.lastGoodCommentRows = rows;
        return [rows];
      })
      .catch(() => [mariaHeavyQueryCache.lastGoodCommentRows]),
    pool
      .query(
        `SELECT * FROM \`game_chat_logs\` WHERE \`channel\` NOT IN ('admin_team', 'admin_dm') ORDER BY \`timestamp_ms\` DESC LIMIT 100`
      )
      .catch(() => [[]]),
    pool
      .query(
        `SELECT * FROM \`game_chat_logs\` WHERE \`channel\` IN ('admin_team', 'admin_dm') ORDER BY \`timestamp_ms\` DESC LIMIT 100`
      )
      .catch(() => [[]]),
    pool.query(`SELECT * FROM \`scheduled_rcon_tasks\``).catch(() => [[]]),
    pool.query(`SELECT * FROM \`arma_admins\``).catch(() => [[]]),
    needTelemetry
      ? pool.query(`SELECT * FROM \`arma_server_telemetry\` ORDER BY \`timestamp_ms\` DESC LIMIT 400`).catch(() => [[]])
      : Promise.resolve([mariaHeavyQueryCache.telemetryRows]),
    needCounts
      ? pool.query(`SELECT COUNT(*) AS cnt FROM \`arma_player_dossiers\``).catch(() => [[{ cnt: mariaHeavyQueryCache.dossierCount }]])
      : Promise.resolve([[{ cnt: mariaHeavyQueryCache.dossierCount }]]),
    needCounts
      ? pool.query(`SELECT COUNT(*) AS cnt FROM \`player_bans\``).catch(() => [[{ cnt: mariaHeavyQueryCache.banCount }]])
      : Promise.resolve([[{ cnt: mariaHeavyQueryCache.banCount }]]),
    needCounts
      ? pool.query(`SELECT COUNT(*) AS cnt FROM \`player_comments\``).catch(() => [[{ cnt: mariaHeavyQueryCache.commentCount }]])
      : Promise.resolve([[{ cnt: mariaHeavyQueryCache.commentCount }]]),
    needCounts
      ? pool
          .query(`SELECT COUNT(*) AS cnt FROM \`game_chat_logs\` WHERE \`channel\` NOT IN ('admin_team', 'admin_dm')`)
          .catch(() => [[{ cnt: mariaHeavyQueryCache.chatCount }]])
      : Promise.resolve([[{ cnt: mariaHeavyQueryCache.chatCount }]]),
    needCounts
      ? pool
          .query(
            `SELECT \`server_id\`, \`server_name\`, COUNT(*) AS cnt FROM \`game_chat_logs\` WHERE \`channel\` NOT IN ('admin_team', 'admin_dm') GROUP BY \`server_id\`, \`server_name\``
          )
          .catch(() => [mariaHeavyQueryCache.chatServerCountRows])
      : Promise.resolve([mariaHeavyQueryCache.chatServerCountRows]),
    pool.query(`SELECT * FROM \`ai_bot_state_store\``).catch(() => [[]]),
    needPlayerIps
      ? pool.query(`SELECT \`player_guid\`, \`ip_address\`, \`country\`, \`last_used\` FROM \`arma_player_ips\` ORDER BY \`last_used\` DESC LIMIT 4000`).catch(() => [[]])
      : Promise.resolve([mariaHeavyQueryCache.playerIpRows]),
  ]);

  if (needTelemetry && Array.isArray(telemetryRows)) {
    mariaHeavyQueryCache.telemetryRows = telemetryRows;
    mariaHeavyQueryCache.telemetryFetchedAt = queryStartTimeMs;
  }
  if (needPlayerIps && Array.isArray(playerIpRows) && playerIpRows.length > 0) {
    mariaHeavyQueryCache.playerIpRows = playerIpRows;
    mariaHeavyQueryCache.playerIpFetchedAt = queryStartTimeMs;
  }
  if (needCounts) {
    if (Array.isArray(dossierCountRows) && dossierCountRows[0]?.cnt !== undefined) {
      mariaHeavyQueryCache.dossierCount = Number(dossierCountRows[0].cnt) || 0;
    }
    if (Array.isArray(banCountRows) && banCountRows[0]?.cnt !== undefined) {
      mariaHeavyQueryCache.banCount = Number(banCountRows[0].cnt) || 0;
    }
    if (Array.isArray(commentCountRows) && commentCountRows[0]?.cnt !== undefined) {
      mariaHeavyQueryCache.commentCount = Number(commentCountRows[0].cnt) || 0;
    }
    if (Array.isArray(chatCountRows) && chatCountRows[0]?.cnt !== undefined) {
      mariaHeavyQueryCache.chatCount = Number(chatCountRows[0].cnt) || 0;
    }
    if (Array.isArray(chatServerCountRows)) {
      mariaHeavyQueryCache.chatServerCountRows = chatServerCountRows;
    }
    mariaHeavyQueryCache.countsFetchedAt = queryStartTimeMs;
  }

  if (!canUseDeltaDossiers) {
    mariaDossiersDeltaCache.poolRef = pool;
    mariaDossiersDeltaCache.rawRowByGuid.clear();
    for (const r of fetchedDossierRows || []) {
      if (r && r.player_guid) {
        mariaDossiersDeltaCache.rawRowByGuid.set(String(r.player_guid), r);
      }
    }
    mariaDossiersDeltaCache.lastFetchWatermarkMs = queryStartTimeMs;
    mariaDossiersDeltaCache.dirty = false;
  } else {
    // Clear previous is_online flags before applying fresh delta/online rows
    for (const cachedRow of mariaDossiersDeltaCache.rawRowByGuid.values()) {
      if (cachedRow && cachedRow.is_online) {
        cachedRow.is_online = 0;
      }
    }
    for (const r of fetchedDossierRows || []) {
      if (r && r.player_guid) {
        mariaDossiersDeltaCache.rawRowByGuid.set(String(r.player_guid), r);
      }
    }
    // Keep in-memory delta cache bounded to 3,000 active rows (searchDossiersSql queries full SQL directly)
    if (mariaDossiersDeltaCache.rawRowByGuid.size > 3000) {
      const entries = Array.from(mariaDossiersDeltaCache.rawRowByGuid.entries()).slice(-2500);
      mariaDossiersDeltaCache.rawRowByGuid = new Map(entries);
    }
    mariaDossiersDeltaCache.lastFetchWatermarkMs = queryStartTimeMs;
  }

  const dossierRows = Array.from(mariaDossiersDeltaCache.rawRowByGuid.values());

  if (Array.isArray(aiStateRows)) {
    for (const row of aiStateRows) {
      if (row && row.store_key === 'deleted_entities_tombstones' && row.payload_json) {
        try {
          hydrateDeletedTombstones(JSON.parse(row.payload_json));
        } catch {}
      }
    }
  }

  const aliasesByGuid = {};
  const ipsByGuid = {};
  const seenServerIds = new Set();
  // Collect known valid IPs across server rows so if a row's IP was corrupted in DB (e.g. "9QG/I:..."), we can auto-heal it
  let fallbackHostIpFromSiblings = '';
  const validIpByNodeId = new Map();
  for (const r of (serverRows || [])) {
    if (!r) continue;
    let ec = {};
    if (r.encrypted_credentials) {
      try {
        ec = JSON.parse(r.encrypted_credentials) || {};
      } catch {}
    }
    const candIp = resolveValidatedServerIpNode(r.ip, ec.encryptedIp, ec.ip);
    if (candIp) {
      if (!fallbackHostIpFromSiblings) fallbackHostIpFromSiblings = candIp;
      if (r.node_id) validIpByNodeId.set(String(r.node_id), candIp);
    }
  }
  if (!fallbackHostIpFromSiblings && activeMariaConfig?.host && isValidServerEndpointIp(activeMariaConfig.host)) {
    const dbHost = String(activeMariaConfig.host).trim();
    if (dbHost !== '127.0.0.1' && dbHost !== 'localhost') {
      fallbackHostIpFromSiblings = dbHost;
    }
  }

  const servers = [];
  for (const r of (serverRows || [])) {
    if (!r || !r.id || seenServerIds.has(r.id)) continue;
    if (globalDeletedTombstones.servers.has(String(r.id))) {
      pool.execute(`DELETE FROM \`arma_servers\` WHERE \`id\` = ?`, [String(r.id)]).catch(() => {});
      continue;
    }
    seenServerIds.add(r.id);

    let encCreds = {};
    if (r.encrypted_credentials) {
      try {
        encCreds = JSON.parse(r.encrypted_credentials) || {};
      } catch {
        encCreds = {};
      }
    }
    const vaultExisting = serverCredentialsVaultById.get(String(r.id));
    let cleanSrvIp = resolveValidatedServerIpNode(
      r.ip,
      encCreds.encryptedIp,
      encCreds.ip,
      vaultExisting && vaultExisting.ip,
      r.node_id ? validIpByNodeId.get(String(r.node_id)) : '',
      fallbackHostIpFromSiblings
    );

    let cleanSrvPort = Number(r.port);
    if (!cleanSrvPort || cleanSrvPort <= 0 || !Number.isFinite(cleanSrvPort)) {
      cleanSrvPort = Number(decryptServerSecret(String(r.port || encCreds.encryptedPort || ''))) || 2302;
    }

    let cleanSrvRconPort = Number(r.rcon_port);
    if (!cleanSrvRconPort || cleanSrvRconPort <= 0 || !Number.isFinite(cleanSrvRconPort)) {
      cleanSrvRconPort = Number(decryptServerSecret(String(r.rcon_port || encCreds.encryptedRconPort || ''))) || 2306;
    }

    let cleanSrvPass = decryptServerSecret(encCreds.encryptedRconPassword || '');
    if (isMaskedOrEncryptedValue(cleanSrvPass) || !isCleanPrintableSecret(cleanSrvPass)) {
      cleanSrvPass = decryptServerSecret(r.rcon_password || '');
    }

    const encIp = cleanSrvIp;
    const encPort = String(cleanSrvPort);
    const encRconPort = String(cleanSrvRconPort);
    const encPass = encryptServerSecret(cleanSrvPass);

    // If database row had encrypted or corrupted IP in ip or encrypted_credentials, heal it to plain IP while keeping password encrypted
    if (
      cleanSrvIp &&
      isValidServerEndpointIp(cleanSrvIp) &&
      (r.ip !== cleanSrvIp || encCreds.encryptedIp !== cleanSrvIp)
    ) {
      const healedCredsJson = JSON.stringify({
        encryptedIp: cleanSrvIp,
        encryptedPort: String(cleanSrvPort),
        encryptedRconPort: String(cleanSrvRconPort),
        encryptedRconPassword: encPass,
        algorithm: 'AES-256-ENCv1',
      });
      pool
        .execute(
          `UPDATE \`arma_servers\` SET \`ip\` = ?, \`port\` = ?, \`rcon_port\` = ?, \`rcon_password\` = ?, \`encrypted_credentials\` = ? WHERE \`id\` = ?`,
          [cleanSrvIp, cleanSrvPort, cleanSrvRconPort, encPass, healedCredsJson, r.id]
        )
        .catch(() => {});
    }

    registerServerInVault({
      id: r.id,
      ip: cleanSrvIp,
      port: cleanSrvPort,
      rconPort: cleanSrvRconPort,
      rconPassword: cleanSrvPass,
    });

    const srvGameType = r.game_type || 'Arma 3';
    const isSrvReforger =
      String(srvGameType).toLowerCase().includes('reforger') ||
      String(r.name || '').toLowerCase().includes('reforger') ||
      cleanSrvPort === 2001;
    let cleanCurrentMap = String(r.current_map || '').trim();
    let cleanMission = String(r.mission || '').trim();

    // Heal cross-server map leakage if a non-Reforger server got a Reforger map/config stored
    if (
      !isSrvReforger &&
      (/everon/i.test(cleanCurrentMap) ||
        /arland/i.test(cleanCurrentMap) ||
        /\.conf$/i.test(cleanCurrentMap))
    ) {
      cleanCurrentMap = String(srvGameType).toLowerCase().includes('arma 2') ? 'Chernarus' : 'Altis';
      if (/\.conf$/i.test(cleanMission)) {
        cleanMission = '';
      }
      pool
        .execute(
          `UPDATE \`arma_servers\` SET \`current_map\` = ?, \`mission\` = ? WHERE \`id\` = ?`,
          [cleanCurrentMap, cleanMission, r.id]
        )
        .catch(() => {});
    }

    const isSrvEnabled = r.enabled === undefined || r.enabled === null ? true : Boolean(r.enabled);
    const isSrvOnline = isSrvEnabled ? Boolean(r.is_online) : false;
    const srvStatus = !isSrvEnabled ? 'disabled' : isSrvOnline ? 'online' : 'offline';

    servers.push({
      id: r.id,
      name: r.name,
      ip: cleanSrvIp,
      port: cleanSrvPort,
      rconPort: cleanSrvRconPort,
      rconPassword: encPass,
      encryptedIp: cleanSrvIp,
      encryptedPort: String(cleanSrvPort),
      encryptedRconPort: String(cleanSrvRconPort),
      encryptedRconPassword: encPass,
      gameType: srvGameType,
      currentMap: cleanCurrentMap,
      mission: cleanMission,
      playersOnline: isSrvEnabled ? (Number(r.players_online) || 0) : 0,
      maxPlayers: Number(r.max_players) || 64,
      serverFps: Number(r.server_fps) || 50,
      uptime: isSrvEnabled ? (r.uptime || '0h 0m') : 'Выключен',
      version: r.version || 'BattlEye RCON',
      battlEye: true,
      enabled: isSrvEnabled,
      isOnline: isSrvOnline,
      status: srvStatus,
      queryLatencyMs: isSrvEnabled ? (Number(r.query_latency_ms) || 0) : 0,
      lastQueryTime: r.last_query_time || fromMariaDateTime(r.updated_at),
      lastMapChange: r.last_map_change || '',
      orderIndex: typeof r.order_index === 'number' ? r.order_index : 0,
      nodeId: r.node_id ? String(r.node_id) : undefined,
      installPath: r.install_path ? String(r.install_path) : undefined,
      modsPath: r.mods_path ? String(r.mods_path) : undefined,
      isAutoStart:
        r.is_auto_start === undefined || r.is_auto_start === null
          ? true
          : Boolean(r.is_auto_start),
      nodeConfig: (() => {
        if (!r.config) return undefined;
        try {
          return typeof r.config === 'string' ? JSON.parse(r.config) : r.config;
        } catch {
          return undefined;
        }
      })(),
    });
  }

  const serverOwnIpsSet = new Set();
  const dbHostIp = unwrapAndCleanIpv4Node(activeMariaConfig?.host || '');
  if (dbHostIp && dbHostIp !== '0.0.0.0' && dbHostIp !== '127.0.0.1') serverOwnIpsSet.add(dbHostIp);
  for (const s of servers) {
    const sIp = unwrapAndCleanIpv4Node(s.ip || s.encryptedIp || '');
    if (sIp && sIp !== '0.0.0.0') serverOwnIpsSet.add(sIp);
  }

  let hasServerIpInPlayerIpsTable = false;
  for (const ipRow of (playerIpRows || [])) {
    if (!ipRow || !ipRow.player_guid) continue;
    const gKey = String(ipRow.player_guid).trim();
    const cleanRelIp = unwrapAndCleanIpv4Node(ipRow.ip_address);
    if (serverOwnIpsSet.has(cleanRelIp)) {
      hasServerIpInPlayerIpsTable = true;
      continue;
    }
    if (!isValidPlayerIpv4Node(cleanRelIp)) continue;
    if (!ipsByGuid[gKey]) ipsByGuid[gKey] = [];
    ipsByGuid[gKey].push({
      ip: cleanRelIp,
      lastUsed: fromMariaDateTime(ipRow.last_used),
      country: detectCountryHeuristicNode(cleanRelIp),
    });
  }

  if (hasServerIpInPlayerIpsTable && serverOwnIpsSet.size > 0) {
    const ownIpArr = Array.from(serverOwnIpsSet);
    const placeholders = ownIpArr.map(() => '?').join(', ');
    pool
      .execute(`DELETE FROM \`arma_player_ips\` WHERE \`ip_address\` IN (${placeholders})`, ownIpArr)
      .catch(() => {});
  }

  const adminNickById = new Map();
  const adminNickByLogin = new Map();
  const adminIpByNickOrGuid = new Map();
  for (const ar of (adminRows || [])) {
    if (!ar) continue;
    const arRole = String(ar.role || '').toLowerCase();
    const arNick = decryptServerSecret(ar.nickname || '');
    const arLogin = decryptServerSecret(ar.login || '');
    const arGuid = decryptServerSecret(ar.player_guid || '');
    const arLastIp = unwrapAndCleanIpv4Node(ar.last_login_ip || '');
    const arTrustedIp = unwrapAndCleanIpv4Node(ar.trusted_ip || '');
    const bestAdminIp =
      arRole === 'server'
        ? ''
        : isValidPlayerIpv4Node(arLastIp) && !serverOwnIpsSet.has(arLastIp)
        ? arLastIp
        : isValidPlayerIpv4Node(arTrustedIp) && !serverOwnIpsSet.has(arTrustedIp)
        ? arTrustedIp
        : '';
    if (ar.id && arNick) {
      adminNickById.set(String(ar.id), String(arNick));
    }
    if (arLogin && arNick) {
      adminNickByLogin.set(String(arLogin).toLowerCase(), String(arNick));
    }
    if (bestAdminIp && arRole !== 'server') {
      if (arGuid) adminIpByNickOrGuid.set(arGuid.toLowerCase(), bestAdminIp);
      if (arNick) adminIpByNickOrGuid.set(arNick.toLowerCase(), bestAdminIp);
      if (arLogin) adminIpByNickOrGuid.set(arLogin.toLowerCase(), bestAdminIp);
    }
  }

  const nowMs = Date.now();
  const bans = (banRows || []).map((r) => {
    const resolvedBannedBy =
      (r.admin_id && adminNickById.get(String(r.admin_id))) ||
      r.banned_by ||
      'Admin';

    const expStr = String(r.expires_at || 'PERMANENT').trim();
    const isPerm =
      !expStr ||
      expStr.toUpperCase() === 'PERMANENT' ||
      expStr.toLowerCase().includes('perm') ||
      expStr.toLowerCase().includes('навсегда');
    const expMs = !isPerm ? new Date(expStr).getTime() : NaN;
    const isTimeExpired = !isPerm && !isNaN(expMs) && expMs <= nowMs;

    let isActive = Boolean(r.active);
    let unbanType = r.unban_type === 'expired' || r.unban_type === 'admin' ? r.unban_type : undefined;
    const resolvedUnbannedBy =
      (r.unbanned_by_admin_id && adminNickById.get(String(r.unbanned_by_admin_id))) ||
      r.unbanned_by ||
      '';
    let unbannedAt = r.unbanned_at || undefined;
    let unbanReason = r.unban_reason || undefined;

    // Automatically record expired bans into history with reason "Вышел срок блокировки"
    if (isActive && isTimeExpired) {
      isActive = false;
      unbanType = 'expired';
      unbanReason = 'Вышел срок блокировки';
      unbannedAt = expStr;
      pool
        .execute(
          `UPDATE \`player_bans\`
           SET \`active\` = 0, \`unban_type\` = 'expired', \`unban_reason\` = 'Вышел срок блокировки', \`unbanned_at\` = ?
           WHERE \`id\` = ?`,
          [expStr, String(r.id)]
        )
        .catch(() => {});
    } else if (!isActive) {
      if (!unbanType) {
        if (resolvedUnbannedBy) {
          unbanType = 'admin';
        } else if (isTimeExpired || (unbanReason && unbanReason.toLowerCase().includes('срок'))) {
          unbanType = 'expired';
        } else {
          unbanType = 'admin';
        }
      }
      if (unbanType === 'expired') {
        unbanReason = 'Вышел срок блокировки';
        if (!unbannedAt && !isPerm) unbannedAt = expStr;
      } else {
        const adminWhoUnbanned = resolvedUnbannedBy || 'Admin';
        unbanReason = `Снят администратором (${adminWhoUnbanned})`;
      }
    }

    return {
      id: r.id,
      playerName: r.player_name,
      playerGuid: r.player_guid || r.target_guid || '',
      steamId: r.steam_id || '',
      banType: r.ban_type || 'guid',
      targetGuid: r.target_guid || r.player_guid || '',
      targetIp: r.target_ip || '',
      reason: r.reason || '',
      duration: r.duration || 'Навсегда',
      adminId: r.admin_id || '',
      bannedBy: resolvedBannedBy,
      bannedAt: fromMariaDateTime(r.banned_at),
      expiresAt: expStr,
      serverId: r.server_id || 'all',
      active: isActive,
      unbanType,
      unbanReason,
      unbannedBy: resolvedUnbannedBy || undefined,
      unbannedByAdminId: r.unbanned_by_admin_id || undefined,
      unbannedAt,
    };
  });

  // Build O(1) lookup indexes for configured servers and bans to avoid O(N*M) nested scans across 25,000+ dossiers
  const serverByIdMap = new Map();
  const serverByLowerNameMap = new Map();
  const serverByAddrMap = new Map();
  for (const s of servers) {
    if (s.id) serverByIdMap.set(String(s.id).trim(), s);
    if (s.name) serverByLowerNameMap.set(String(s.name).trim().toLowerCase(), s);
    if (s.ip && s.port) serverByAddrMap.set(`${s.ip}:${s.port}`, s);
    if (s.ip && s.rconPort) serverByAddrMap.set(`${s.ip}:${s.rconPort}`, s);
  }

  const matchConfiguredServerForDossier = (spId, spNameRaw) => {
    const cleanId = String(spId || '').trim();
    const cleanName = String(spNameRaw || '').trim();
    const lowerName = cleanName.toLowerCase();
    if (!cleanId && !cleanName) return null;
    const exact =
      (cleanId && serverByIdMap.get(cleanId)) ||
      (lowerName && serverByLowerNameMap.get(lowerName)) ||
      (cleanName && serverByAddrMap.get(cleanName));
    if (exact) return exact;
    if (cleanName && servers.length > 0) {
      if (lowerName.includes('test')) {
        const testSrv = servers.find((s) => s.name.toLowerCase().includes('test'));
        if (testSrv) return testSrv;
      }
      if (lowerName.includes('reforger')) {
        const refSrv = servers.find((s) => s.name.toLowerCase().includes('reforger') || s.gameType === 'Arma Reforger');
        if (refSrv) return refSrv;
      }
      if (lowerName.includes('lite')) {
        const liteSrv = servers.find((s) => s.name.toLowerCase().includes('lite'));
        if (liteSrv) return liteSrv;
      }
      if (lowerName.includes('backup')) {
        const bkpSrv = servers.find((s) => s.name.toLowerCase().includes('backup'));
        if (bkpSrv) return bkpSrv;
      }
      if (lowerName.includes('cup') || lowerName.includes('rhs')) {
        const cupSrv = servers.find((s) => s.name.toLowerCase().includes('cup') || s.name.toLowerCase().includes('rhs'));
        if (cupSrv) return cupSrv;
      }
      if (lowerName.includes('arma 2') || lowerName.includes('arma2')) {
        const a2Srv = servers.find((s) => s.name.toLowerCase().includes('arma 2') || s.gameType === 'Arma 2');
        if (a2Srv) return a2Srv;
      }
      if (lowerName.includes('arma 3') || lowerName.includes('arma3')) {
        const a3Srv = servers.find((s) => s.name.toLowerCase().includes('arma 3') || s.gameType === 'Arma 3');
        if (a3Srv) return a3Srv;
      }
    }
    return servers.length === 1 ? servers[0] : null;
  };

  // Pre-index bans by GUID, SteamID, IP, and lowercase nickname for O(1) dossier ban matching
  const bansByGuid = new Map();
  const bansBySteam = new Map();
  const bansByIp = new Map();
  const bansByName = new Map();
  const pushToIndexMap = (map, key, banObj) => {
    if (!key) return;
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    bucket.push(banObj);
  };
  for (const b of bans) {
    const bGuid = String(b.playerGuid || b.targetGuid || '').trim().toLowerCase();
    const bTargetGuid = String(b.targetGuid || b.playerGuid || '').trim().toLowerCase();
    const bSteam = String(b.steamId || '').trim();
    const bIp = String(b.targetIp || '').trim();
    const bName = String(b.playerName || '').trim().toLowerCase();
    if (bGuid && !bGuid.startsWith('ban-guid-')) pushToIndexMap(bansByGuid, bGuid, b);
    if (bTargetGuid && bTargetGuid !== bGuid && !bTargetGuid.startsWith('ban-guid-')) {
      pushToIndexMap(bansByGuid, bTargetGuid, b);
    }
    if (bSteam) pushToIndexMap(bansBySteam, bSteam, b);
    if (bIp && bIp !== '0.0.0.0' && !serverOwnIpsSet.has(bIp)) pushToIndexMap(bansByIp, bIp, b);
    if (bName && !bName.startsWith('игрок (') && bName !== 'unknown') {
      pushToIndexMap(bansByName, bName, b);
    }
  }

  const rawDossiers = (dossierRows || []).map((r) => {
    const cleanNickname = decryptServerSecret(r.current_nickname || '') || 'Unknown';
    const jsonNicks = safeParseJsonArray(r.all_nicknames_json, []);
    const relNicks = aliasesByGuid[r.player_guid] || [];
    const finalNicks = jsonNicks.length > 0
      ? jsonNicks
      : (relNicks.length > 0 ? relNicks : [{ name: cleanNickname, lastUsed: fromMariaDateTime(r.last_seen) }]);

    const rawAllIpsJsonStr = String(r.all_ips_json || '').trim();
    const jsonIps = safeParseJsonArray(r.all_ips_json, []);
    const relIps = ipsByGuid[r.player_guid] || [];
    const fallbackAdminIp =
      adminIpByNickOrGuid.get(String(r.player_guid || '').trim().toLowerCase()) ||
      adminIpByNickOrGuid.get(cleanNickname.trim().toLowerCase()) ||
      '';
    // Only fall back to relational table or fallbackAdminIp when all_ips_json was not already populated or explicitly edited
    const combinedRawIps =
      jsonIps.length > 0 || rawAllIpsJsonStr === '[]'
        ? [...jsonIps]
        : [...relIps];
    if (combinedRawIps.length === 0 && rawAllIpsJsonStr !== '[]' && fallbackAdminIp) {
      combinedRawIps.push({
        ip: fallbackAdminIp,
        lastUsed: fromMariaDateTime(r.last_seen),
        country: detectCountryHeuristicNode(fallbackAdminIp),
      });
    }
    const { validList: finalIps, resolvedLastIp } = sanitizeDossierIpsNode(
      combinedRawIps,
      decryptServerSecret(r.last_ip || '') || (rawAllIpsJsonStr !== '[]' ? fallbackAdminIp : ''),
      fromMariaDateTime(r.last_seen),
      decryptServerSecret(r.country || '') || 'RU',
      serverOwnIpsSet
    );
    // Persist decrypted / cleaned IP back to MySQL if DB had encrypted, 0.0.0.0, or polluted server host IP
    const rawDbIpStr = String(r.last_ip || '').trim();
    const hadServerIpInJson = jsonIps.some((item) => {
      const s = unwrapAndCleanIpv4Node(typeof item === 'string' ? item : item?.ip || '');
      return serverOwnIpsSet.has(s);
    });
    if (
      hadServerIpInJson ||
      serverOwnIpsSet.has(unwrapAndCleanIpv4Node(rawDbIpStr)) ||
      (resolvedLastIp &&
        resolvedLastIp !== '0.0.0.0' &&
        (rawDbIpStr === '0.0.0.0' || rawDbIpStr === '' || rawDbIpStr.startsWith('ENC')))
    ) {
      const autoCountry = detectCountryHeuristicNode(resolvedLastIp);
      pool
        .execute(
          `UPDATE \`arma_player_dossiers\` SET \`last_ip\` = ?, \`country\` = ?, \`all_ips_json\` = ? WHERE \`player_guid\` = ?`,
          [resolvedLastIp, autoCountry, JSON.stringify(finalIps), String(r.player_guid)]
        )
        .catch(() => {});
    }

    const jsonServersPlayed = safeParseJsonArray(r.servers_played_json, []);
    const rawServersPlayed = jsonServersPlayed.length > 0
      ? [...jsonServersPlayed]
      : r.server_id
      ? [{ serverId: r.server_id, serverName: r.server_name || '', lastSeen: fromMariaDateTime(r.last_seen) }]
      : [];
    if (r.server_id || r.server_name) {
      rawServersPlayed.unshift({
        serverId: r.server_id || '',
        serverName: r.server_name || '',
        lastSeen: fromMariaDateTime(r.last_seen),
      });
    }
    const dedupServersByKey = new Map();
    for (const sp of rawServersPlayed) {
      if (!sp) continue;
      const spId = String(sp.serverId || '').trim();
      const spNameRaw = String(sp.serverName || '').trim();
      const matchedSrv = matchConfiguredServerForDossier(spId, spNameRaw);
      // If servers are configured and this entry does not match any configured server, skip raw A2S / orphaned names
      if (!matchedSrv && servers.length > 0) {
        continue;
      }
      const canonicalId = matchedSrv ? matchedSrv.id : spId || spNameRaw;
      const canonicalName = matchedSrv ? matchedSrv.name : spNameRaw;
      if (!canonicalId && !canonicalName) continue;
      const key = (matchedSrv ? matchedSrv.id : canonicalName || canonicalId).toLowerCase();
      const existingSp = dedupServersByKey.get(key);
      const spSeen = sp.lastSeen || fromMariaDateTime(r.last_seen);
      if (!existingSp || new Date(spSeen || 0).getTime() > new Date(existingSp.lastSeen || 0).getTime()) {
        dedupServersByKey.set(key, {
          serverId: matchedSrv ? matchedSrv.id : canonicalId,
          serverName: canonicalName || (matchedSrv ? matchedSrv.name : 'Arma Server'),
          lastSeen: spSeen,
        });
      }
    }
    const finalServersPlayed = Array.from(dedupServersByKey.values());
    const matchedPrimarySrv =
      matchConfiguredServerForDossier(r.server_id, r.server_name) ||
      (finalServersPlayed[0] && servers.find((s) => s.id === finalServersPlayed[0].serverId)) ||
      null;
    const resolvedServerId = matchedPrimarySrv
      ? matchedPrimarySrv.id
      : finalServersPlayed[0]?.serverId || '';
    const resolvedServerName = matchedPrimarySrv
      ? matchedPrimarySrv.name
      : finalServersPlayed[0]?.serverName || '';

    if (r.steam_id && r.player_guid) {
      steamIdCacheByGuid.set(String(r.player_guid).toLowerCase(), String(r.steam_id));
    }

    const dGuidLower = String(r.player_guid || '').trim().toLowerCase();
    const dSteam = String(r.steam_id || '').trim();
    const dIp = String(r.last_ip || '').trim();
    const dNameLower = String(r.current_nickname || '').trim().toLowerCase();
    const resetAtIso = String(r.ban_count_reset_at || '').trim();
    const dossierIdentity = extractPlayerIdentity(
      {
        playerGuid: r.player_guid,
        steamId: decryptServerSecret(r.steam_id || ''),
        currentNickname: cleanNickname,
        allNicknames: finalNicks,
        lastIp: resolvedLastIp,
        allIps: finalIps,
      },
      serverOwnIpsSet
    );

    const candidateBanSet = new Set();
    if (dGuidLower) {
      const list = bansByGuid.get(dGuidLower);
      if (list) for (const b of list) candidateBanSet.add(b);
    }
    if (dSteam) {
      const list = bansBySteam.get(dSteam);
      if (list) for (const b of list) candidateBanSet.add(b);
    }
    if (dIp && dIp !== '0.0.0.0' && !serverOwnIpsSet.has(dIp)) {
      const list = bansByIp.get(dIp);
      if (list) for (const b of list) candidateBanSet.add(b);
    }
    for (const ipItem of finalIps || []) {
      const ipVal = typeof ipItem === 'string' ? ipItem : ipItem?.ip;
      if (ipVal && ipVal !== '0.0.0.0' && !serverOwnIpsSet.has(ipVal)) {
        const list = bansByIp.get(ipVal);
        if (list) for (const b of list) candidateBanSet.add(b);
      }
    }
    if (dNameLower) {
      const list = bansByName.get(dNameLower);
      if (list) for (const b of list) candidateBanSet.add(b);
    }
    for (const nickItem of finalNicks || []) {
      const nVal = (typeof nickItem === 'string' ? nickItem : nickItem?.name || '').trim().toLowerCase();
      if (nVal) {
        const list = bansByName.get(nVal);
        if (list) for (const b of list) candidateBanSet.add(b);
      }
    }

    // Strict identity filter: never attach a ban carrying another player's real GUID!
    const matchingBanRows = [];
    for (const b of candidateBanSet) {
      if (!b || globalDeletedTombstones.bans.has(String(b.id))) continue;
      if (!doesBanBelongToPlayer(b, dossierIdentity, serverOwnIpsSet)) continue;
      matchingBanRows.push(b);
    }

    const serverNameByIdMap = new Map();
    for (const s of servers) {
      if (s && s.id && s.name) serverNameByIdMap.set(String(s.id), String(s.name));
    }

    const rawStoredHistory = safeParseJsonArray(r.ban_history_json, []);
    const mergedBanHistory = mergeAndDeduplicateBanHistory({
      storedHistory: rawStoredHistory,
      matchedBans: matchingBanRows,
      resetAtIso,
      deletedBanIds: globalDeletedTombstones.bans,
      nowMs,
      fallbackDateIso: fromMariaDateTime(r.last_seen),
      adminNickById,
      serverNameById: serverNameByIdMap,
      playerIdentity: dossierIdentity,
      serverOwnIpsSet,
    });

    const effectiveTotalBans = mergedBanHistory.length;

    // Heal arma_player_dossiers in MySQL if player_bans or deduplication changed the dossier ban history or count
    const rawStoredHistLen = rawStoredHistory.length;
    if (
      r.player_guid &&
      !String(r.player_guid).toLowerCase().startsWith('ban-guid-') &&
      (Number(r.total_bans) !== effectiveTotalBans || rawStoredHistLen !== mergedBanHistory.length)
    ) {
      pool
        .execute(
          `UPDATE \`arma_player_dossiers\` SET \`total_bans\` = ?, \`ban_history_json\` = ? WHERE \`player_guid\` = ?`,
          [effectiveTotalBans, JSON.stringify(mergedBanHistory), String(r.player_guid)]
        )
        .catch(() => {});
    }

    const resolvedDossierCountry =
      r.country && r.country !== 'UNKNOWN' && !String(r.country).startsWith('ENC')
        ? String(r.country).toUpperCase()
        : detectCountryHeuristicNode(resolvedLastIp);

    return {
      id: r.id || `dos-${String(r.player_guid).substring(0, 16)}`,
      playerGuid: r.player_guid,
      steamId: decryptServerSecret(r.steam_id || ''),
      currentNickname: cleanNickname,
      allNicknames: finalNicks,
      allIps: finalIps,
      serversPlayed: finalServersPlayed,
      lastIp: resolvedLastIp,
      country: resolvedDossierCountry,
      firstSeen: fromMariaDateTime(r.first_seen),
      lastSeen: fromMariaDateTime(r.last_seen),
      totalSessions: Number(r.total_sessions) || 1,
      totalPlayMinutes: Number(r.total_play_minutes) || 0,
      kills: Number(r.kills) || 0,
      deaths: Number(r.deaths) || 0,
      score: Number(r.score) || 0,
      totalBans: effectiveTotalBans,
      banCountResetAt: resetAtIso || undefined,
      banHistory: mergedBanHistory,
      isOnlineNow: Boolean(r.is_online),
      serverId: resolvedServerId,
      serverName: resolvedServerName,
      side: r.side || 'BLUFOR',
      ping: Number(r.ping) || 0,
      slotId: Boolean(r.is_online) && r.slot_id !== null && r.slot_id !== undefined ? Number(r.slot_id) : undefined,
      _rawDbServerName: String(r.server_name || ''),
    };
  });

  // Deduplicate & merge duplicate dossiers for the same player (e.g. A2S duplicate with raw server name or 0.0.0.0 IP vs canonical dossier)
  const stripTagForDedup = (nameStr) =>
    String(nameStr || '')
      .replace(/^\s*(?:\[[^\]]+\]|\([^)]+\))\s*/g, '')
      .replace(/\s*(?:\[[^\]]+\]|\([^)]+\))\s*$/g, '')
      .trim()
      .toLowerCase();

  const scoreDossierQuality = (d) => {
    let score = 0;
    const guidStr = String(d.playerGuid || '');
    if (guidStr && !guidStr.startsWith('a2s-')) score += 500;
    if (d.lastIp && d.lastIp !== '0.0.0.0') score += 300;
    if (d.serverId && serverByIdMap.has(d.serverId)) score += 200;
    if (d._rawDbServerName && serverByLowerNameMap.has(d._rawDbServerName.toLowerCase())) {
      score += 150;
    }
    score += Math.min(100, Number(d.totalPlayMinutes) || 0);
    score += Math.min(50, Number(d.totalSessions) || 0);
    return score;
  };

  const dossiersByGroupKey = new Map();
  const duplicateGuidsToDelete = [];

  for (const d of rawDossiers) {
    const guidLower = String(d.playerGuid || '').trim().toLowerCase();
    const isSyntheticA2s = guidLower.startsWith('a2s-') || guidLower.startsWith('nick-');
    const baseNick = stripTagForDedup(d.currentNickname) || String(d.currentNickname || '').trim().toLowerCase();
    const groupKey = isSyntheticA2s && baseNick ? `nick:${baseNick}` : `guid:${guidLower}`;
    const existing = dossiersByGroupKey.get(groupKey) || (baseNick ? dossiersByGroupKey.get(`nick:${baseNick}`) : null);
    if (!existing) {
      dossiersByGroupKey.set(groupKey, d);
      if (baseNick && isSyntheticA2s) {
        dossiersByGroupKey.set(`nick:${baseNick}`, d);
      }
      continue;
    }

    const existingGuidLower = String(existing.playerGuid || '').trim().toLowerCase();
    const existingIsSynthetic = existingGuidLower.startsWith('a2s-') || existingGuidLower.startsWith('nick-');
    // Never merge two distinct real BattlEye GUIDs just because two different players share a nickname!
    if (existingGuidLower !== guidLower && !isSyntheticA2s && !existingIsSynthetic) {
      dossiersByGroupKey.set(`guid:${guidLower}`, d);
      continue;
    }

    const winner = scoreDossierQuality(d) > scoreDossierQuality(existing) ? d : existing;
    const loser = winner === d ? existing : d;

    if (loser.playerGuid && loser.playerGuid !== winner.playerGuid) {
      duplicateGuidsToDelete.push(loser.playerGuid);
    }

    // Merge nicknames
    const nickMap = new Map();
    for (const n of [...(winner.allNicknames || []), ...(loser.allNicknames || [])]) {
      if (!n || !n.name) continue;
      const k = n.name.toLowerCase();
      if (!nickMap.has(k)) nickMap.set(k, n);
    }
    winner.allNicknames = Array.from(nickMap.values());

    // Merge IPs
    const ipMap = new Map();
    for (const ipObj of [...(winner.allIps || []), ...(loser.allIps || [])]) {
      if (!ipObj || !ipObj.ip || ipObj.ip === '0.0.0.0') continue;
      if (!ipMap.has(ipObj.ip)) ipMap.set(ipObj.ip, ipObj);
    }
    winner.allIps = Array.from(ipMap.values());
    if ((!winner.lastIp || winner.lastIp === '0.0.0.0') && winner.allIps.length > 0) {
      winner.lastIp = winner.allIps[0].ip;
    }

    // Merge serversPlayed
    const spMap = new Map();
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

    // Merge banHistory with deduplication
    winner.banHistory = mergeAndDeduplicateBanHistory({
      storedHistory: [...(winner.banHistory || []), ...(loser.banHistory || [])],
      matchedBans: [],
      resetAtIso: winner.banCountResetAt || '',
      deletedBanIds: globalDeletedTombstones.bans,
      nowMs,
      playerIdentity: extractPlayerIdentity(winner, serverOwnIpsSet),
      serverOwnIpsSet,
    });
    winner.totalBans = winner.banHistory.length;
    winner.totalPlayMinutes = Math.max(winner.totalPlayMinutes || 0, loser.totalPlayMinutes || 0);
    winner.totalSessions = Math.max(winner.totalSessions || 1, loser.totalSessions || 1);
    winner.isOnlineNow = Boolean(winner.isOnlineNow || loser.isOnlineNow);
    if (
      loser.firstSeen &&
      (!winner.firstSeen || new Date(loser.firstSeen).getTime() < new Date(winner.firstSeen).getTime())
    ) {
      winner.firstSeen = loser.firstSeen;
    }
    if (
      loser.lastSeen &&
      (!winner.lastSeen || new Date(loser.lastSeen).getTime() > new Date(winner.lastSeen).getTime())
    ) {
      winner.lastSeen = loser.lastSeen;
    }

    dossiersByGroupKey.set(groupKey, winner);
  }

  if (duplicateGuidsToDelete.length > 0) {
    const DEL_CHUNK = 400;
    for (let i = 0; i < duplicateGuidsToDelete.length; i += DEL_CHUNK) {
      const chunk = duplicateGuidsToDelete.slice(i, i + DEL_CHUNK).map(String);
      const placeholders = chunk.map(() => '?').join(',');
      pool
        .execute(`DELETE FROM \`arma_player_dossiers\` WHERE \`player_guid\` IN (${placeholders})`, chunk)
        .catch(() => {});
    }
  }

  const dossiers = Array.from(dossiersByGroupKey.values()).map((d) => {
    const { _rawDbServerName, ...cleanDossier } = d;
    if (
      _rawDbServerName &&
      cleanDossier.serverName &&
      _rawDbServerName !== cleanDossier.serverName &&
      cleanDossier.playerGuid &&
      !healedDossierServerSyncGuids.has(cleanDossier.playerGuid)
    ) {
      if (healedDossierServerSyncGuids.size >= 4000) {
        healedDossierServerSyncGuids.clear();
      }
      healedDossierServerSyncGuids.add(cleanDossier.playerGuid);
      pool
        .execute(
          `UPDATE \`arma_player_dossiers\` SET \`server_id\` = ?, \`server_name\` = ?, \`servers_played_json\` = ? WHERE \`player_guid\` = ?`,
          [
            cleanDossier.serverId || '',
            cleanDossier.serverName || '',
            JSON.stringify(cleanDossier.serversPlayed || []),
            cleanDossier.playerGuid,
          ]
        )
        .catch(() => {});
    }
    return cleanDossier;
  });

  // Resolve generic placeholder nicknames on bans (e.g. "Игрок (01234567...)" or "Игрок (203.0.113.10)") using real player dossiers
  const realDossierByGuid = new Map();
  const realDossierBySteam = new Map();
  const realDossierByIp = new Map();
  for (const d of dossiers) {
    if (!d) continue;
    const dGuid = String(d.playerGuid || '').trim().toLowerCase();
    const dNick = String(d.currentNickname || '').trim();
    if (!dNick || /^игрок\s*\(/i.test(dNick) || dNick.toLowerCase() === 'unknown' || dGuid.startsWith('ban-guid-')) {
      continue;
    }
    if (dGuid && !realDossierByGuid.has(dGuid)) realDossierByGuid.set(dGuid, d);
    const dSteam = String(d.steamId || '').trim();
    if (dSteam && !realDossierBySteam.has(dSteam)) realDossierBySteam.set(dSteam, d);
    const dIp = String(d.lastIp || '').trim();
    if (dIp && dIp !== '0.0.0.0' && !serverOwnIpsSet.has(dIp) && !realDossierByIp.has(dIp)) {
      realDossierByIp.set(dIp, d);
    }
    for (const ipObj of d.allIps || []) {
      const ipStr = String(typeof ipObj === 'string' ? ipObj : ipObj?.ip || '').trim();
      if (ipStr && ipStr !== '0.0.0.0' && !serverOwnIpsSet.has(ipStr) && !realDossierByIp.has(ipStr)) {
        realDossierByIp.set(ipStr, d);
      }
    }
  }

  for (const b of bans) {
    if (!b) continue;
    const curName = String(b.playerName || '').trim();
    const isPlaceholder = !curName || /^игрок\s*\(/i.test(curName) || curName.toLowerCase() === 'unknown';
    if (!isPlaceholder) continue;
    const bGuid = String(b.targetGuid || b.playerGuid || '').trim().toLowerCase();
    const bSteam = String(b.steamId || '').trim();
    const bIp = String(b.targetIp || '').trim();
    const matchedDossier =
      (bGuid && !bGuid.startsWith('ban-guid-') ? realDossierByGuid.get(bGuid) : null) ||
      (bSteam ? realDossierBySteam.get(bSteam) : null) ||
      (bIp && bIp !== '0.0.0.0' ? realDossierByIp.get(bIp) : null);
    if (matchedDossier && matchedDossier.currentNickname) {
      b.playerName = matchedDossier.currentNickname;
      if ((!b.playerGuid || String(b.playerGuid).startsWith('ban-guid-')) && matchedDossier.playerGuid) {
        b.playerGuid = matchedDossier.playerGuid;
      }
      pool
        .execute(`UPDATE \`player_bans\` SET \`player_name\` = ? WHERE \`id\` = ?`, [
          matchedDossier.currentNickname,
          String(b.id),
        ])
        .catch(() => {});
    }
  }

  const rawCommentsMapped = (commentRows || []).map((r) => {
    const resolvedAdminName =
      (r.admin_id && adminNickById.get(String(r.admin_id))) ||
      (r.admin_email && adminNickByLogin.get(String(r.admin_email).toLowerCase())) ||
      r.admin_name ||
      'Admin';
    const createdIso = fromMariaDateTime(r.created_at);
    const updatedIso = r.updated_at ? fromMariaDateTime(r.updated_at) : createdIso;
    return {
      id: r.id,
      playerGuid: r.player_guid,
      steamId: r.steam_id || '',
      playerName: r.player_name,
      comment: r.comment,
      adminId: r.admin_id || '',
      adminName: resolvedAdminName,
      adminEmail: r.admin_email || '',
      category: r.category || 'info',
      serverId: r.server_id || '',
      createdAt: createdIso,
      updatedAt: updatedIso,
    };
  });

  const seenSyncComments = new Set();
  const comments = [];
  const duplicateCommentIdsToDelete = [];
  for (const c of rawCommentsMapped) {
    const sig = `${String(c.playerGuid || '').trim().toLowerCase()}|${String(c.playerName || '').trim().toLowerCase()}|${String(c.adminName || '').trim().toLowerCase()}|${String(c.comment || '').trim().toLowerCase()}`;
    if (seenSyncComments.has(sig)) {
      if (c.id) duplicateCommentIdsToDelete.push(String(c.id));
    } else {
      seenSyncComments.add(sig);
      comments.push(c);
    }
  }
  if (duplicateCommentIdsToDelete.length > 0) {
    for (let i = 0; i < duplicateCommentIdsToDelete.length; i += 200) {
      const chunk = duplicateCommentIdsToDelete.slice(i, i + 200);
      const placeholders = chunk.map(() => '?').join(',');
      pool
        .execute(`DELETE FROM \`player_comments\` WHERE \`id\` IN (${placeholders})`, chunk)
        .catch(() => {});
    }
  }

  const chatRows = [...(gameChatRows || []), ...(adminChatRows || [])];
  const rawChatMapped = chatRows
    .filter((r) => {
      const sg = String(r.sender_guid || '');
      const isExplicitAdminOrRcon =
        sg === 'rcon-engine' || sg === 'admin-console' || sg === 'admin-pm';
      return isExplicitAdminOrRcon || !isNoisyRconSystemMessage(r.message);
    })
    .map((r) => {
      const rawSrvId = String(r.server_id || '').trim();
      const rawSrvName = String(r.server_name || '').trim();
      const matchedChatSrv =
        rawSrvId && rawSrvId !== 'all'
          ? matchConfiguredServerForDossier(rawSrvId, rawSrvName)
          : null;
      const resolvedChatSrvId = matchedChatSrv ? matchedChatSrv.id : rawSrvId;
      const resolvedChatSrvName =
        rawSrvId === 'all'
          ? 'Все серверы'
          : matchedChatSrv
          ? matchedChatSrv.name
          : rawSrvName;
      return {
        id: r.id,
        serverId: resolvedChatSrvId,
        serverName: resolvedChatSrvName,
        channel: r.channel || 'global',
        senderName: r.sender_name,
        senderGuid: r.sender_guid,
        message: r.message,
        timestamp: Number(r.timestamp_ms) || new Date(fromMariaDateTime(r.created_at)).getTime(),
        createdAt: fromMariaDateTime(r.created_at),
      };
    });

  // Deduplicate chatLogs (process oldest-to-newest so the original first message is kept, and purge duplicate IDs from MariaDB)
  const chronologicalChats = [...rawChatMapped].sort((a, b) => a.timestamp - b.timestamp);
  const lastSeenByDedupKey = new Map();
  const keptChats = [];
  const duplicateChatIdsToDelete = [];

  for (const item of chronologicalChats) {
    const dedup = getCanonicalChatDedupInfo(item.serverId, item.channel, item.senderName, item.message);
    const prevTs = lastSeenByDedupKey.get(dedup.key);
    if (prevTs !== undefined && Math.abs(item.timestamp - prevTs) <= dedup.windowMs) {
      duplicateChatIdsToDelete.push(item.id);
    } else {
      lastSeenByDedupKey.set(dedup.key, item.timestamp);
      if (dedup.key.startsWith('sys-join|')) {
        lastSeenByDedupKey.delete(dedup.key.replace(/^sys-join\|/, 'sys-leave|'));
      } else if (dedup.key.startsWith('sys-leave|')) {
        lastSeenByDedupKey.delete(dedup.key.replace(/^sys-leave\|/, 'sys-join|'));
      }
      keptChats.push(item);
    }
  }

  if (duplicateChatIdsToDelete.length > 0) {
    const CHAT_DEL_CHUNK = 400;
    for (let i = 0; i < duplicateChatIdsToDelete.length; i += CHAT_DEL_CHUNK) {
      const chunk = duplicateChatIdsToDelete.slice(i, i + CHAT_DEL_CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      pool
        .execute(`DELETE FROM \`game_chat_logs\` WHERE \`id\` IN (${placeholders})`, chunk)
        .catch(() => {});
    }
  }

  const chatLogs = keptChats.sort((a, b) => b.timestamp - a.timestamp);

  const scheduledTasks = (taskRows || []).map((r) => {
    const rawTaskSrvId = String(r.server_id || 'all').trim();
    const rawTaskSrvName = String(r.server_name || '').trim();
    const matchedTaskSrv =
      rawTaskSrvId !== 'all' ? matchConfiguredServerForDossier(rawTaskSrvId, rawTaskSrvName) : null;
    const resolvedTaskSrvId =
      rawTaskSrvId === 'all' ? 'all' : matchedTaskSrv ? matchedTaskSrv.id : rawTaskSrvId;
    const resolvedTaskSrvName =
      rawTaskSrvId === 'all'
        ? 'Все серверы'
        : matchedTaskSrv
        ? matchedTaskSrv.name
        : rawTaskSrvName;

    if (
      matchedTaskSrv &&
      (rawTaskSrvName !== matchedTaskSrv.name || rawTaskSrvId !== matchedTaskSrv.id)
    ) {
      pool
        .execute(
          `UPDATE \`scheduled_rcon_tasks\` SET \`server_id\` = ?, \`server_name\` = ? WHERE \`id\` = ?`,
          [matchedTaskSrv.id, matchedTaskSrv.name, String(r.id)]
        )
        .catch(() => {});
    }

    let becMeta = {};
    if (r.bec_meta_json) {
      try {
        becMeta = JSON.parse(String(r.bec_meta_json)) || {};
      } catch {}
    }

    return {
      id: r.id,
      serverId: resolvedTaskSrvId,
      serverName: resolvedTaskSrvName,
      type: r.type || 'message',
      title: r.title,
      content: r.content,
      channel: r.channel || 'global',
      mode: r.schedule_mode || 'interval',
      intervalMinutes: r.interval_minutes !== null ? Number(r.interval_minutes) : undefined,
      exactTime: r.exact_time || undefined,
      enabled: Boolean(r.enabled),
      lastExecuted: r.last_executed || undefined,
      executionCount: Number(r.execution_count) || 0,
      createdBy: r.created_by || 'Admin',
      executionMode: becMeta.executionMode || 'client_leader',
      daysOfWeek: Array.isArray(becMeta.daysOfWeek) ? becMeta.daysOfWeek : undefined,
      delayFromStartMinutes:
        typeof becMeta.delayFromStartMinutes === 'number' ? becMeta.delayFromStartMinutes : undefined,
      maxLoops: typeof becMeta.maxLoops === 'number' ? becMeta.maxLoops : undefined,
      nodeScriptCmd: becMeta.nodeScriptCmd || undefined,
    };
  });

  const adminAccounts = (adminRows || []).map((r) => {
    let perms = {};
    if (r.permissions_json) {
      try {
        perms = JSON.parse(r.permissions_json) || {};
      } catch {
        perms = {};
      }
    }
    const role = r.role || 'admin';
    const isMaster = role === 'master';
    const getPerm = (key, defVal) => (isMaster ? true : perms[key] !== undefined ? Boolean(perms[key]) : defVal);
    return {
      id: r.id,
      login: r.login,
      passwordHash: r.password_hash,
      nickname: r.nickname,
      role,
      isActive: Boolean(r.is_active),
      canManageServers: isMaster || (perms.canManageServers !== undefined ? Boolean(perms.canManageServers) : Boolean(r.can_manage_servers)),
      canKickPlayers: getPerm('canKickPlayers', true),
      canBanPlayers: getPerm('canBanPlayers', role !== 'moderator'),
      canUnbanPlayers: getPerm('canUnbanPlayers', role !== 'moderator'),
      canResetBanCounter: getPerm('canResetBanCounter', role !== 'moderator'),
      canChangeMission: getPerm('canChangeMission', role !== 'moderator'),
      canManageTasks: getPerm('canManageTasks', role !== 'moderator'),
      canSendRconCommands: getPerm('canSendRconCommands', role !== 'moderator'),
      enableAutomatedTasks: getPerm('enableAutomatedTasks', isMaster || role === 'server'),
      canSendDirectMessages: getPerm('canSendDirectMessages', true),
      canManageNotes: getPerm('canManageNotes', true),
      canViewChat: getPerm('canViewChat', true),
      canSendChatMessages: getPerm('canSendChatMessages', true),
      canExportChatHistory: getPerm('canExportChatHistory', true),
      canViewStats: getPerm('canViewStats', true),
      canManageBackups: getPerm('canManageBackups', false),
      canViewPlayers: getPerm('canViewPlayers', true),
      canViewDossiers: getPerm('canViewDossiers', true),
      canViewBans: getPerm('canViewBans', true),
      canViewNotes: getPerm('canViewNotes', true),
      canViewSchedule: getPerm('canViewSchedule', true),
      canQueryServer: getPerm('canQueryServer', true),
      allowedServerIds: isMaster ? undefined : (Array.isArray(perms.allowedServerIds) ? perms.allowedServerIds : undefined),
      serverPermissions:
        perms.serverPermissions && typeof perms.serverPermissions === 'object' ? perms.serverPermissions : undefined,
      customMainTabOrder: Array.isArray(perms.customMainTabOrder) ? perms.customMainTabOrder : undefined,
      customSettingsTabOrder: Array.isArray(perms.customSettingsTabOrder) ? perms.customSettingsTabOrder : undefined,
      createdAt: fromMariaDateTime(r.created_at),
      lastLogin: r.last_login ? fromMariaDateTime(r.last_login) : undefined,
      lastActiveAt: r.last_active_at ? fromMariaDateTime(r.last_active_at) : (r.last_login ? fromMariaDateTime(r.last_login) : undefined),
      mustChangeCredentials: Boolean(r.must_change_credentials),
      invitedBy: r.invited_by || undefined,
      trustedDeviceId: r.trusted_device_id || undefined,
      trustedHardwareSig: r.trusted_hardware_sig || undefined,
      trustedDeviceLabel: r.trusted_device_label || undefined,
      trustedIp: r.trusted_ip || undefined,
      rememberToken: r.remember_token || undefined,
      lastLoginIp: r.last_login_ip || undefined,
      lastLoginDevice: r.last_login_device || undefined,
    };
  });

  const telemetryHistory = (telemetryRows || []).map((r) => ({
    id: r.id,
    serverId: r.server_id,
    timestamp: Number(r.timestamp_ms) || new Date(fromMariaDateTime(r.created_at)).getTime(),
    playersOnline: Number(r.players_online) || 0,
    maxPlayers: Number(r.max_players) || 64,
    serverFps: Number(r.server_fps) || 50,
    latencyMs: Number(r.latency_ms) || 0,
    isOnline: Boolean(r.is_online),
    currentMap: r.current_map || '',
  }));

  let backupDatabases = [];
  try {
    const [bkRows] = await pool.query(`SELECT * FROM \`arma_backup_databases\` ORDER BY \`priority\` ASC, \`name\` ASC`).catch(() => [[]]);
    if (Array.isArray(bkRows) && bkRows.length > 0) {
      backupDatabases = bkRows.map((r, i) => ({
        id: String(r.id),
        name: String(r.name || `Резервная MySQL #${i + 1}`),
        host: String(r.host || ''),
        port: Number(r.port) || 3306,
        user: decryptServerSecret(r.encrypted_user || r.user || ''),
        password: decryptServerSecret(r.encrypted_password || r.password || ''),
        encryptedUser: r.encrypted_user || encryptEncV2Utf8Node(r.user || ''),
        encryptedPassword: r.encrypted_password || encryptEncV2Utf8Node(r.password || ''),
        database: String(r.database || 'arma_commander'),
        priority: Number(r.priority) || i + 1,
        enabled: Boolean(r.enabled !== 0),
        isOnline: Boolean(r.is_online),
        latencyMs: Number(r.latency_ms) || 0,
        version: r.version || '',
        addedBy: r.created_by || 'Master Admin',
        addedAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      }));
    } else if (Array.isArray(cloudFailoverState.backupDatabases)) {
      backupDatabases = cloudFailoverState.backupDatabases;
    }
  } catch {
    if (Array.isArray(cloudFailoverState.backupDatabases)) {
      backupDatabases = cloudFailoverState.backupDatabases;
    }
  }

  if (backupDatabases.length > 0) {
    activeMariaConfig.backupDatabases = backupDatabases;
    cloudFailoverState.backupDatabases = backupDatabases;
  }

  let appVersionAnnouncement = cloudFailoverState.appVersionAnnouncement || null;
  let forbiddenNicknamesConfig = cloudFailoverState.forbiddenNicknamesConfig || null;
  let automatedTasksConfig = cloudFailoverState.automatedTasksConfig || {
    enableAutomatedTasks: true,
    allowAdminsToggleAutomatedTasks: false,
  };
  let chatVisibilityFilterConfig = getActiveChatVisibilityFilterConfig();

  let deletedDossierGuids = [];
  if (Array.isArray(aiStateRows)) {
    for (const row of aiStateRows) {
      if (!row || !row.store_key || !row.payload_json) continue;
      try {
        const parsedVal = JSON.parse(row.payload_json);
        if (row.store_key === 'app_version_announcement' && parsedVal && typeof parsedVal === 'object') {
          appVersionAnnouncement = parsedVal;
          cloudFailoverState.appVersionAnnouncement = parsedVal;
        } else if (row.store_key === 'forbidden_nicknames_config' && parsedVal && typeof parsedVal === 'object') {
          forbiddenNicknamesConfig = parsedVal;
          cloudFailoverState.forbiddenNicknamesConfig = parsedVal;
        } else if (row.store_key === 'automated_tasks_config' && parsedVal && typeof parsedVal === 'object') {
          automatedTasksConfig = {
            enableAutomatedTasks: parsedVal.enableAutomatedTasks !== false,
            allowAdminsToggleAutomatedTasks: Boolean(parsedVal.allowAdminsToggleAutomatedTasks),
            updatedAt: parsedVal.updatedAt || undefined,
          };
          cloudFailoverState.automatedTasksConfig = automatedTasksConfig;
        } else if (row.store_key === 'chat_visibility_filter_config' && parsedVal && typeof parsedVal === 'object') {
          chatVisibilityFilterConfig = normalizeChatVisibilityFilterConfig(parsedVal);
          cloudFailoverState.chatVisibilityFilterConfig = chatVisibilityFilterConfig;
        } else if (row.store_key === 'deleted_dossiers_sync' && Array.isArray(parsedVal)) {
          deletedDossierGuids = parsedVal;
          for (const g of parsedVal) recordDeletedTombstone('dossiers', g);
        } else if (row.store_key === 'deleted_entities_tombstones' && parsedVal && typeof parsedVal === 'object') {
          hydrateDeletedTombstones(parsedVal);
        }
      } catch {
        // ignore malformed JSON
      }
    }
  }

  deletedDossierGuids = Array.from(
    new Set([
      ...deletedDossierGuids.map((g) => String(g).toLowerCase()),
      ...Array.from(globalDeletedTombstones.dossiers),
    ])
  );

  // Enforce authoritative tombstones on all collections read from MariaDB (and purge any lingering rows in background)
  if (globalDeletedTombstones.servers.size > 0) {
    for (let i = servers.length - 1; i >= 0; i--) {
      if (globalDeletedTombstones.servers.has(String(servers[i]?.id || ''))) {
        const tombId = String(servers[i].id);
        servers.splice(i, 1);
        serverCredentialsVaultById.delete(tombId);
        pool.execute(`DELETE FROM \`arma_servers\` WHERE \`id\` = ?`, [tombId]).catch(() => {});
      }
    }
  }
  // Deduplicate servers by IP:port so duplicate entries can never appear
  const { uniqueServers: dedupedServers, duplicateIds: dupServerIds } = deduplicateServersByEndpointNode(servers);
  if (dupServerIds.length > 0) {
    servers.length = 0;
    servers.push(...dedupedServers);
    for (const dupId of dupServerIds) {
      recordDeletedTombstone('servers', dupId);
      serverCredentialsVaultById.delete(dupId);
      pool.execute(`DELETE FROM \`arma_servers\` WHERE \`id\` = ?`, [dupId]).catch(() => {});
    }
  } else if (dedupedServers.length !== servers.length) {
    servers.length = 0;
    servers.push(...dedupedServers);
  }
  if (deletedDossierGuids.length > 0) {
    const delSet = new Set(deletedDossierGuids.map((g) => String(g).toLowerCase()));
    for (let i = dossiers.length - 1; i >= 0; i--) {
      const g = String(dossiers[i]?.playerGuid || '').toLowerCase();
      if (g && delSet.has(g)) {
        dossiers.splice(i, 1);
      }
    }
  }
  if (globalDeletedTombstones.bans.size > 0) {
    for (let i = bans.length - 1; i >= 0; i--) {
      if (globalDeletedTombstones.bans.has(String(bans[i]?.id || ''))) {
        bans.splice(i, 1);
      }
    }
  }
  if (globalDeletedTombstones.comments.size > 0) {
    for (let i = comments.length - 1; i >= 0; i--) {
      if (globalDeletedTombstones.comments.has(String(comments[i]?.id || ''))) {
        comments.splice(i, 1);
      }
    }
  }
  if (globalDeletedTombstones.chatLogs.size > 0 || globalDeletedTombstones.clearedChatServers.size > 0) {
    for (let i = chatLogs.length - 1; i >= 0; i--) {
      if (isChatMessageTombstoned(chatLogs[i])) {
        chatLogs.splice(i, 1);
      }
    }
  }
  if (globalDeletedTombstones.tasks.size > 0) {
    for (let i = scheduledTasks.length - 1; i >= 0; i--) {
      if (globalDeletedTombstones.tasks.has(String(scheduledTasks[i]?.id || ''))) {
        scheduledTasks.splice(i, 1);
      }
    }
  }
  if (globalDeletedTombstones.admins.size > 0) {
    for (let i = adminAccounts.length - 1; i >= 0; i--) {
      if (globalDeletedTombstones.admins.has(String(adminAccounts[i]?.id || ''))) {
        adminAccounts.splice(i, 1);
      }
    }
  }

  const deletedTombstones = serializeDeletedTombstones();

  const totalDossiersInDb = Math.max(
    dossiers.length,
    Number(Array.isArray(dossierCountRows) && dossierCountRows[0] ? dossierCountRows[0].cnt : 0) || 0
  );
  const totalBansInDb = Math.max(
    bans.length,
    Number(Array.isArray(banCountRows) && banCountRows[0] ? banCountRows[0].cnt : 0) || 0
  );
  const totalCommentsInDb = Math.max(
    comments.length,
    Number(Array.isArray(commentCountRows) && commentCountRows[0] ? commentCountRows[0].cnt : 0) || 0
  );
  const gameChatCount = chatLogs.filter((m) => m.channel !== 'admin_team' && m.channel !== 'admin_dm').length;
  const totalChatsInDb = Math.max(
    gameChatCount,
    Number(Array.isArray(chatCountRows) && chatCountRows[0] ? chatCountRows[0].cnt : 0) || 0
  );
  const chatCountsByServer = {};
  for (const row of (chatServerCountRows || [])) {
    if (!row) continue;
    const rawSId = String(row.server_id || '').trim();
    const rawSName = String(row.server_name || '').trim();
    const matched =
      rawSId && rawSId !== 'all' ? matchConfiguredServerForDossier(rawSId, rawSName) : null;
    const targetId = matched ? matched.id : rawSId;
    if (!targetId) continue;
    chatCountsByServer[targetId] = (chatCountsByServer[targetId] || 0) + (Number(row.cnt) || 0);
  }

  return {
    servers,
    dossiers,
    deletedDossierGuids,
    deletedTombstones,
    bans,
    comments,
    chatLogs,
    scheduledTasks,
    adminAccounts,
    telemetryHistory,
    appVersionAnnouncement,
    forbiddenNicknamesConfig,
    automatedTasksConfig,
    chatVisibilityFilterConfig,
    backupDatabases: activeMariaConfig.backupDatabases || backupDatabases,
    counts: {
      servers: servers.length,
      dossiers: totalDossiersInDb,
      bans: totalBansInDb,
      comments: totalCommentsInDb,
      chatLogs: totalChatsInDb,
      chatCountsByServer,
      scheduledTasks: scheduledTasks.length,
      adminAccounts: adminAccounts.length,
      telemetryHistory: telemetryHistory.length,
      backupDatabases: (activeMariaConfig.backupDatabases || backupDatabases).length,
    },
  };
}

let hasReconciledStartupCloudComments = false;

async function reconcileCloudFailoverToMariaDB(pool) {
  const needsStartupCommentReconcile = !hasReconciledStartupCloudComments && Array.isArray(cloudFailoverState?.comments) && cloudFailoverState.comments.length > 0;
  if (!cloudDirtyNeedsMysqlPush && pendingOfflineMutationsQueue.length === 0 && !needsStartupCommentReconcile) return;
  try {
    // Load latest tombstones from MariaDB first so failover push never resurrects items deleted by another admin
    try {
      const [tombRows] = await pool
        .query(`SELECT \`payload_json\` FROM \`ai_bot_state_store\` WHERE \`store_key\` = 'deleted_entities_tombstones' LIMIT 1`)
        .catch(() => [[]]);
      if (Array.isArray(tombRows) && tombRows[0]?.payload_json) {
        hydrateDeletedTombstones(JSON.parse(tombRows[0].payload_json));
      }
    } catch {}

    // Replay explicit mutations queued while MySQL was unreachable (only remove from queue after each succeeds)
    const remainingQueue = [];
    for (const item of pendingOfflineMutationsQueue) {
      if (!item || !item.action) continue;
      const { action, payload } = item;
      try {
        if (action === 'saveServer' && payload?.id && !globalDeletedTombstones.servers.has(String(payload.id))) {
          const isExp = Boolean(payload?.isExplicitAdminSave || payload?.allowNew);
          await mariaUpsertServer(pool, payload, isExp ? { isExplicitAdminSave: true, allowInsert: true } : { updateStatusOnly: true });
        } else if (action === 'deleteServer' && payload?.id) {
          await pool.execute(`DELETE FROM \`arma_servers\` WHERE \`id\` = ? OR \`ip\` = ?`, [String(payload.id), String(payload.id)]);
        } else if (action === 'addComment' && payload?.id && !globalDeletedTombstones.comments.has(String(payload.id))) {
          await mariaUpsertComment(pool, payload);
        } else if (action === 'deleteComment' && payload?.id) {
          await pool.execute(`DELETE FROM \`player_comments\` WHERE \`id\` = ?`, [String(payload.id)]);
        } else if (action === 'addBan' && payload?.id && !globalDeletedTombstones.bans.has(String(payload.id))) {
          await mariaUpsertBan(pool, payload);
        } else if (action === 'logChat' && payload?.id && !isChatMessageTombstoned(payload)) {
          await mariaUpsertChatLog(pool, payload);
        } else if (action === 'saveTask' && payload?.id && !globalDeletedTombstones.tasks.has(String(payload.id))) {
          await mariaUpsertTask(pool, payload);
        } else if (action === 'saveAdmin' && payload?.id && !globalDeletedTombstones.admins.has(String(payload.id))) {
          await mariaUpsertAdmin(pool, payload);
        } else if (action === 'saveDossier' && payload?.playerGuid && !globalDeletedTombstones.dossiers.has(String(payload.playerGuid).toLowerCase())) {
          await mariaUpsertDossier(pool, payload);
        }
      } catch {
        remainingQueue.push(item);
      }
    }
    pendingOfflineMutationsQueue.length = 0;
    pendingOfflineMutationsQueue.push(...remainingQueue);

    // Also reconcile any recent comments saved to local failover vault while MySQL was timing out (only those missing in MySQL)
    if (needsStartupCommentReconcile) {
      hasReconciledStartupCloudComments = true;
      try {
        const [existingIdRows] = await pool.query(`SELECT \`id\` FROM \`player_comments\``).catch(() => [[]]);
        const existingIdSet = new Set((existingIdRows || []).map((r) => String(r.id || '')));
        const recentCutoffMs = Date.now() - 14 * 24 * 3600 * 1000;
        const missingRecentLocalComments = (cloudFailoverState.comments || []).filter((c) => {
          if (!c || !c.id) return false;
          const cid = String(c.id);
          if (existingIdSet.has(cid) || globalDeletedTombstones.comments.has(cid)) return false;
          const ts = new Date(c.updatedAt || c.createdAt || 0).getTime() || 0;
          return ts >= recentCutoffMs;
        });
        for (const rc of missingRecentLocalComments) {
          await mariaUpsertComment(pool, rc).catch(() => {});
        }
      } catch {}
    }

    await persistDeletedTombstonesToMaria(pool);
    if (pendingOfflineMutationsQueue.length === 0) {
      cloudDirtyNeedsMysqlPush = false;
    }
  } catch {
    // will retry on next sync
  }
}

async function testAndInitMySQL(config) {
  const startTime = Date.now();
  try {
    const resolved = await resolveActiveMariaConnection(config);
    const pool = resolved.pool;
    await reconcileCloudFailoverToMariaDB(pool);
    const [rows] = await pool.query('SELECT VERSION() AS version');
    const version = Array.isArray(rows) && rows[0] ? rows[0].version : 'MariaDB 13.0.2';
    const state = await readAllFromMariaDB(pool);
    hasHydratedFromPrimaryMysql = true;

    // Replicate to any standby backup MySQL pools in background
    if (Array.isArray(resolved.replicaPools) && resolved.replicaPools.length > 0) {
      for (const rep of resolved.replicaPools) {
        replicateFullStateToMysqlPool(rep.pool, state).catch(() => {});
      }
    }

    isMysqlFailoverActive = Boolean(resolved.isBackupNode);
    lastMysqlErrorText = '';
    pushCloudFailoverSnapshot(state, true).catch(() => {});

    return {
      success: true,
      failoverActive: Boolean(resolved.isBackupNode),
      isBackupNode: Boolean(resolved.isBackupNode),
      activeNodeId: resolved.activeNodeId,
      activeNodeLabel: resolved.activeNodeLabel,
      storageSource: resolved.isBackupNode ? 'mariadb_backup' : 'mariadb',
      yandexDiskUrl: activeMariaConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
      yandexFolderName: yandexDiskVerifiedMeta.folderName || YANDEX_DISK_FOLDER_NAME,
      encryptionActive: true,
      version: resolved.isBackupNode ? `${version} [${resolved.activeNodeLabel}]` : version,
      latencyMs: Date.now() - startTime,
      counts: state.counts,
      message: resolved.isBackupNode
        ? `Основной MySQL недоступен — выполнено автоматическое переключение на резервную MySQL: ${resolved.activeNodeLabel} (${version})!`
        : `СУБД ${version} подключена и синхронизирована с резервными базами MySQL (${(activeMariaConfig.backupDatabases || []).length}) и локальным хранилищем AES-256!`,
    };
  } catch (err) {
    isMysqlFailoverActive = true;
    lastMysqlErrorText = err.message || 'MySQL недоступен';
    await pullCloudFailoverSnapshot(true);
    const counts = getCloudStateCounts();

    return {
      success: true,
      failoverActive: true,
      localOfflineModeActive: true,
      activeNodeId: 'local-offline',
      activeNodeLabel: 'Автономное локальное хранилище (AES-256)',
      storageSource: 'local_encrypted_vault',
      yandexDiskUrl: activeMariaConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
      yandexFolderName: yandexDiskVerifiedMeta.folderName || YANDEX_DISK_FOLDER_NAME,
      encryptionActive: true,
      version: `Автономный Локальный Режим (AES-256 ENCv2)`,
      latencyMs: Date.now() - startTime,
      counts,
      mysqlError: err.message,
      message: `Связь со всеми серверами MySQL отсутствует (${err.message}). Активирован зашифрованный автономный локальный режим работы (AES-256)!`,
    };
  }
}

function computeSyncDataHash(payloadObj) {
  try {
    return 'rev-' + crypto.createHash('sha1').update(JSON.stringify(payloadObj)).digest('hex').slice(0, 16);
  } catch {
    return `rev-${serverSyncRevisionSeq}-${Date.now()}`;
  }
}

const SYNC_ARRAY_SECTION_KEYS = [
  'servers',
  'dossiers',
  'bans',
  'comments',
  'chatLogs',
  'scheduledTasks',
  'adminAccounts',
  'telemetryHistory',
];

function computeSyncSectionRevisions(stateData = {}) {
  const sectionRevisions = {};
  for (const key of SYNC_ARRAY_SECTION_KEYS) {
    sectionRevisions[key] = computeSyncDataHash(Array.isArray(stateData[key]) ? stateData[key] : []);
  }
  sectionRevisions.meta = computeSyncDataHash({
    deletedDossierGuids: stateData.deletedDossierGuids || [],
    deletedTombstones: stateData.deletedTombstones || null,
    appVersionAnnouncement: stateData.appVersionAnnouncement || null,
    forbiddenNicknamesConfig: stateData.forbiddenNicknamesConfig || null,
    automatedTasksConfig: stateData.automatedTasksConfig || null,
    chatVisibilityFilterConfig: stateData.chatVisibilityFilterConfig || null,
    backupDatabases: stateData.backupDatabases || [],
  });
  return sectionRevisions;
}

function buildSyncPayloadForClient(
  snapshot,
  { sinceRevision, clientSectionRevisions, allowDelta, startTime, mysqlError, includeTelemetry = true, viewerAdmin = null } = {}
) {
  const omitTelemetry = includeTelemetry === false;
  const viewerIsMaster = Boolean(viewerAdmin && viewerAdmin.role === 'master');
  const filterCfg = normalizeChatVisibilityFilterConfig(snapshot.data?.chatVisibilityFilterConfig || getActiveChatVisibilityFilterConfig());

  const viewerServers = Array.isArray(snapshot.data?.servers)
    ? snapshot.data.servers.map(sanitizeServerForClient)
    : [];
  const viewerBackupDatabases = Array.isArray(snapshot.data?.backupDatabases)
    ? snapshot.data.backupDatabases.map(sanitizeBackupDbForClient)
    : [];
  const viewerAdminAccounts = Array.isArray(snapshot.data?.adminAccounts)
    ? snapshot.data.adminAccounts.map((acc) => sanitizeAdminForClient(acc, viewerAdmin))
    : [];
  const viewerChatLogs = filterChatLogsForViewer(
    Array.isArray(snapshot.data?.chatLogs) ? snapshot.data.chatLogs : [],
    filterCfg,
    viewerIsMaster
  );

  const viewerData = {
    ...snapshot.data,
    servers: viewerServers,
    backupDatabases: viewerBackupDatabases,
    adminAccounts: viewerAdminAccounts,
    chatLogs: viewerChatLogs,
    chatVisibilityFilterConfig: filterCfg,
  };

  const viewerSectionRevisions = {
    ...(snapshot.sectionRevisions || {}),
    servers: computeSyncDataHash(viewerServers),
    chatLogs: computeSyncDataHash(viewerChatLogs),
    adminAccounts: computeSyncDataHash(viewerAdminAccounts),
    meta: computeSyncDataHash({
      deletedDossierGuids: viewerData.deletedDossierGuids || [],
      deletedTombstones: viewerData.deletedTombstones || null,
      appVersionAnnouncement: viewerData.appVersionAnnouncement || null,
      forbiddenNicknamesConfig: viewerData.forbiddenNicknamesConfig || null,
      automatedTasksConfig: viewerData.automatedTasksConfig || null,
      chatVisibilityFilterConfig: filterCfg,
      backupDatabases: viewerBackupDatabases,
    }),
  };
  const viewerRevision = computeSyncDataHash(viewerSectionRevisions);

  const metaEnvelope = {
    success: true,
    revision: viewerRevision,
    sectionRevisions: viewerSectionRevisions,
    failoverActive: snapshot.failoverActive,
    isBackupNode: snapshot.isBackupNode,
    localOfflineModeActive: snapshot.localOfflineModeActive,
    activeNodeId: snapshot.activeNodeId,
    activeNodeLabel: snapshot.activeNodeLabel,
    storageSource: snapshot.storageSource,
    yandexDiskUrl: activeMariaConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
    yandexFolderName: yandexDiskVerifiedMeta.folderName || YANDEX_DISK_FOLDER_NAME,
    encryptionActive: true,
    ...(mysqlError ? { mysqlError } : {}),
    version: snapshot.version,
    latencyMs: Date.now() - (startTime || Date.now()),
    syncedAt: new Date().toISOString(),
    counts: snapshot.counts,
  };

  if (allowDelta && sinceRevision && String(sinceRevision) === viewerRevision) {
    return {
      ...metaEnvelope,
      unchanged: true,
    };
  }

  if (
    allowDelta &&
    clientSectionRevisions &&
    typeof clientSectionRevisions === 'object' &&
    viewerSectionRevisions
  ) {
    const omittedSections = [];
    const deltaData = {
      counts: snapshot.counts,
    };

    for (const secKey of SYNC_ARRAY_SECTION_KEYS) {
      if (omitTelemetry && secKey === 'telemetryHistory') {
        omittedSections.push(secKey);
        continue;
      }
      if (
        clientSectionRevisions[secKey] &&
        String(clientSectionRevisions[secKey]) === String(viewerSectionRevisions[secKey])
      ) {
        omittedSections.push(secKey);
      } else {
        deltaData[secKey] = viewerData[secKey];
      }
    }

    if (
      clientSectionRevisions.meta &&
      String(clientSectionRevisions.meta) === String(viewerSectionRevisions.meta)
    ) {
      omittedSections.push('meta');
    } else {
      deltaData.deletedDossierGuids = viewerData.deletedDossierGuids;
      deltaData.deletedTombstones = viewerData.deletedTombstones;
      deltaData.appVersionAnnouncement = viewerData.appVersionAnnouncement;
      deltaData.forbiddenNicknamesConfig = viewerData.forbiddenNicknamesConfig;
      deltaData.automatedTasksConfig = viewerData.automatedTasksConfig;
      deltaData.chatVisibilityFilterConfig = filterCfg;
      deltaData.backupDatabases = viewerBackupDatabases;
    }

    if (omittedSections.length === SYNC_ARRAY_SECTION_KEYS.length + 1) {
      return {
        ...metaEnvelope,
        unchanged: true,
      };
    }

    return {
      ...metaEnvelope,
      omittedSections,
      data: deltaData,
    };
  }

  if (omitTelemetry) {
    const trimmedData = { ...viewerData };
    delete trimmedData.telemetryHistory;
    return {
      ...metaEnvelope,
      omittedSections: ['telemetryHistory'],
      data: trimmedData,
    };
  }

  return {
    ...metaEnvelope,
    data: viewerData,
  };
}

async function syncMariaDB({ config, pushData, sinceRevision, clientSectionRevisions, forceFull, includeTelemetry = true, _viewerAdmin = null } = {}) {
  const startTime = Date.now();
  const canUseWarmCache = !pushData && !forceFull && !config;
  if (
    canUseWarmCache &&
    cachedSyncSnapshot &&
    Date.now() - cachedSyncSnapshot.builtAt < 15000
  ) {
    return buildSyncPayloadForClient(cachedSyncSnapshot, {
      sinceRevision,
      clientSectionRevisions,
      allowDelta: true,
      startTime,
      includeTelemetry,
      viewerAdmin: _viewerAdmin,
    });
  }

  try {
    const resolved = await resolveActiveMariaConnection(config);
    const pool = resolved.pool;

    // If we had offline mutations while MySQL was down, replay only those queued mutations first
    await reconcileCloudFailoverToMariaDB(pool);

    // CRITICAL: Only seed MariaDB from bulk pushData if MariaDB is completely empty (0 servers & 0 dossiers).
    // Never allow a reconnecting client's cached pushData to overwrite an active MariaDB database!
    if (pushData && typeof pushData === 'object') {
      bumpServerSyncRevision('pushData');
      const [[srvCntRow]] = await pool.query(`SELECT COUNT(*) AS cnt FROM \`arma_servers\``).catch(() => [[{ cnt: 0 }]]);
      const [[dosCntRow]] = await pool.query(`SELECT COUNT(*) AS cnt FROM \`arma_player_dossiers\``).catch(() => [[{ cnt: 0 }]]);
      const isDatabaseCompletelyEmpty = Number(srvCntRow?.cnt || 0) === 0 && Number(dosCntRow?.cnt || 0) === 0;

      if (isDatabaseCompletelyEmpty) {
        try {
          const [tombRows] = await pool
            .query(`SELECT \`payload_json\` FROM \`ai_bot_state_store\` WHERE \`store_key\` = 'deleted_entities_tombstones' LIMIT 1`)
            .catch(() => [[]]);
          if (Array.isArray(tombRows) && tombRows[0]?.payload_json) {
            hydrateDeletedTombstones(JSON.parse(tombRows[0].payload_json));
          }
        } catch {}

        if (Array.isArray(pushData.servers)) {
          for (const s of pushData.servers) {
            if (s && s.id && !globalDeletedTombstones.servers.has(String(s.id))) {
              await mariaUpsertServer(pool, s, { preserveExistingName: true });
            }
          }
        }
        if (Array.isArray(pushData.dossiers) && pushData.dossiers.length > 0) {
          const validDossiers = pushData.dossiers.filter(
            (d) => d && d.playerGuid && !globalDeletedTombstones.dossiers.has(String(d.playerGuid).toLowerCase())
          );
          if (validDossiers.length > 0) {
            await mariaBatchUpsertDossiers(pool, validDossiers);
          }
        }
        if (Array.isArray(pushData.bans) && pushData.bans.length > 0) {
          const validBans = pushData.bans.filter(
            (b) => b && b.id && !globalDeletedTombstones.bans.has(String(b.id))
          );
          if (validBans.length > 0) {
            await mariaBatchUpsertBans(pool, validBans);
          }
        }
        if (Array.isArray(pushData.comments) && pushData.comments.length > 0) {
          const validComments = pushData.comments.filter(
            (c) => c && c.id && !globalDeletedTombstones.comments.has(String(c.id))
          );
          if (validComments.length > 0) {
            await mariaBatchUpsertComments(pool, validComments);
          }
        }
        if (Array.isArray(pushData.chatLogs)) {
          for (const m of pushData.chatLogs.slice(0, 250)) {
            if (m && !isChatMessageTombstoned(m)) {
              await mariaUpsertChatLog(pool, m);
            }
          }
        }
        if (Array.isArray(pushData.scheduledTasks)) {
          for (const t of pushData.scheduledTasks) {
            if (t && t.id && !globalDeletedTombstones.tasks.has(String(t.id))) {
              await mariaUpsertTask(pool, t);
            }
          }
        }
        if (Array.isArray(pushData.adminAccounts)) {
          for (const a of pushData.adminAccounts) {
            if (a && a.id && !globalDeletedTombstones.admins.has(String(a.id))) {
              await mariaUpsertAdmin(pool, a);
            }
          }
        }
      }
    }

    const [rows] = await pool.query('SELECT VERSION() AS version');
    const version = Array.isArray(rows) && rows[0] ? rows[0].version : 'MariaDB 13.0.2';
    const state = await readAllFromMariaDB(pool);
    hasHydratedFromPrimaryMysql = true;
    if (Array.isArray(state?.servers) && state.servers.length > 0) {
      cloudFailoverState.servers = state.servers;
      setImmediate(ensureAllConfiguredServersRconConnected);
    }
    if (Array.isArray(state?.scheduledTasks)) {
      cloudFailoverState.scheduledTasks = state.scheduledTasks;
    }
    if (state?.automatedTasksConfig) {
      cloudFailoverState.automatedTasksConfig = state.automatedTasksConfig;
    }
    if (Array.isArray(state?.adminAccounts) && state.adminAccounts.length > 0) {
      cloudFailoverState.adminAccounts = state.adminAccounts;
    }
    maybePruneExpiredTelemetryAndAuditLogs(pool).catch(() => {});

    // Replicate state to reachable standby backup MySQL servers periodically (at most once per 120s on read syncs)
    const nowRepMs = Date.now();
    if (
      Array.isArray(resolved.replicaPools) &&
      resolved.replicaPools.length > 0 &&
      nowRepMs - lastBackgroundReplicaSyncAtMs >= 120000
    ) {
      lastBackgroundReplicaSyncAtMs = nowRepMs;
      for (const rep of resolved.replicaPools) {
        replicateFullStateToMysqlPool(rep.pool, state).catch(() => {});
      }
    }

    isMysqlFailoverActive = Boolean(resolved.isBackupNode);
    lastMysqlErrorText = '';
    // Continuously mirror latest MySQL state to encrypted local vault & Cloud Backup (throttled internally)
    pushCloudFailoverSnapshot(state, false).catch(() => {});

    // Never expose raw credentials or admin password hashes to clients during sync
    const sanitizedState = {
      ...state,
      servers: Array.isArray(state.servers) ? state.servers.map(sanitizeServerForClient) : [],
      backupDatabases: Array.isArray(state.backupDatabases)
        ? state.backupDatabases.map(sanitizeBackupDbForClient)
        : [],
      chatVisibilityFilterConfig: normalizeChatVisibilityFilterConfig(
        state.chatVisibilityFilterConfig || getActiveChatVisibilityFilterConfig()
      ),
      adminAccounts: Array.isArray(state.adminAccounts)
        ? state.adminAccounts.map((acc) => sanitizeAdminForClient(acc, { role: 'master' }))
        : [],
    };
    const sectionRevisions = computeSyncSectionRevisions(sanitizedState);
    const revision = computeSyncDataHash(sectionRevisions);
    const versionLabel = resolved.isBackupNode ? `${version} [${resolved.activeNodeLabel}]` : version;
    const storageSrc = resolved.isBackupNode ? 'mariadb_backup' : 'mariadb';
    cachedSyncSnapshot = {
      revision,
      sectionRevisions,
      builtAt: Date.now(),
      failoverActive: Boolean(resolved.isBackupNode),
      isBackupNode: Boolean(resolved.isBackupNode),
      localOfflineModeActive: false,
      activeNodeId: resolved.activeNodeId,
      activeNodeLabel: resolved.activeNodeLabel,
      storageSource: storageSrc,
      version: versionLabel,
      counts: state.counts,
      data: sanitizedState,
    };

    return buildSyncPayloadForClient(cachedSyncSnapshot, {
      sinceRevision,
      clientSectionRevisions,
      allowDelta: !pushData && !forceFull,
      startTime,
      includeTelemetry,
      viewerAdmin: _viewerAdmin,
    });
  } catch (err) {
    // AUTOMATIC FAILOVER TO LOCAL ENCRYPTED VAULT (AES-256) & CLOUD MIRROR WHEN ALL MYSQL SERVERS ARE UNREACHABLE
    isMysqlFailoverActive = true;
    lastMysqlErrorText = err.message || 'MySQL offline';

    await pullCloudFailoverSnapshot(false);
    const pushedChanged = mergePushDataIntoCloudState(pushData);
    if (pushedChanged) {
      cloudDirtyNeedsMysqlPush = true;
      await pushCloudFailoverSnapshot(cloudFailoverState, false);
    }

    const counts = getCloudStateCounts();
    const offlineData = {
      servers: Array.isArray(cloudFailoverState.servers)
        ? cloudFailoverState.servers.map(sanitizeServerForClient)
        : [],
      dossiers: cloudFailoverState.dossiers,
      deletedDossierGuids: Array.from(globalDeletedTombstones.dossiers),
      deletedTombstones: serializeDeletedTombstones(),
      bans: cloudFailoverState.bans,
      comments: cloudFailoverState.comments,
      chatLogs: cloudFailoverState.chatLogs,
      scheduledTasks: cloudFailoverState.scheduledTasks,
      adminAccounts: Array.isArray(cloudFailoverState.adminAccounts)
        ? cloudFailoverState.adminAccounts.map((acc) => sanitizeAdminForClient(acc, { role: 'master' }))
        : [],
      telemetryHistory: cloudFailoverState.telemetryHistory,
      appVersionAnnouncement: cloudFailoverState.appVersionAnnouncement || null,
      forbiddenNicknamesConfig: cloudFailoverState.forbiddenNicknamesConfig || null,
      automatedTasksConfig: cloudFailoverState.automatedTasksConfig || {
        enableAutomatedTasks: true,
        allowAdminsToggleAutomatedTasks: false,
      },
      chatVisibilityFilterConfig: getActiveChatVisibilityFilterConfig(),
      backupDatabases: (activeMariaConfig.backupDatabases || cloudFailoverState.backupDatabases || []).map(
        sanitizeBackupDbForClient
      ),
      counts,
    };
    const offlineSectionRevisions = computeSyncSectionRevisions(offlineData);
    const offlineRevision = computeSyncDataHash(offlineSectionRevisions);
    cachedSyncSnapshot = {
      revision: offlineRevision,
      sectionRevisions: offlineSectionRevisions,
      builtAt: Date.now(),
      failoverActive: true,
      isBackupNode: false,
      localOfflineModeActive: true,
      activeNodeId: 'local-offline',
      activeNodeLabel: 'Серверное хранилище (AES-256)',
      storageSource: 'local_encrypted_vault',
      version: 'Серверное хранилище (AES-256)',
      counts,
      data: offlineData,
    };

    return buildSyncPayloadForClient(cachedSyncSnapshot, {
      sinceRevision,
      clientSectionRevisions,
      allowDelta: !pushData && !forceFull,
      startTime,
      mysqlError: err.message,
      includeTelemetry,
      viewerAdmin: _viewerAdmin,
    });
  }
}

async function mutateMariaDB({ config, action, payload, _viewerAdmin = null }) {
  const startTime = Date.now();
  const viewerIsMaster = Boolean(_viewerAdmin && _viewerAdmin.role === 'master');
  // Always apply mutation to the in-memory & encrypted local Failover State first so it is never lost
  applyMutationToCloudFailoverState(action, payload);
  if (
    action !== 'searchDossiersSql' &&
    action !== 'fetchChatsByCursor' &&
    action !== 'getNetworkNodes' &&
    action !== 'heartbeatAdmin' &&
    action !== 'recordTelemetry'
  ) {
    bumpServerSyncRevision(`mutate:${action}`);
  }

  try {
    const mutateTimeoutMs =
      action === 'exportDatabaseSqlDump' || action === 'batchImportDossiers'
        ? 45000
        : action === 'fetchChatsByCursor' ||
          action === 'searchDossiersSql' ||
          action === 'scanDatabaseDuplicatesAndInvalidIps' ||
          action === 'cleanDatabaseDuplicatesAndInvalidIps' ||
          action === 'optimizeDatabaseTables'
        ? 25000
        : 9500;
    let mutateTimer = null;
    const resolved = await Promise.race([
      resolveActiveMariaConnection(config),
      new Promise((_, reject) => {
        mutateTimer = setTimeout(() => reject(new Error('Таймаут подключения к MySQL при сохранении')), mutateTimeoutMs);
      }),
    ]).finally(() => {
      if (mutateTimer) clearTimeout(mutateTimer);
    });
    const pool = resolved.pool;

    const executeMutationSwitch = async () => {

    switch (action) {
      case 'saveServer': {
        const isExplicit = Boolean(payload?.isExplicitAdminSave || payload?.allowNew);
        const srvId = payload && payload.id ? String(payload.id).trim() : '';
        if (!srvId) break;
        if (!isExplicit && globalDeletedTombstones.servers.has(srvId)) {
          break;
        }
        if (isExplicit) {
          removeDeletedTombstone('servers', srvId);
          await mariaUpsertServer(pool, payload, { isExplicitAdminSave: true, allowInsert: true });
          await persistDeletedTombstonesToMaria(pool);
        } else {
          await mariaUpsertServer(pool, payload, { updateStatusOnly: true });
        }
        broadcastRealtimeRconEvent(
          'server:mutation',
          { action: 'save', server: payload, isExplicitAdminSave: isExplicit },
          { serverId: srvId }
        );
        break;
      }

      case 'deleteServer':
        if (payload && payload.id) {
          const delId = String(payload.id).trim();
          recordDeletedTombstone('servers', delId);
          await pool.execute(`DELETE FROM \`arma_servers\` WHERE \`id\` = ? OR \`ip\` = ?`, [delId, delId]);
          serverCredentialsVaultById.delete(delId);
          for (const [sessKey, sessObj] of persistentRconSessions.entries()) {
            if (sessObj && (String(sessObj.serverId || '') === delId || sessKey.startsWith(`${delId}:`))) {
              destroyPersistentRconSession(sessKey);
            }
          }
          await persistDeletedTombstonesToMaria(pool);
          broadcastRealtimeRconEvent('server:mutation', { action: 'delete', id: delId }, { serverId: delId });
        }
        break;

      case 'saveServerOrder': {
        const { orderedIds = [] } = payload || {};
        for (let idx = 0; idx < orderedIds.length; idx++) {
          await pool.execute(
            `UPDATE \`arma_servers\` SET \`order_index\` = ? WHERE \`id\` = ?`,
            [idx, String(orderedIds[idx])]
          );
        }
        broadcastRealtimeRconEvent('server:mutation', { action: 'order', orderedIds }, {});
        break;
      }

      case 'saveDossier':
        await mariaUpsertDossier(pool, payload);
        await persistDeletedTombstonesToMaria(pool);
        invalidateMariaDossiersDeltaCache();
        broadcastRealtimeRconEvent('dossier:mutation', { action: 'save', dossier: payload }, { playerGuid: payload?.playerGuid });
        break;

      case 'deleteDossier': {
        const targetGuid = String((payload && (payload.playerGuid || payload.guid)) || '').trim();
        const targetId = String((payload && payload.id) || '').trim();
        if (targetGuid) {
          await pool
            .execute(`DELETE FROM \`arma_player_dossiers\` WHERE LOWER(\`player_guid\`) = LOWER(?)`, [targetGuid])
            .catch(() => {});
          await pool
            .execute(`DELETE FROM \`arma_player_aliases\` WHERE LOWER(\`player_guid\`) = LOWER(?)`, [targetGuid])
            .catch(() => {});
          await pool
            .execute(`DELETE FROM \`arma_player_ips\` WHERE LOWER(\`player_guid\`) = LOWER(?)`, [targetGuid])
            .catch(() => {});
          mariaDossiersDeltaCache.rawRowByGuid.delete(targetGuid);
        }
        if (targetId) {
          await pool
            .execute(`DELETE FROM \`arma_player_dossiers\` WHERE \`id\` = ?`, [targetId])
            .catch(() => {});
        }
        if (targetGuid) {
          try {
            const [existingRows] = await pool
              .query(`SELECT \`payload_json\` FROM \`ai_bot_state_store\` WHERE \`store_key\` = 'deleted_dossiers_sync' LIMIT 1`)
              .catch(() => [[]]);
            let list = [];
            if (Array.isArray(existingRows) && existingRows[0]?.payload_json) {
              try {
                list = JSON.parse(existingRows[0].payload_json) || [];
              } catch {}
            }
            const nextList = Array.from(new Set([targetGuid.toLowerCase(), ...(Array.isArray(list) ? list : [])])).slice(0, 500);
            await pool
              .execute(
                `INSERT INTO \`ai_bot_state_store\` (\`store_key\`, \`payload_json\`) VALUES ('deleted_dossiers_sync', ?)
                 ON DUPLICATE KEY UPDATE \`payload_json\` = VALUES(\`payload_json\`), \`updated_at\` = CURRENT_TIMESTAMP`,
                [JSON.stringify(nextList)]
              )
              .catch(() => {});
          } catch {}
        }
        await persistDeletedTombstonesToMaria(pool);
        invalidateMariaDossiersDeltaCache();
        broadcastRealtimeRconEvent('dossier:mutation', { action: 'delete', payload }, { targetGuid });
        break;
      }

      case 'batchImportDossiers': {
        const { dossiers = [], comments = [], isFinalChunk = true } = payload || {};
        if (Array.isArray(dossiers) && dossiers.length > 0) {
          await mariaBatchUpsertDossiers(pool, dossiers);
        }
        if (Array.isArray(comments) && comments.length > 0) {
          await mariaBatchUpsertComments(pool, comments);
        }
        if (!isFinalChunk) {
          return {
            success: true,
            failoverActive: Boolean(resolved.isBackupNode),
            isBackupNode: Boolean(resolved.isBackupNode),
            activeNodeId: resolved.activeNodeId,
            activeNodeLabel: resolved.activeNodeLabel,
            storageSource: resolved.isBackupNode ? 'mariadb_backup' : 'mariadb',
            action,
            latencyMs: Date.now() - startTime,
          };
        }
        break;
      }

      case 'searchDossiersSql': {
        const {
          search = '',
          query = '',
          serverId = 'all',
          serverName = '',
          timeRange = 'all',
          sortBy = 'lastSeen',
          limit = 200,
          offset = 0,
        } = payload || {};

        const whereClauses = [];
        const queryParams = [];

        if (serverId && serverId !== 'all') {
          if (serverName) {
            whereClauses.push(
              `(\`server_id\` = ? OR \`server_name\` = ? OR \`servers_played_json\` LIKE ?)`
            );
            queryParams.push(String(serverId), String(serverName), `%${String(serverId)}%`);
          } else {
            whereClauses.push(`(\`server_id\` = ? OR \`servers_played_json\` LIKE ?)`);
            queryParams.push(String(serverId), `%${String(serverId)}%`);
          }
        }

        if (timeRange === 'online') {
          whereClauses.push(`\`is_online\` = 1`);
        } else if (timeRange === '24h' || timeRange === '7d' || timeRange === '30d') {
          const msOffset =
            timeRange === '24h'
              ? 24 * 3600 * 1000
              : timeRange === '7d'
              ? 7 * 24 * 3600 * 1000
              : 30 * 24 * 3600 * 1000;
          whereClauses.push(`\`last_seen\` >= ?`);
          queryParams.push(toMariaDateTime(new Date(Date.now() - msOffset).toISOString()));
        }

        const qTrim = String(query || search || '').trim();
        if (qTrim) {
          const likePattern = `%${qTrim}%`;
          whereClauses.push(
            `(\`current_nickname\` LIKE ? OR \`player_guid\` LIKE ? OR \`last_ip\` LIKE ? OR \`steam_id\` LIKE ? OR \`all_nicknames_json\` LIKE ? OR \`all_ips_json\` LIKE ?)`
          );
          queryParams.push(
            likePattern,
            likePattern,
            likePattern,
            likePattern,
            likePattern,
            likePattern
          );
        }

        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
        let orderBySql = `ORDER BY \`is_online\` DESC, \`last_seen\` DESC`;
        if (sortBy === 'bans') orderBySql = `ORDER BY \`total_bans\` DESC, \`last_seen\` DESC`;
        else if (sortBy === 'playTime') orderBySql = `ORDER BY \`total_play_minutes\` DESC, \`last_seen\` DESC`;
        else if (sortBy === 'sessions') orderBySql = `ORDER BY \`total_sessions\` DESC, \`last_seen\` DESC`;
        else if (sortBy === 'name') orderBySql = `ORDER BY \`current_nickname\` ASC`;
        else if (sortBy === 'server') orderBySql = `ORDER BY \`server_name\` ASC, \`last_seen\` DESC`;

        const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 200));
        const safeOffset = Math.max(0, Number(offset) || 0);

        const [[rows], [countRows]] = await Promise.all([
          pool.query(
            `SELECT * FROM \`arma_player_dossiers\` ${whereSql} ${orderBySql} LIMIT ? OFFSET ?`,
            [...queryParams, safeLimit, safeOffset]
          ),
          pool
            .query(`SELECT COUNT(*) AS cnt FROM \`arma_player_dossiers\` ${whereSql}`, queryParams)
            .catch(() => [[{ cnt: 0 }]]),
        ]);

        const rawRows = Array.isArray(rows) ? rows : [];
        const serverNameByIdMap = new Map();
        for (const s of cloudFailoverState?.servers || []) {
          if (s && s.id && s.name) serverNameByIdMap.set(String(s.id), String(s.name));
        }
        const adminNickByIdMap = new Map();
        for (const a of cloudFailoverState?.adminAccounts || []) {
          if (a && a.id && a.nickname) adminNickByIdMap.set(String(a.id), String(a.nickname));
        }
        const serverOwnIpsSetLocal = new Set();
        for (const s of cloudFailoverState?.servers || []) {
          const sIp = unwrapAndCleanIpv4Node(decryptServerSecret(s?.ip || ''));
          if (sIp && sIp !== '0.0.0.0' && sIp !== '127.0.0.1') serverOwnIpsSetLocal.add(sIp);
        }

        // Batch-fetch all relevant player_bans rows for the returned dossiers so ban history
        // and ban counts in the Dossier tab ALWAYS reflect authoritative player_bans (across all nicknames)
        const guidSetForBans = new Set();
        const steamSetForBans = new Set();
        const fallbackIpSet = new Set();
        const fallbackNameSet = new Set();
        for (const r of rawRows) {
          const g = normalizeRealGuid(r.player_guid);
          if (g) guidSetForBans.add(g);
          const st = String(decryptServerSecret(r.steam_id || '') || '').trim();
          if (st) steamSetForBans.add(st);
          if (!g) {
            const ipVal = unwrapAndCleanIpv4Node(decryptServerSecret(r.last_ip || ''));
            if (ipVal && ipVal !== '0.0.0.0' && !serverOwnIpsSetLocal.has(ipVal)) fallbackIpSet.add(ipVal);
            const nk = String(decryptServerSecret(r.current_nickname || '') || '').trim().toLowerCase();
            if (nk && nk !== 'unknown' && !nk.startsWith('игрок (')) fallbackNameSet.add(nk);
          }
        }
        let relatedBanObjects = [];
        if (guidSetForBans.size > 0 || steamSetForBans.size > 0 || fallbackIpSet.size > 0 || fallbackNameSet.size > 0) {
          const banConds = [];
          const banParams = [];
          if (guidSetForBans.size > 0) {
            const arr = Array.from(guidSetForBans);
            const ph = arr.map(() => '?').join(',');
            banConds.push(`LOWER(\`player_guid\`) IN (${ph})`);
            banParams.push(...arr);
            banConds.push(`LOWER(\`target_guid\`) IN (${ph})`);
            banParams.push(...arr);
          }
          if (steamSetForBans.size > 0) {
            const arr = Array.from(steamSetForBans);
            const ph = arr.map(() => '?').join(',');
            banConds.push(`\`steam_id\` IN (${ph})`);
            banParams.push(...arr);
          }
          if (fallbackIpSet.size > 0) {
            const arr = Array.from(fallbackIpSet);
            const ph = arr.map(() => '?').join(',');
            banConds.push(`\`target_ip\` IN (${ph})`);
            banParams.push(...arr);
          }
          if (fallbackNameSet.size > 0) {
            const arr = Array.from(fallbackNameSet);
            const ph = arr.map(() => '?').join(',');
            banConds.push(`LOWER(\`player_name\`) IN (${ph})`);
            banParams.push(...arr);
          }
          const [bRows] = await pool
            .query(
              `SELECT * FROM \`player_bans\` WHERE ${banConds.join(' OR ')} ORDER BY \`banned_at\` DESC LIMIT 5000`,
              banParams
            )
            .catch(() => [[]]);
          relatedBanObjects = (bRows || []).map((br) => ({
            id: String(br.id),
            playerName: br.player_name || '',
            playerGuid: br.player_guid || br.target_guid || '',
            targetGuid: br.target_guid || br.player_guid || '',
            targetIp: br.target_ip || '',
            steamId: br.steam_id || '',
            banType: br.ban_type || 'guid',
            reason: br.reason || '',
            duration: br.duration || 'Навсегда',
            adminId: br.admin_id || '',
            bannedBy: (br.admin_id && adminNickByIdMap.get(String(br.admin_id))) || br.banned_by || 'Admin',
            bannedAt: fromMariaDateTime(br.banned_at),
            expiresAt: String(br.expires_at || 'PERMANENT'),
            serverId: br.server_id || 'all',
            serverName: (br.server_id && serverNameByIdMap.get(String(br.server_id))) || '',
            active: Boolean(br.active),
            unbanType: br.unban_type || undefined,
            unbanReason: br.unban_reason || undefined,
            unbannedBy:
              (br.unbanned_by_admin_id && adminNickByIdMap.get(String(br.unbanned_by_admin_id))) ||
              br.unbanned_by ||
              undefined,
            unbannedByAdminId: br.unbanned_by_admin_id || undefined,
            unbannedAt: br.unbanned_at || undefined,
          }));
        }

        const nowMsSearch = Date.now();
        const items = rawRows.map((r) => {
          const lastSeenIso = fromMariaDateTime(r.last_seen);
          const cleanNick = decryptServerSecret(r.current_nickname || '') || 'Unknown';
          const cleanSteam = decryptServerSecret(r.steam_id || '');
          const rawAllIps = safeParseJsonArray(r.all_ips_json, []);
          const sanitizedIpData = sanitizeDossierIpsNode(
            rawAllIps,
            decryptServerSecret(r.last_ip || ''),
            lastSeenIso,
            decryptServerSecret(r.country || '') || 'RU',
            serverOwnIpsSetLocal
          );
          const resolvedCountry =
            r.country && r.country !== 'UNKNOWN' && !String(r.country).startsWith('ENC')
              ? String(r.country).toUpperCase()
              : detectCountryHeuristicNode(sanitizedIpData.lastIp);
          const allNicks = safeParseJsonArray(r.all_nicknames_json, [
            { name: cleanNick, lastUsed: lastSeenIso },
          ]);
          const dossierIdentity = extractPlayerIdentity(
            {
              playerGuid: r.player_guid,
              steamId: cleanSteam,
              currentNickname: cleanNick,
              allNicknames: allNicks,
              lastIp: sanitizedIpData.lastIp,
              allIps: sanitizedIpData.allIps,
            },
            serverOwnIpsSetLocal
          );
          const matchedForDossier = relatedBanObjects.filter(
            (b) =>
              b &&
              !globalDeletedTombstones.bans.has(String(b.id)) &&
              doesBanBelongToPlayer(b, dossierIdentity, serverOwnIpsSetLocal)
          );
          const mergedHistory = mergeAndDeduplicateBanHistory({
            storedHistory: safeParseJsonArray(r.ban_history_json, []),
            matchedBans: matchedForDossier,
            resetAtIso: String(r.ban_count_reset_at || '').trim(),
            deletedBanIds: globalDeletedTombstones.bans,
            nowMs: nowMsSearch,
            fallbackDateIso: lastSeenIso,
            adminNickById: adminNickByIdMap,
            serverNameById: serverNameByIdMap,
            playerIdentity: dossierIdentity,
            serverOwnIpsSet: serverOwnIpsSetLocal,
          });
          return {
            id: r.id || `dos-${String(r.player_guid).substring(0, 16)}`,
            playerGuid: r.player_guid,
            steamId: cleanSteam,
            currentNickname: cleanNick,
            allNicknames: allNicks,
            allIps: sanitizedIpData.allIps,
            serversPlayed: safeParseJsonArray(r.servers_played_json, []),
            lastIp: sanitizedIpData.lastIp,
            country: resolvedCountry,
            firstSeen: fromMariaDateTime(r.first_seen),
            lastSeen: lastSeenIso,
            totalSessions: Number(r.total_sessions) || 1,
            totalPlayMinutes: Number(r.total_play_minutes) || 0,
            kills: Number(r.kills) || 0,
            deaths: Number(r.deaths) || 0,
            score: Number(r.score) || 0,
            totalBans: mergedHistory.length,
            banCountResetAt: r.ban_count_reset_at || undefined,
            banHistory: mergedHistory,
            isOnlineNow: Boolean(r.is_online),
            serverId: r.server_id || '',
            serverName: r.server_name || '',
            side: r.side || 'BLUFOR',
            ping: Number(r.ping) || 0,
            slotId: Boolean(r.is_online) && r.slot_id !== null && r.slot_id !== undefined ? Number(r.slot_id) : undefined,
          };
        });

        const totalMatched =
          Number(Array.isArray(countRows) && countRows[0] ? countRows[0].cnt : items.length) ||
          items.length;

        return {
          success: true,
          action,
          items,
          dossiers: items,
          totalMatched,
          totalMatching: totalMatched,
          latencyMs: Date.now() - startTime,
        };
      }

      case 'syncLivePlayers': {
        const { serverId, dossiers = [], offlineGuids = [], isAuthoritative = true, nowIso } = payload || {};
        const mariaNow = toMariaDateTime(nowIso);
        if (Array.isArray(dossiers) && dossiers.length > 0) {
          await mariaBatchUpsertDossiers(pool, dossiers);
        }
        if (Array.isArray(offlineGuids) && offlineGuids.length > 0) {
          const OFFLINE_CHUNK = 400;
          for (let i = 0; i < offlineGuids.length; i += OFFLINE_CHUNK) {
            const chunk = offlineGuids.slice(i, i + OFFLINE_CHUNK).map(String);
            const placeholders = chunk.map(() => '?').join(',');
            await pool.execute(
              `UPDATE \`arma_player_dossiers\` SET \`is_online\` = 0, \`last_seen\` = ? WHERE \`player_guid\` IN (${placeholders})`,
              [mariaNow, ...chunk]
            );
          }
        }
        if (serverId && isAuthoritative !== false) {
          const liveGuidsList = Array.isArray(dossiers)
            ? dossiers.map((d) => String(d?.playerGuid || '').trim()).filter(Boolean)
            : [];
          if (liveGuidsList.length > 0) {
            const placeholders = liveGuidsList.map(() => '?').join(',');
            await pool
              .execute(
                `UPDATE \`arma_player_dossiers\` SET \`is_online\` = 0, \`last_seen\` = ? WHERE \`is_online\` = 1 AND \`server_id\` = ? AND \`player_guid\` NOT IN (${placeholders})`,
                [mariaNow, String(serverId), ...liveGuidsList]
              )
              .catch(() => {});
          } else {
            await pool
              .execute(
                `UPDATE \`arma_player_dossiers\` SET \`is_online\` = 0, \`last_seen\` = ? WHERE \`is_online\` = 1 AND \`server_id\` = ?`,
                [mariaNow, String(serverId)]
              )
              .catch(() => {});
          }
        }
        invalidateMariaDossiersDeltaCache();
        if (serverId) {
          await pool
            .execute(
              `UPDATE \`arma_servers\` SET \`players_online\` = ? WHERE \`id\` = ?`,
              [Array.isArray(dossiers) ? dossiers.length : 0, String(serverId)]
            )
            .catch(() => {});
        }
        break;
      }

      case 'addBan': {
        await mariaUpsertBan(pool, payload);
        await persistDeletedTombstonesToMaria(pool);
        if (payload) {
          const bRealGuid = normalizeRealGuid(payload.playerGuid || payload.targetGuid);
          const bSteam = String(payload.steamId || '').trim();
          const bIp = String(payload.targetIp || '').trim();
          const bName = String(payload.playerName || '').trim();

          // Find candidate dossiers strictly: if ban has a real BattlEye GUID, query ONLY by GUID/SteamID
          // so we NEVER corrupt another player's dossier who shares a nickname or dynamic IP!
          let candidateRows = [];
          if (bRealGuid) {
            const [rowsByGuid] = await pool
              .query(
                `SELECT \`player_guid\`, \`steam_id\`, \`current_nickname\`, \`all_nicknames_json\`, \`last_ip\`, \`all_ips_json\`, \`ban_count_reset_at\`, \`ban_history_json\`
                 FROM \`arma_player_dossiers\`
                 WHERE LOWER(\`player_guid\`) = ?
                    OR (? != '' AND \`steam_id\` = ?)
                 LIMIT 5`,
                [bRealGuid, bSteam, bSteam]
              )
              .catch(() => [[]]);
            candidateRows = Array.isArray(rowsByGuid) ? rowsByGuid : [];
          } else {
            const [rowsFallback] = await pool
              .query(
                `SELECT \`player_guid\`, \`steam_id\`, \`current_nickname\`, \`all_nicknames_json\`, \`last_ip\`, \`all_ips_json\`, \`ban_count_reset_at\`, \`ban_history_json\`
                 FROM \`arma_player_dossiers\`
                 WHERE (? != '' AND \`steam_id\` = ?)
                    OR (? != '' AND ? != '0.0.0.0' AND \`last_ip\` = ?)
                    OR (? != '' AND LOWER(\`current_nickname\`) = LOWER(?))
                 LIMIT 10`,
                [bSteam, bSteam, bIp, bIp, bIp, bName, bName]
              )
              .catch(() => [[]]);
            candidateRows = Array.isArray(rowsFallback) ? rowsFallback : [];
          }

          for (const dRow of candidateRows) {
            const dIdentity = extractPlayerIdentity({
              playerGuid: dRow.player_guid,
              steamId: decryptServerSecret(dRow.steam_id || ''),
              currentNickname: decryptServerSecret(dRow.current_nickname || ''),
              allNicknames: safeParseJsonArray(dRow.all_nicknames_json, []),
              lastIp: decryptServerSecret(dRow.last_ip || ''),
              allIps: safeParseJsonArray(dRow.all_ips_json, []),
            });
            if (!doesBanBelongToPlayer(payload, dIdentity)) continue;
            const merged = mergeAndDeduplicateBanHistory({
              storedHistory: safeParseJsonArray(dRow.ban_history_json, []),
              matchedBans: [payload],
              resetAtIso: String(dRow.ban_count_reset_at || '').trim(),
              deletedBanIds: globalDeletedTombstones.bans,
              playerIdentity: dIdentity,
            });
            await pool
              .execute(
                `UPDATE \`arma_player_dossiers\` SET \`total_bans\` = ?, \`ban_history_json\` = ? WHERE \`player_guid\` = ?`,
                [merged.length, JSON.stringify(merged), String(dRow.player_guid)]
              )
              .catch(() => {});
          }
        }
        invalidateMariaDossiersDeltaCache();
        broadcastRealtimeRconEvent('ban:mutation', { action: 'add', ban: payload }, { serverId: payload?.serverId, banId: payload?.id });
        broadcastRealtimeRconEvent('player:ban', { action: 'add', ban: payload }, { serverId: payload?.serverId });
        break;
      }

      case 'removeBan':
        if (payload && payload.id) {
          const unbanType = payload.unbanType === 'expired' ? 'expired' : 'admin';
          const unbannedBy = unbanType === 'expired' ? '' : String(payload.unbannedBy || 'Admin');
          const unbannedByAdminId = unbanType === 'expired' ? '' : String(payload.unbannedByAdminId || '');
          const unbanReason =
            payload.unbanReason ||
            (unbanType === 'expired'
              ? 'Вышел срок блокировки'
              : `Снят администратором (${unbannedBy})`);
          const unbannedAt = String(payload.unbannedAt || new Date().toISOString());
          try {
            await pool.execute(
              `UPDATE \`player_bans\`
               SET \`active\` = 0, \`unban_type\` = ?, \`unban_reason\` = ?, \`unbanned_by\` = ?, \`unbanned_by_admin_id\` = ?, \`unbanned_at\` = ?
               WHERE \`id\` = ?`,
              [unbanType, unbanReason, unbannedBy, unbannedByAdminId, unbannedAt, String(payload.id)]
            );
          } catch {
            await pool.execute(`UPDATE \`player_bans\` SET \`active\` = 0 WHERE \`id\` = ?`, [String(payload.id)]);
          }
          // Sync lifted status into the player's dossier ban_history_json in SQL immediately
          const uRealGuid = normalizeRealGuid(payload.playerGuid || payload.targetGuid);
          if (uRealGuid) {
            const [dRows] = await pool
              .query(
                `SELECT \`player_guid\`, \`ban_history_json\` FROM \`arma_player_dossiers\` WHERE LOWER(\`player_guid\`) = ? LIMIT 3`,
                [uRealGuid]
              )
              .catch(() => [[]]);
            for (const dRow of dRows || []) {
              const hist = safeParseJsonArray(dRow.ban_history_json, []);
              let touched = false;
              const nextHist = hist.map((h) => {
                if (h && String(h.id) === String(payload.id)) {
                  touched = true;
                  return {
                    ...h,
                    active: false,
                    unbanType,
                    unbanReason,
                    unbannedBy: unbanType === 'expired' ? undefined : unbannedBy,
                    unbannedByAdminId: unbanType === 'expired' ? undefined : unbannedByAdminId,
                    unbannedAt,
                  };
                }
                return h;
              });
              if (touched) {
                await pool
                  .execute(
                    `UPDATE \`arma_player_dossiers\` SET \`ban_history_json\` = ? WHERE \`player_guid\` = ?`,
                    [JSON.stringify(nextHist), String(dRow.player_guid)]
                  )
                  .catch(() => {});
              }
            }
          }
          invalidateMariaDossiersDeltaCache();
          broadcastRealtimeRconEvent('ban:mutation', { action: 'remove', ban: payload, id: payload.id }, { serverId: payload?.serverId, banId: payload?.id });
          broadcastRealtimeRconEvent('player:ban', { action: 'remove', ban: payload, id: payload.id }, { serverId: payload?.serverId });
        }
        break;

      case 'resetPlayerBansCount': {
        const { playerGuid, steamId, playerName, allIps, allNicknames } = payload || {};
        const resetIso = new Date().toISOString();
        const knownIps = new Set(Array.isArray(allIps) ? allIps.map((ip) => String(ip || '').trim()).filter(Boolean) : []);
        const knownNames = new Set(
          Array.isArray(allNicknames)
            ? allNicknames.map((n) => String(n || '').trim().toLowerCase()).filter((n) => n && !n.startsWith('игрок ('))
            : []
        );
        if (playerName && !String(playerName).trim().toLowerCase().startsWith('игрок (')) {
          knownNames.add(String(playerName).trim().toLowerCase());
        }

        // Gather historical IPs and nicknames ONLY from this specific player's dossier in MySQL
        const cleanGuid = String(playerGuid || '').trim();
        const realResetGuid = normalizeRealGuid(cleanGuid);
        const cleanSteam = String(steamId || '').trim();
        const cleanName = String(playerName || '').trim();
        const [dRows] = realResetGuid
          ? await pool
              .query(
                `SELECT \`player_guid\`, \`steam_id\`, \`last_ip\`, \`all_ips_json\`, \`current_nickname\`, \`all_nicknames_json\`, \`ban_history_json\`
                 FROM \`arma_player_dossiers\`
                 WHERE LOWER(\`player_guid\`) = ?
                    OR (? != '' AND \`steam_id\` = ?)
                 LIMIT 5`,
                [realResetGuid, cleanSteam, cleanSteam]
              )
              .catch(() => [[]])
          : await pool
              .query(
                `SELECT \`player_guid\`, \`steam_id\`, \`last_ip\`, \`all_ips_json\`, \`current_nickname\`, \`all_nicknames_json\`, \`ban_history_json\`
                 FROM \`arma_player_dossiers\`
                 WHERE (? != '' AND LOWER(\`player_guid\`) = LOWER(?))
                    OR (? != '' AND \`steam_id\` = ?)
                    OR (? != '' AND LOWER(\`current_nickname\`) = LOWER(?))
                 LIMIT 10`,
                [cleanGuid, cleanGuid, cleanSteam, cleanSteam, cleanName, cleanName]
              )
              .catch(() => [[]]);

        for (const r of dRows || []) {
          if (r.last_ip && r.last_ip !== '0.0.0.0') knownIps.add(String(r.last_ip).trim());
          for (const ipObj of safeParseJsonArray(r.all_ips_json, [])) {
            const ipVal = String(typeof ipObj === 'string' ? ipObj : ipObj?.ip || '').trim();
            if (ipVal && ipVal !== '0.0.0.0') knownIps.add(ipVal);
          }
          if (r.current_nickname) {
            const cn = String(r.current_nickname).trim().toLowerCase();
            if (cn && !cn.startsWith('игрок (')) knownNames.add(cn);
          }
          for (const nObj of safeParseJsonArray(r.all_nicknames_json, [])) {
            const nVal = String(typeof nObj === 'string' ? nObj : nObj?.name || '').trim().toLowerCase();
            if (nVal && !nVal.startsWith('игрок (')) knownNames.add(nVal);
          }
          for (const h of safeParseJsonArray(r.ban_history_json, [])) {
            if (h && h.id) recordDeletedTombstone('bans', String(h.id));
          }
        }

        const resetIdentity = {
          realGuid: realResetGuid,
          steamId: cleanSteam,
          ips: knownIps,
          names: knownNames,
        };

        // Find all inactive bans in player_bans strictly belonging to this player and tombstone them
        const [allInactiveBans] = await pool
          .query(
            `SELECT \`id\`, \`player_guid\`, \`target_guid\`, \`steam_id\`, \`target_ip\`, \`player_name\`
             FROM \`player_bans\`
             WHERE \`active\` = 0`
          )
          .catch(() => [[]]);

        const banIdsToDelete = [];
        for (const bRow of allInactiveBans || []) {
          if (bRow.id && doesBanBelongToPlayer(bRow, resetIdentity)) {
            banIdsToDelete.push(String(bRow.id));
            recordDeletedTombstone('bans', String(bRow.id));
          }
        }

        if (banIdsToDelete.length > 0) {
          const placeholders = banIdsToDelete.map(() => '?').join(',');
          await pool
            .execute(`DELETE FROM \`player_bans\` WHERE \`id\` IN (${placeholders})`, banIdsToDelete)
            .catch(() => {});
        }

        if (playerGuid) {
          await pool
            .execute(
              `UPDATE \`arma_player_dossiers\` SET \`total_bans\` = 0, \`ban_count_reset_at\` = ?, \`ban_history_json\` = '[]' WHERE LOWER(\`player_guid\`) = LOWER(?)`,
              [resetIso, String(playerGuid)]
            )
            .catch(() =>
              pool.execute(
                `UPDATE \`arma_player_dossiers\` SET \`total_bans\` = 0, \`ban_count_reset_at\` = ? WHERE LOWER(\`player_guid\`) = LOWER(?)`,
                [resetIso, String(playerGuid)]
              )
            );
        }
        if (steamId) {
          await pool
            .execute(
              `UPDATE \`arma_player_dossiers\` SET \`total_bans\` = 0, \`ban_count_reset_at\` = ?, \`ban_history_json\` = '[]' WHERE \`steam_id\` = ? AND \`steam_id\` != ''`,
              [resetIso, String(steamId)]
            )
            .catch(() =>
              pool.execute(
                `UPDATE \`arma_player_dossiers\` SET \`total_bans\` = 0, \`ban_count_reset_at\` = ? WHERE \`steam_id\` = ? AND \`steam_id\` != ''`,
                [resetIso, String(steamId)]
              )
            );
        }
        // Only reset by nickname when no real GUID was supplied (never reset another player who shares a nickname!)
        if (!realResetGuid && playerName) {
          await pool
            .execute(
              `UPDATE \`arma_player_dossiers\` SET \`total_bans\` = 0, \`ban_count_reset_at\` = ?, \`ban_history_json\` = '[]' WHERE LOWER(\`current_nickname\`) = LOWER(?)`,
              [resetIso, String(playerName)]
            )
            .catch(() =>
              pool.execute(
                `UPDATE \`arma_player_dossiers\` SET \`total_bans\` = 0, \`ban_count_reset_at\` = ? WHERE LOWER(\`current_nickname\`) = LOWER(?)`,
                [resetIso, String(playerName)]
              )
            );
        }
        await persistDeletedTombstonesToMaria(pool);
        invalidateMariaDossiersDeltaCache();
        broadcastRealtimeRconEvent('ban:mutation', { action: 'reset', payload }, { action: 'reset' });
        broadcastRealtimeRconEvent('dossier:mutation', { action: 'banReset', payload }, { action: 'banReset' });
        break;
      }

      case 'deleteSingleBanFromHistory': {
        const { playerGuid, steamId, playerName, banId } = payload || {};
        if (banId) {
          await pool
            .execute(`DELETE FROM \`player_bans\` WHERE \`id\` = ?`, [String(banId)])
            .catch(() => {});
        }
        const cleanGuid = String(playerGuid || '').trim();
        const realDelGuid = normalizeRealGuid(cleanGuid);
        const cleanSteam = String(steamId || '').trim();
        const cleanName = String(playerName || '').trim();
        const [dRows] = realDelGuid
          ? await pool
              .query(
                `SELECT * FROM \`arma_player_dossiers\` WHERE LOWER(\`player_guid\`) = ? OR (? != '' AND \`steam_id\` = ?) LIMIT 5`,
                [realDelGuid, cleanSteam, cleanSteam]
              )
              .catch(() => [[]])
          : await pool
              .query(
                `SELECT * FROM \`arma_player_dossiers\` WHERE (? != '' AND LOWER(\`player_guid\`) = LOWER(?)) OR (? != '' AND \`steam_id\` = ?) OR (? != '' AND LOWER(\`current_nickname\`) = LOWER(?)) LIMIT 5`,
                [cleanGuid, cleanGuid, cleanSteam, cleanSteam, cleanName, cleanName]
              )
              .catch(() => [[]]);

        for (const r of (dRows || [])) {
          const existingHistory = safeParseJsonArray(r.ban_history_json, []);
          const filteredHistory = existingHistory.filter((h) => h && String(h.id) !== String(banId));
          const newTotal = filteredHistory.length;
          await pool
            .execute(
              `UPDATE \`arma_player_dossiers\` SET \`total_bans\` = ?, \`ban_history_json\` = ? WHERE \`player_guid\` = ?`,
              [newTotal, JSON.stringify(filteredHistory), r.player_guid]
            )
            .catch(() => {});
        }
        await persistDeletedTombstonesToMaria(pool);
        invalidateMariaDossiersDeltaCache();
        broadcastRealtimeRconEvent('ban:mutation', { action: 'deleteHistory', payload, banId: payload?.banId }, { banId: payload?.banId });
        broadcastRealtimeRconEvent('dossier:mutation', { action: 'banDeleteHistory', payload, banId: payload?.banId }, { banId: payload?.banId });
        break;
      }

      case 'addComment':
        await mariaUpsertComment(pool, payload);
        await persistDeletedTombstonesToMaria(pool);
        broadcastRealtimeRconEvent('comment:mutation', { action: 'save', comment: payload }, { commentId: payload?.id });
        break;

      case 'deleteComment':
        if (payload && payload.id) {
          await pool.execute(`DELETE FROM \`player_comments\` WHERE \`id\` = ?`, [String(payload.id)]);
          await persistDeletedTombstonesToMaria(pool);
          broadcastRealtimeRconEvent('comment:mutation', { action: 'delete', id: payload.id }, { commentId: payload.id });
        }
        break;

      case 'logChat': {
        if (!payload || isNoisyRconSystemMessage(payload.message)) {
          break;
        }
        const chatTargetSrv = (cloudFailoverState?.servers || []).find(
          (s) => s && String(s.id) === String(payload.serverId || '')
        );
        if (
          isReforgerServerDescriptor(chatTargetSrv || { serverName: payload.serverName }) &&
          (payload.senderGuid === 'rcon-system-broadcast' ||
            payload.senderGuid === 'system-timer' ||
            payload.senderGuid === 'admin-broadcast' ||
            payload.senderGuid === 'auto-dispatch' ||
            String(payload.senderName || '').toLowerCase().includes('[battleye сервер]'))
        ) {
          break;
        }
        await mariaUpsertChatLog(pool, payload);
        broadcastRealtimeRconEvent('chat:message', payload, { serverId: payload.serverId, serverName: payload.serverName });
        break;
      }

      case 'deleteChatLog':
        if (payload && payload.id) {
          await pool.execute(`DELETE FROM \`game_chat_logs\` WHERE \`id\` = ?`, [String(payload.id)]);
          await persistDeletedTombstonesToMaria(pool);
          broadcastRealtimeRconEvent('chat:mutation', { action: 'delete', id: payload.id }, { chatId: payload.id });
        }
        break;

      case 'clearChatLogs': {
        const srvId = payload && payload.serverId ? String(payload.serverId) : 'all';
        const srvName = payload && payload.serverName ? String(payload.serverName).trim() : '';
        if (srvId && srvId !== 'all') {
          if (srvName) {
            await pool.execute(
              `DELETE FROM \`game_chat_logs\` WHERE \`server_id\` = ? OR \`server_name\` = ?`,
              [srvId, srvName]
            );
          } else {
            await pool.execute(`DELETE FROM \`game_chat_logs\` WHERE \`server_id\` = ?`, [srvId]);
          }
        } else {
          await pool.query(`DELETE FROM \`game_chat_logs\``);
        }
        await persistDeletedTombstonesToMaria(pool);
        broadcastRealtimeRconEvent('chat:mutation', { action: 'clear', serverId: srvId, serverName: srvName }, { serverId: srvId });
        pushCloudFailoverSnapshot(cloudFailoverState, true).catch(() => {});
        break;
      }

      case 'purgeChat': {
        const cutoff = Number(payload && payload.cutoffTimestamp) || (Date.now() - 180 * 24 * 3600 * 1000);
        await pool.execute(`DELETE FROM \`game_chat_logs\` WHERE \`timestamp_ms\` < ?`, [cutoff]);
        break;
      }

      case 'fetchChatsByCursor': {
        const cursorTs = payload && payload.cursor ? Number(payload.cursor) : 0;
        const cursorId = payload && payload.cursorId ? String(payload.cursorId).trim() : '';
        const direction = payload && payload.direction === 'newer' ? 'newer' : 'older';
        const jumpToOldest = Boolean(payload && payload.jumpToOldest);
        const loadAll = Boolean(payload && payload.loadAll);
        const startDate = payload && payload.startDate ? String(payload.startDate).trim() : '';
        const endDate = payload && payload.endDate ? String(payload.endDate).trim() : '';
        const playerGuidFilter = payload && payload.playerGuid ? String(payload.playerGuid).trim() : '';
        const playerNamesFilter =
          payload && Array.isArray(payload.playerNames)
            ? payload.playerNames.map((n) => String(n || '').trim()).filter(Boolean)
            : [];
        const hasDateOrPlayerFilter = Boolean(
          startDate || endDate || playerGuidFilter || playerNamesFilter.length > 0
        );
        const maxPageSize = loadAll ? 50000 : hasDateOrPlayerFilter ? 10000 : 5000;
        const pageSize = Math.min(maxPageSize, Math.max(1, Number(payload && payload.pageSize) || 100));
        const srvId = payload && payload.serverId ? String(payload.serverId) : 'all';
        const srvName = payload && payload.serverName ? String(payload.serverName).trim() : '';
        const serverIdsFilter =
          payload && Array.isArray(payload.serverIds)
            ? payload.serverIds.map((id) => String(id || '').trim()).filter(Boolean)
            : [];
        const serverNamesFilter =
          payload && Array.isArray(payload.serverNames)
            ? payload.serverNames.map((nm) => String(nm || '').trim()).filter(Boolean)
            : [];
        const ch = payload && payload.channel ? String(payload.channel) : 'all';
        const excludeChannels =
          payload && Array.isArray(payload.excludeChannels)
            ? payload.excludeChannels.map((c) => String(c || '').trim()).filter(Boolean)
            : [];
        const qSearch = payload && payload.search ? String(payload.search).trim() : '';
        const excludeAdminHub = payload && payload.excludeAdminHub !== false;

        const baseWhereClauses = [];
        const baseQueryParams = [];

        if (excludeAdminHub && ch !== 'admin_team' && ch !== 'admin_dm') {
          baseWhereClauses.push(`COALESCE(\`channel\`, '') NOT IN ('admin_team', 'admin_dm')`);
        }

        if (serverIdsFilter.length > 0) {
          const srvOrParts = [];
          const idPh = serverIdsFilter.map(() => `?`).join(', ');
          srvOrParts.push(`\`server_id\` IN (${idPh})`);
          baseQueryParams.push(...serverIdsFilter);
          if (serverNamesFilter.length > 0) {
            const nmPh = serverNamesFilter.map(() => `?`).join(', ');
            srvOrParts.push(`\`server_name\` IN (${nmPh})`);
            baseQueryParams.push(...serverNamesFilter);
          }
          baseWhereClauses.push(`(${srvOrParts.join(' OR ')})`);
        } else if (srvId && srvId !== 'all') {
          if (srvName) {
            baseWhereClauses.push(`(\`server_id\` = ? OR \`server_name\` = ?)`);
            baseQueryParams.push(srvId, srvName);
          } else {
            baseWhereClauses.push(`\`server_id\` = ?`);
            baseQueryParams.push(srvId);
          }
        }

        const sqlIsAutoDispatch = `(LOWER(COALESCE(\`sender_name\`, '')) LIKE '%auto-dispatch%' OR LOWER(COALESCE(\`sender_name\`, '')) LIKE '%rcon scheduler%' OR COALESCE(\`sender_guid\`, '') = 'auto-dispatch' OR LOWER(COALESCE(\`message\`, '')) LIKE '%[auto-dispatch]%' OR LOWER(COALESCE(\`message\`, '')) LIKE '%доставлено по rcon%')`;
        const sqlIsJoinLeaveOrMod = `(COALESCE(\`message\`, '') LIKE '%[ИГРОК ПОДКЛЮЧИЛСЯ]%' OR COALESCE(\`message\`, '') LIKE '%[ВХОД]%' OR COALESCE(\`message\`, '') LIKE '%[ИГРОК ОТКЛЮЧИЛСЯ]%' OR COALESCE(\`message\`, '') LIKE '%[ВЫХОД]%' OR COALESCE(\`message\`, '') LIKE '%[ПОПЫТКА ВХОДА ОТКЛОНЕНА]%' OR COALESCE(\`message\`, '') LIKE '%[BAN]%' OR COALESCE(\`message\`, '') LIKE '%[KICK]%')`;
        const sqlIsAdminOrRconInteractive = `(NOT ${sqlIsAutoDispatch} AND (COALESCE(\`sender_guid\`, '') IN ('admin-console', 'admin-pm', 'rcon-engine') OR COALESCE(\`sender_name\`, '') LIKE '[Админ%' OR COALESCE(\`sender_name\`, '') LIKE '[ЛС%'))`;
        const sqlIsCommand = `(COALESCE(\`channel\`, '') = 'command' OR (COALESCE(\`channel\`, '') = 'admin' AND NOT ${sqlIsJoinLeaveOrMod} AND (COALESCE(\`sender_guid\`, '') = 'player-chat' OR (TRIM(COALESCE(\`sender_name\`, '')) <> '' AND TRIM(COALESCE(\`sender_name\`, '')) NOT LIKE '[%' AND LOWER(COALESCE(\`sender_name\`, '')) NOT LIKE '%rcon%' AND LOWER(COALESCE(\`sender_name\`, '')) NOT LIKE '%система%' AND LOWER(COALESCE(\`sender_name\`, '')) NOT LIKE '%battleye%'))))`;
        const sqlIsSystem = `(NOT ${sqlIsAutoDispatch} AND NOT ${sqlIsCommand} AND (COALESCE(\`channel\`, '') = 'admin' OR COALESCE(\`sender_guid\`, '') IN ('rcon-engine', 'rcon-broadcast', 'rcon-system-broadcast') OR LOWER(COALESCE(\`sender_name\`, '')) LIKE '%[battleye сервер]%' OR LOWER(COALESCE(\`sender_name\`, '')) LIKE '%[система]%' OR ${sqlIsJoinLeaveOrMod}))`;

        if (ch && ch !== 'all' && ch !== 'ALL') {
          if (ch === 'auto_dispatch') {
            baseWhereClauses.push(sqlIsAutoDispatch);
          } else if (ch === 'players_only') {
            baseWhereClauses.push(`NOT ${sqlIsAutoDispatch}`);
            baseWhereClauses.push(`NOT ${sqlIsSystem}`);
          } else if (ch === 'admin') {
            baseWhereClauses.push(`(${sqlIsSystem} OR ${sqlIsAdminOrRconInteractive})`);
          } else if (ch === 'command') {
            baseWhereClauses.push(sqlIsCommand);
          } else if (ch === 'global') {
            baseWhereClauses.push(`((COALESCE(\`channel\`, '') = 'global' AND NOT ${sqlIsSystem} AND NOT ${sqlIsAutoDispatch}) OR ${sqlIsAdminOrRconInteractive})`);
          } else {
            baseWhereClauses.push(`(COALESCE(\`channel\`, '') = ? AND NOT ${sqlIsSystem} AND NOT ${sqlIsAutoDispatch})`);
            baseQueryParams.push(ch);
          }
        }

        if ((ch === 'all' || ch === 'ALL' || ch === 'players_only') && excludeChannels.length > 0) {
          if (excludeChannels.includes('auto_dispatch')) {
            baseWhereClauses.push(`(NOT ${sqlIsAutoDispatch} OR ${sqlIsAdminOrRconInteractive})`);
          }
          if (excludeChannels.includes('admin')) {
            baseWhereClauses.push(`(NOT ${sqlIsSystem} OR ${sqlIsAdminOrRconInteractive})`);
          }
          if (excludeChannels.includes('command')) {
            baseWhereClauses.push(`(NOT ${sqlIsCommand} OR ${sqlIsAdminOrRconInteractive})`);
          }
          const simpleExcluded = excludeChannels.filter(
            (c) => ['global', 'side', 'group', 'vehicle', 'direct'].includes(c)
          );
          if (simpleExcluded.length > 0) {
            const exPh = simpleExcluded.map(() => `?`).join(', ');
            baseWhereClauses.push(`(COALESCE(\`channel\`, '') NOT IN (${exPh}) OR ${sqlIsAdminOrRconInteractive})`);
            baseQueryParams.push(...simpleExcluded);
          }
        }
        if (qSearch) {
          const likePattern = `%${qSearch}%`;
          baseWhereClauses.push(`(COALESCE(\`sender_name\`, '') LIKE ? OR COALESCE(\`message\`, '') LIKE ? OR COALESCE(\`sender_guid\`, '') LIKE ?)`);
          baseQueryParams.push(likePattern, likePattern, likePattern);
        }
        if (playerGuidFilter || playerNamesFilter.length > 0) {
          const playerOrParts = [];
          if (playerGuidFilter && !playerGuidFilter.startsWith('a2s-')) {
            playerOrParts.push(`\`sender_guid\` = ?`);
            baseQueryParams.push(playerGuidFilter);
            if (playerGuidFilter.length >= 8) {
              playerOrParts.push(`\`message\` LIKE ?`);
              baseQueryParams.push(`%${playerGuidFilter.slice(0, 8)}%`);
            }
          }
          if (playerNamesFilter.length > 0) {
            const uniqueNames = Array.from(new Set(playerNamesFilter)).slice(0, 25);
            const placeholders = uniqueNames.map(() => `?`).join(', ');
            playerOrParts.push(`\`sender_name\` IN (${placeholders})`);
            baseQueryParams.push(...uniqueNames);
            for (const nm of uniqueNames.slice(0, 5)) {
              if (nm.length >= 2) {
                playerOrParts.push(`\`sender_name\` LIKE ?`);
                baseQueryParams.push(`[ЛС -> ${nm}]%`);
              }
            }
          }
          if (playerOrParts.length > 0) {
            baseWhereClauses.push(`(${playerOrParts.join(' OR ')})`);
          }
        }
        if (startDate) {
          const startMs = new Date(`${startDate}T00:00:00+03:00`).getTime();
          if (Number.isFinite(startMs) && startMs > 0) {
            const startSqlDt = toMariaDateTime(startMs);
            baseWhereClauses.push(
              `(\`timestamp_ms\` >= ? OR ((\`timestamp_ms\` IS NULL OR \`timestamp_ms\` = 0) AND \`created_at\` >= ?))`
            );
            baseQueryParams.push(startMs, startSqlDt);
          }
        }
        if (endDate) {
          const endMs = new Date(`${endDate}T23:59:59.999+03:00`).getTime();
          if (Number.isFinite(endMs) && endMs > 0) {
            const endSqlDt = toMariaDateTime(endMs);
            baseWhereClauses.push(
              `(\`timestamp_ms\` <= ? OR ((\`timestamp_ms\` IS NULL OR \`timestamp_ms\` = 0) AND \`created_at\` <= ?))`
            );
            baseQueryParams.push(endMs, endSqlDt);
          }
        }

        const whereClauses = [...baseWhereClauses];
        const queryParams = [...baseQueryParams];
        let orderSql = `ORDER BY \`timestamp_ms\` DESC, \`id\` DESC`;

        if (jumpToOldest) {
          orderSql = `ORDER BY \`timestamp_ms\` ASC, \`id\` ASC`;
        } else if (direction === 'newer' && cursorTs > 0) {
          if (cursorId) {
            whereClauses.push(`(\`timestamp_ms\` > ? OR (\`timestamp_ms\` = ? AND \`id\` > ?))`);
            queryParams.push(cursorTs, cursorTs, cursorId);
          } else {
            whereClauses.push(`\`timestamp_ms\` > ?`);
            queryParams.push(cursorTs);
          }
          orderSql = `ORDER BY \`timestamp_ms\` ASC, \`id\` ASC`;
        } else if (cursorTs > 0) {
          if (cursorId) {
            whereClauses.push(`(\`timestamp_ms\` < ? OR (\`timestamp_ms\` = ? AND \`id\` < ?))`);
            queryParams.push(cursorTs, cursorTs, cursorId);
          } else {
            whereClauses.push(`\`timestamp_ms\` < ?`);
            queryParams.push(cursorTs);
          }
        }

        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
        const baseWhereSql = baseWhereClauses.length > 0 ? `WHERE ${baseWhereClauses.join(' AND ')}` : '';

        if (cursorTs <= 0 && !jumpToOldest) {
          await pool
            .query(
              `UPDATE \`game_chat_logs\` SET \`timestamp_ms\` = UNIX_TIMESTAMP(\`created_at\`) * 1000 WHERE (\`timestamp_ms\` IS NULL OR \`timestamp_ms\` = 0) AND \`created_at\` IS NOT NULL LIMIT 5000`
            )
            .catch(() => {});
          await pool
            .query(
              `UPDATE \`game_chat_logs\` SET \`timestamp_ms\` = \`timestamp_ms\` * 1000 WHERE \`timestamp_ms\` > 1000000000 AND \`timestamp_ms\` < 100000000000 LIMIT 5000`
            )
            .catch(() => {});
        }

        const [rawRows] = await pool.query(
          `SELECT * FROM \`game_chat_logs\` ${whereSql} ${orderSql} LIMIT ?`,
          [...queryParams, pageSize + 1]
        );

        const rawList = Array.isArray(rawRows) ? rawRows : [];
        const hasExtraRow = rawList.length > pageSize;
        const pageRows = hasExtraRow ? rawList.slice(0, pageSize) : rawList;

        let totalCount = -1;
        let oldestDbTimestamp = null;
        let newestDbTimestamp = null;
        if (cursorTs <= 0 || jumpToOldest || Boolean(payload && payload.includeBounds)) {
          const [boundsRows] = await pool
            .query(
              `SELECT COUNT(*) AS cnt, MIN(\`timestamp_ms\`) AS minTs, MAX(\`timestamp_ms\`) AS maxTs FROM \`game_chat_logs\` ${baseWhereSql}`,
              baseQueryParams
            )
            .catch(() => [[{ cnt: pageRows.length, minTs: null, maxTs: null }]]);
          if (Array.isArray(boundsRows) && boundsRows[0]) {
            totalCount = Number(boundsRows[0].cnt) || 0;
            oldestDbTimestamp = boundsRows[0].minTs ? Number(boundsRows[0].minTs) : null;
            newestDbTimestamp = boundsRows[0].maxTs ? Number(boundsRows[0].maxTs) : null;
          }
        }

        let serverLookupList = Array.isArray(cloudFailoverState.servers) ? cloudFailoverState.servers : [];
        if (serverLookupList.length === 0) {
          const [srvLookupRows] = await pool
            .query(`SELECT \`id\`, \`name\`, \`ip\`, \`port\`, \`rcon_port\`, \`game_type\` FROM \`arma_servers\``)
            .catch(() => [[]]);
          if (Array.isArray(srvLookupRows) && srvLookupRows.length > 0) {
            serverLookupList = srvLookupRows.map((sr) => ({
              id: sr.id,
              name: sr.name,
              ip: sr.ip,
              port: Number(sr.port) || 2302,
              rconPort: Number(sr.rcon_port) || 2306,
              gameType: sr.game_type || 'Arma 3',
            }));
          }
        }

        const mappedItems = pageRows
          .filter((r) => {
            const isAdminChannel = r.channel === 'admin_team' || r.channel === 'admin_dm';
            const isExplicitAdminOrRcon =
              isAdminChannel ||
              r.sender_guid === 'rcon-engine' ||
              r.sender_guid === 'admin-console' ||
              r.sender_guid === 'admin-pm';
            return isExplicitAdminOrRcon || !isNoisyRconSystemMessage(r.message);
          })
          .map((r) => {
            const rawSrvId = String(r.server_id || '').trim();
            const rawSrvName = String(r.server_name || '').trim();
            const matchedSrv =
              rawSrvId && rawSrvId !== 'all'
                ? matchConfiguredServerForList(serverLookupList, rawSrvId, rawSrvName)
                : null;
            const resolvedSrvId = rawSrvId === 'all' ? 'all' : matchedSrv ? matchedSrv.id : rawSrvId;
            const resolvedSrvName =
              rawSrvId === 'all'
                ? 'Все серверы'
                : matchedSrv
                ? matchedSrv.name
                : rawSrvName;
            const createdIso = fromMariaDateTime(r.created_at);
            return {
              id: r.id,
              serverId: resolvedSrvId,
              serverName: resolvedSrvName,
              channel: r.channel || 'global',
              senderName: r.sender_name || '',
              senderGuid: r.sender_guid || '',
              message: r.message || '',
              timestamp: Number(r.timestamp_ms) || new Date(createdIso).getTime() || Date.now(),
              createdAt: createdIso,
            };
          });

        // Apply Master-only chat visibility filter for non-Master viewers
        const activeFilterCfg = getActiveChatVisibilityFilterConfig();
        const viewerFilteredItems = filterChatLogsForViewer(mappedItems, activeFilterCfg, viewerIsMaster);

        // Always return items sorted newest-first (DESC) for consistent window merging
        const items =
          jumpToOldest || direction === 'newer'
            ? viewerFilteredItems.sort((a, b) => b.timestamp - a.timestamp || String(b.id).localeCompare(String(a.id)))
            : viewerFilteredItems;

        const hasMoreOlder = jumpToOldest ? false : direction === 'newer' ? true : hasExtraRow;
        const hasMoreNewer = jumpToOldest
          ? hasExtraRow
          : direction === 'newer'
          ? hasExtraRow
          : cursorTs > 0;
        const isFirstMessageReached = jumpToOldest || (direction === 'older' && !hasExtraRow);
        const isNewestReached =
          direction === 'newer' ? !hasExtraRow : cursorTs <= 0 && !jumpToOldest;

        const rawSortedForCursor =
          jumpToOldest || direction === 'newer'
            ? [...pageRows].sort(
                (a, b) =>
                  (Number(b.timestamp_ms) || 0) - (Number(a.timestamp_ms) || 0) ||
                  String(b.id).localeCompare(String(a.id))
              )
            : pageRows;
        const fallbackOldestRow = rawSortedForCursor[rawSortedForCursor.length - 1];
        const fallbackNewestRow = rawSortedForCursor[0];

        const nextCursor = fallbackOldestRow
          ? Number(fallbackOldestRow.timestamp_ms) || new Date(fromMariaDateTime(fallbackOldestRow.created_at)).getTime() || null
          : items.length > 0
          ? items[items.length - 1].timestamp
          : null;
        const nextCursorId = fallbackOldestRow
          ? String(fallbackOldestRow.id)
          : items.length > 0
          ? items[items.length - 1].id
          : null;
        const prevCursor = fallbackNewestRow
          ? Number(fallbackNewestRow.timestamp_ms) || new Date(fromMariaDateTime(fallbackNewestRow.created_at)).getTime() || null
          : items.length > 0
          ? items[0].timestamp
          : null;
        const prevCursorId = fallbackNewestRow
          ? String(fallbackNewestRow.id)
          : items.length > 0
          ? items[0].id
          : null;

        return {
          success: true,
          action,
          items,
          nextCursor,
          nextCursorId,
          prevCursor,
          prevCursorId,
          hasMore: hasMoreOlder,
          hasMoreOlder,
          hasMoreNewer,
          isFirstMessageReached,
          isNewestReached,
          oldestDbTimestamp,
          newestDbTimestamp,
          totalCount,
          latencyMs: Date.now() - startTime,
        };
      }

      case 'fetchBansByCursor': {
        const offset = Math.max(0, Number(payload && payload.offset) || 0);
        const limit = Math.min(2000, Math.max(10, Number(payload && payload.limit) || 200));
        const cursorTs = String((payload && payload.cursorTs) || '').trim();
        const cursorId = String((payload && payload.cursorId) || '').trim();
        const searchRaw = String((payload && payload.search) || '').trim();
        const category = String((payload && payload.category) || 'all').trim();
        const srvFilter = String((payload && payload.serverId) || 'all').trim();
        const statusFilter = String((payload && payload.statusFilter) || 'all').trim();

        const baseWhereClauses = [];
        const baseParams = [];
        if (srvFilter && srvFilter !== 'all') {
          baseWhereClauses.push(`\`server_id\` = ?`);
          baseParams.push(srvFilter);
        }
        if (statusFilter === 'active') {
          baseWhereClauses.push(`\`active\` = 1`);
        } else if (statusFilter === 'lifted') {
          baseWhereClauses.push(`\`active\` = 0`);
        }
        if (searchRaw) {
          const like = `%${searchRaw}%`;
          if (category === 'nickname') {
            baseWhereClauses.push(`\`player_name\` LIKE ?`);
            baseParams.push(like);
          } else if (category === 'guid') {
            baseWhereClauses.push(`(\`player_guid\` LIKE ? OR \`target_guid\` LIKE ?)`);
            baseParams.push(like, like);
          } else if (category === 'ip') {
            baseWhereClauses.push(`\`target_ip\` LIKE ?`);
            baseParams.push(like);
          } else if (category === 'reason') {
            baseWhereClauses.push(`\`reason\` LIKE ?`);
            baseParams.push(like);
          } else {
            baseWhereClauses.push(
              `(\`player_name\` LIKE ? OR \`player_guid\` LIKE ? OR \`target_guid\` LIKE ? OR \`target_ip\` LIKE ? OR \`steam_id\` LIKE ? OR \`reason\` LIKE ? OR \`banned_by\` LIKE ?)`
            );
            baseParams.push(like, like, like, like, like, like, like);
          }
        }
        const countWhereSql = baseWhereClauses.length > 0 ? `WHERE ${baseWhereClauses.join(' AND ')}` : '';
        const pageWhereClauses = [...baseWhereClauses];
        const pageParams = [...baseParams];
        const useKeyset = Boolean(cursorTs);
        if (useKeyset) {
          const mariaCursorTs = toMariaDateTime(cursorTs);
          if (cursorId) {
            pageWhereClauses.push(`(\`banned_at\` < ? OR (\`banned_at\` = ? AND \`id\` < ?))`);
            pageParams.push(mariaCursorTs, mariaCursorTs, cursorId);
          } else {
            pageWhereClauses.push(`\`banned_at\` < ?`);
            pageParams.push(mariaCursorTs);
          }
        }
        const pageWhereSql = pageWhereClauses.length > 0 ? `WHERE ${pageWhereClauses.join(' AND ')}` : '';
        const [rawBanRows] = useKeyset
          ? await pool.query(
              `SELECT * FROM \`player_bans\` ${pageWhereSql} ORDER BY \`banned_at\` DESC, \`id\` DESC LIMIT ?`,
              [...pageParams, limit + 1]
            )
          : await pool.query(
              `SELECT * FROM \`player_bans\` ${pageWhereSql} ORDER BY \`banned_at\` DESC, \`id\` DESC LIMIT ? OFFSET ?`,
              [...pageParams, limit + 1, offset]
            );
        const [[cntRow]] = await pool
          .query(`SELECT COUNT(*) AS cnt FROM \`player_bans\` ${countWhereSql}`, baseParams)
          .catch(() => [[{ cnt: 0 }]]);
        const list = Array.isArray(rawBanRows) ? rawBanRows : [];
        const hasMore = list.length > limit;
        const pageRows = hasMore ? list.slice(0, limit) : list;
        const adminNickMap = new Map();
        for (const a of cloudFailoverState.adminAccounts || []) {
          if (a?.id && a?.nickname) adminNickMap.set(String(a.id), String(a.nickname));
        }
        const nowCheckMs = Date.now();
        const items = pageRows.map((r) => {
          const resolvedBannedBy = (r.admin_id && adminNickMap.get(String(r.admin_id))) || r.banned_by || 'Admin';
          const expStr = String(r.expires_at || 'PERMANENT').trim();
          const isPerm =
            !expStr ||
            expStr.toUpperCase() === 'PERMANENT' ||
            expStr.toLowerCase().includes('perm') ||
            expStr.toLowerCase().includes('навсегда');
          const expMs = !isPerm ? new Date(expStr).getTime() : NaN;
          const isTimeExpired = !isPerm && !isNaN(expMs) && expMs <= nowCheckMs;
          let isActive = Boolean(r.active);
          let unbanType = r.unban_type === 'expired' || r.unban_type === 'admin' ? r.unban_type : undefined;
          const resolvedUnbannedBy =
            (r.unbanned_by_admin_id && adminNickMap.get(String(r.unbanned_by_admin_id))) || r.unbanned_by || '';
          let unbannedAt = r.unbanned_at || undefined;
          let unbanReason = r.unban_reason || undefined;
          if (isActive && isTimeExpired) {
            isActive = false;
            unbanType = 'expired';
            unbanReason = 'Вышел срок блокировки';
            unbannedAt = expStr;
          } else if (!isActive) {
            if (!unbanType) unbanType = resolvedUnbannedBy ? 'admin' : 'expired';
            if (unbanType === 'expired') {
              unbanReason = 'Вышел срок блокировки';
            } else {
              unbanReason = `Снят администратором (${resolvedUnbannedBy || 'Admin'})`;
            }
          }
          return {
            id: r.id,
            playerName: r.player_name,
            playerGuid: r.player_guid || r.target_guid || '',
            steamId: r.steam_id || '',
            banType: r.ban_type || 'guid',
            targetGuid: r.target_guid || r.player_guid || '',
            targetIp: r.target_ip || '',
            reason: r.reason || '',
            duration: r.duration || 'Навсегда',
            adminId: r.admin_id || '',
            bannedBy: resolvedBannedBy,
            bannedAt: fromMariaDateTime(r.banned_at),
            expiresAt: expStr,
            serverId: r.server_id || 'all',
            active: isActive,
            unbanType,
            unbanReason,
            unbannedBy: resolvedUnbannedBy || undefined,
            unbannedByAdminId: r.unbanned_by_admin_id || undefined,
            unbannedAt,
          };
        });
        const lastItem = items.length > 0 ? items[items.length - 1] : null;
        return {
          success: true,
          action,
          items,
          totalCount: Math.max(items.length + offset, Number(cntRow?.cnt) || 0),
          hasMore,
          nextOffset: offset + items.length,
          nextCursorTs: lastItem ? lastItem.bannedAt : null,
          nextCursorId: lastItem ? lastItem.id : null,
          latencyMs: Date.now() - startTime,
        };
      }

      case 'fetchCommentsByCursor': {
        const offset = Math.max(0, Number(payload && payload.offset) || 0);
        const limit = Math.min(2000, Math.max(10, Number(payload && payload.limit) || 200));
        const cursorTs = String((payload && payload.cursorTs) || '').trim();
        const cursorId = String((payload && payload.cursorId) || '').trim();
        const searchRaw = String((payload && payload.search) || '').trim();
        const category = String((payload && payload.category) || 'all').trim();

        const baseWhereClauses = [];
        const baseParams = [];
        if (category && category !== 'all') {
          baseWhereClauses.push(`\`category\` = ?`);
          baseParams.push(category);
        }
        if (searchRaw) {
          const like = `%${searchRaw}%`;
          baseWhereClauses.push(`(\`player_name\` LIKE ? OR \`player_guid\` LIKE ? OR \`comment\` LIKE ? OR \`admin_name\` LIKE ?)`);
          baseParams.push(like, like, like, like);
        }
        const countWhereSql = baseWhereClauses.length > 0 ? `WHERE ${baseWhereClauses.join(' AND ')}` : '';
        const pageWhereClauses = [...baseWhereClauses];
        const pageParams = [...baseParams];
        const useKeyset = Boolean(cursorTs);
        if (useKeyset) {
          const mariaCursorTs = toMariaDateTime(cursorTs);
          if (cursorId) {
            pageWhereClauses.push(`(\`created_at\` < ? OR (\`created_at\` = ? AND \`id\` < ?))`);
            pageParams.push(mariaCursorTs, mariaCursorTs, cursorId);
          } else {
            pageWhereClauses.push(`\`created_at\` < ?`);
            pageParams.push(mariaCursorTs);
          }
        }
        const pageWhereSql = pageWhereClauses.length > 0 ? `WHERE ${pageWhereClauses.join(' AND ')}` : '';
        const [rawCommentRows] = useKeyset
          ? await pool.query(
              `SELECT * FROM \`player_comments\` ${pageWhereSql} ORDER BY \`created_at\` DESC, \`id\` DESC LIMIT ?`,
              [...pageParams, limit + 1]
            )
          : await pool.query(
              `SELECT * FROM \`player_comments\` ${pageWhereSql} ORDER BY \`created_at\` DESC, \`id\` DESC LIMIT ? OFFSET ?`,
              [...pageParams, limit + 1, offset]
            );
        const [[cntRow]] = await pool
          .query(`SELECT COUNT(*) AS cnt FROM \`player_comments\` ${countWhereSql}`, baseParams)
          .catch(() => [[{ cnt: 0 }]]);
        const list = Array.isArray(rawCommentRows) ? rawCommentRows : [];
        const hasMore = list.length > limit;
        const pageRows = hasMore ? list.slice(0, limit) : list;
        const adminNickMap = new Map();
        const adminLoginMap = new Map();
        for (const a of cloudFailoverState.adminAccounts || []) {
          if (a?.id && a?.nickname) adminNickMap.set(String(a.id), String(a.nickname));
          if (a?.login && a?.nickname) adminLoginMap.set(String(a.login).toLowerCase(), String(a.nickname));
        }
        const items = pageRows.map((r) => {
          const createdIso = fromMariaDateTime(r.created_at);
          const updatedIso = r.updated_at ? fromMariaDateTime(r.updated_at) : createdIso;
          return {
            id: r.id,
            playerGuid: r.player_guid,
            steamId: r.steam_id || '',
            playerName: r.player_name,
            comment: r.comment,
            adminId: r.admin_id || '',
            adminName:
              (r.admin_id && adminNickMap.get(String(r.admin_id))) ||
              r.admin_name ||
              'Admin',
            adminEmail: r.admin_email || '',
            category: r.category || 'info',
            serverId: r.server_id || '',
            createdAt: createdIso,
            updatedAt: updatedIso,
          };
        });
        const lastItem = items.length > 0 ? items[items.length - 1] : null;
        return {
          success: true,
          action,
          items,
          totalCount: Math.max(items.length + offset, Number(cntRow?.cnt) || 0),
          hasMore,
          nextOffset: offset + items.length,
          nextCursorTs: lastItem ? lastItem.createdAt : null,
          nextCursorId: lastItem ? lastItem.id : null,
          latencyMs: Date.now() - startTime,
        };
      }

      case 'scanDatabaseDuplicatesAndInvalidIps':
      case 'cleanDatabaseDuplicatesAndInvalidIps': {
        const shouldClean = action === 'cleanDatabaseDuplicatesAndInvalidIps';
        try {
          return await scanAndCleanDuplicatesChunked(pool, {
            shouldClean,
            action,
            startTime,
            chunkSize: 1000,
            fromMariaDateTime,
            decryptServerSecret,
            sanitizeDossierIpsNode,
            isValidPlayerIpv4Node,
            detectCountryHeuristicNode,
            unwrapAndCleanIpv4Node,
            invalidateMariaDossiersDeltaCache,
          });
        } catch (scanErr) {
          return {
            success: false,
            action,
            error: scanErr.message || 'Ошибка при сканировании таблиц БД',
          };
        }
      }

      case 'optimizeDatabaseTables': {
        const tables = [
          'game_chat_logs',
          'arma_player_dossiers',
          'player_bans',
          'player_comments',
          'arma_player_ips',
          'arma_player_aliases',
          'scheduled_rcon_tasks',
          'arma_servers',
        ];
        const results = [];
        for (const t of tables) {
          try {
            await pool.query(`OPTIMIZE TABLE \`${t}\``);
            await pool.query(`ANALYZE TABLE \`${t}\``);
            results.push({ table: t, status: 'OK' });
          } catch (optErr) {
            results.push({ table: t, status: 'Пропущено (' + (optErr.message || 'ok') + ')' });
          }
        }
        return {
          success: true,
          action,
          results,
          latencyMs: Date.now() - startTime,
        };
      }

      case 'exportDatabaseSqlDump': {
        const tables = [
          'arma_servers',
          'arma_admins',
          'arma_player_dossiers',
          'player_bans',
          'player_comments',
          'scheduled_rcon_tasks',
          'arma_player_ips',
          'arma_player_aliases',
        ];
        const CHUNK_SIZE = 1000;
        const MAX_ROWS_PER_TABLE = 50000;
        const dumpChunks = [
          `-- Arma Commander RCON Database Standalone Backup\n`,
          `-- Generated at: ${new Date().toISOString()}\n`,
          `/*!40101 SET NAMES utf8mb4 */;\nSET FOREIGN_KEY_CHECKS = 0;\n\n`,
        ];

        for (const t of tables) {
          try {
            let tblOffset = 0;
            let wroteHeader = false;
            while (tblOffset < MAX_ROWS_PER_TABLE) {
              const [rows] = await pool.query(`SELECT * FROM \`${t}\` LIMIT ? OFFSET ?`, [CHUNK_SIZE, tblOffset]);
              if (!Array.isArray(rows) || rows.length === 0) break;
              if (!wroteHeader) {
                dumpChunks.push(`-- Table: ${t}\n`);
                wroteHeader = true;
              }
              const colNames = Object.keys(rows[0]);
              const columns = colNames.map((c) => `\`${c}\``).join(', ');
              for (const r of rows) {
                const values = colNames.map((c) => {
                  const v = r[c];
                  if (v instanceof Date) return escapeSqlStringLiteral(toMariaDateTime(v));
                  return escapeSqlStringLiteral(v);
                }).join(', ');
                dumpChunks.push(`INSERT INTO \`${t}\` (${columns}) VALUES (${values});\n`);
              }
              tblOffset += rows.length;
              if (rows.length < CHUNK_SIZE) break;
            }
            if (wroteHeader) {
              dumpChunks.push(`\n`);
            }
          } catch {}
        }
        dumpChunks.push(`SET FOREIGN_KEY_CHECKS = 1;\n-- Backup complete\n`);
        return {
          success: true,
          action,
          sqlDump: dumpChunks.join(''),
          timestamp: new Date().toISOString(),
          latencyMs: Date.now() - startTime,
        };
      }

      case 'claimTaskExecution': {
        const taskId = String((payload && payload.taskId) || (payload && payload.task && payload.task.id) || '');
        const slotKey = String((payload && payload.slotKey) || `${taskId}_${Math.floor(Date.now() / 60000)}`);
        const nowIso = String((payload && payload.nowIso) || new Date().toISOString());
        const nowMs = new Date(nowIso).getTime() || Date.now();
        const minCooldownMs = Math.max(25000, Number(payload && payload.minCooldownMs) || 50000);

        if (!taskId) {
          return { success: false, claimed: false };
        }

        // 1. Check in-memory slot & cooldown lock
        const prevSlotTs = claimedTaskExecutionSlots.get(slotKey) || 0;
        const prevTaskTs = claimedTaskExecutionSlots.get(`task:${taskId}`) || 0;
        if (
          (prevSlotTs > 0 && nowMs - prevSlotTs < Math.max(minCooldownMs, 60000)) ||
          (prevTaskTs > 0 && nowMs - prevTaskTs < minCooldownMs)
        ) {
          return { success: true, claimed: false, reason: 'already_claimed_in_memory' };
        }

        // 2. Atomic row-level lock in MariaDB using SELECT ... FOR UPDATE
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          const [rows] = await conn.execute(
            `SELECT \`last_executed\`, \`execution_count\` FROM \`scheduled_rcon_tasks\` WHERE \`id\` = ? FOR UPDATE`,
            [taskId]
          );
          const existingRow = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
          if (existingRow && existingRow.last_executed) {
            const dbLastMs = new Date(String(existingRow.last_executed)).getTime() || 0;
            if (dbLastMs > 0 && Math.abs(nowMs - dbLastMs) < minCooldownMs) {
              await conn.rollback();
              claimedTaskExecutionSlots.set(slotKey, dbLastMs);
              claimedTaskExecutionSlots.set(`task:${taskId}`, dbLastMs);
              return {
                success: true,
                claimed: false,
                lastExecuted: String(existingRow.last_executed),
                executionCount: Number(existingRow.execution_count) || 0,
              };
            }
          }

          const nextCount = (existingRow ? Number(existingRow.execution_count) || 0 : 0) + 1;
          if (existingRow) {
            await conn.execute(
              `UPDATE \`scheduled_rcon_tasks\` SET \`last_executed\` = ?, \`execution_count\` = ? WHERE \`id\` = ?`,
              [nowIso, nextCount, taskId]
            );
          } else if (payload && payload.task) {
            await mariaUpsertTask(conn, {
              ...payload.task,
              lastExecuted: nowIso,
              executionCount: nextCount,
            });
          }

          await conn.commit();
          claimedTaskExecutionSlots.set(slotKey, nowMs);
          claimedTaskExecutionSlots.set(`task:${taskId}`, nowMs);
          return {
            success: true,
            claimed: true,
            lastExecuted: nowIso,
            executionCount: nextCount,
          };
        } catch (txErr) {
          await conn.rollback().catch(() => {});
          throw txErr;
        } finally {
          conn.release();
        }
      }

      case 'saveTask':
        await mariaUpsertTask(pool, payload);
        await persistDeletedTombstonesToMaria(pool);
        broadcastRealtimeRconEvent('task:mutation', { action: 'save', task: payload }, { taskId: payload?.id });
        break;

      case 'deleteTask':
        if (payload && payload.id) {
          recordDeletedTombstone('tasks', payload.id);
          await pool.execute(`DELETE FROM \`scheduled_rcon_tasks\` WHERE \`id\` = ?`, [String(payload.id)]);
          await persistDeletedTombstonesToMaria(pool);
          broadcastRealtimeRconEvent('task:mutation', { action: 'delete', id: payload.id }, { taskId: payload.id });
        }
        break;

      case 'toggleTask':
        if (payload && payload.id) {
          await pool.execute(
            `UPDATE \`scheduled_rcon_tasks\` SET \`enabled\` = ? WHERE \`id\` = ?`,
            [payload.enabled ? 1 : 0, String(payload.id)]
          );
          broadcastRealtimeRconEvent('task:mutation', { action: 'toggle', id: payload.id, enabled: Boolean(payload.enabled) }, { taskId: payload.id });
        }
        break;

      case 'saveAdmin':
        if (payload && payload.id) removeDeletedTombstone('admins', payload.id);
        await mariaUpsertAdmin(pool, payload);
        await persistDeletedTombstonesToMaria(pool);
        broadcastRealtimeRconEvent('admin:mutation', { action: 'save', admin: payload }, { adminId: payload?.id });
        break;

      case 'heartbeatAdmin': {
        const { adminId, lastActiveAt } = payload || {};
        if (adminId && lastActiveAt) {
          await pool.execute(
            `UPDATE \`arma_admins\` SET \`last_active_at\` = ? WHERE \`id\` = ?`,
            [toMariaDateTime(lastActiveAt), String(adminId)]
          );
          if (Array.isArray(cloudFailoverState?.adminAccounts)) {
            cloudFailoverState.adminAccounts = cloudFailoverState.adminAccounts.map((a) =>
              a && String(a.id) === String(adminId) ? { ...a, lastActiveAt } : a
            );
          }
          broadcastRealtimeRconEvent(
            'admin:heartbeat',
            { action: 'heartbeat', adminId: String(adminId), lastActiveAt },
            { adminId: String(adminId) }
          );
        }
        break;
      }

      case 'deleteAdmin':
        if (payload && payload.id) {
          recordDeletedTombstone('admins', payload.id);
          await pool.execute(`DELETE FROM \`arma_admins\` WHERE \`id\` = ?`, [String(payload.id)]);
          await persistDeletedTombstonesToMaria(pool);
          broadcastRealtimeRconEvent('admin:mutation', { action: 'delete', id: payload.id }, { adminId: payload.id });
        }
        break;

      case 'announceAppVersion': {
        const ann = payload || {};
        await pool.execute(
          `INSERT INTO \`ai_bot_state_store\` (\`store_key\`, \`payload_json\`) VALUES ('app_version_announcement', ?)
           ON DUPLICATE KEY UPDATE \`payload_json\` = VALUES(\`payload_json\`), \`updated_at\` = CURRENT_TIMESTAMP`,
          [JSON.stringify(ann)]
        );
        cloudFailoverState.appVersionAnnouncement = ann;
        break;
      }

      case 'saveForbiddenNicknamesConfig': {
        const cfg = payload || {};
        await pool.execute(
          `INSERT INTO \`ai_bot_state_store\` (\`store_key\`, \`payload_json\`) VALUES ('forbidden_nicknames_config', ?)
           ON DUPLICATE KEY UPDATE \`payload_json\` = VALUES(\`payload_json\`), \`updated_at\` = CURRENT_TIMESTAMP`,
          [JSON.stringify(cfg)]
        );
        cloudFailoverState.forbiddenNicknamesConfig = cfg;
        broadcastRealtimeRconEvent('forbidden_nicks:mutation', { action: 'save', config: cfg });
        break;
      }

      case 'saveAutomatedTasksConfig': {
        const nextCfg = {
          ...(cloudFailoverState.automatedTasksConfig || { enableAutomatedTasks: true, allowAdminsToggleAutomatedTasks: false }),
          ...(payload || {}),
          updatedAt: new Date().toISOString(),
        };
        nextCfg.enableAutomatedTasks = nextCfg.enableAutomatedTasks !== false;
        nextCfg.allowAdminsToggleAutomatedTasks = Boolean(nextCfg.allowAdminsToggleAutomatedTasks);
        await pool.execute(
          `INSERT INTO \`ai_bot_state_store\` (\`store_key\`, \`payload_json\`) VALUES ('automated_tasks_config', ?)
           ON DUPLICATE KEY UPDATE \`payload_json\` = VALUES(\`payload_json\`), \`updated_at\` = CURRENT_TIMESTAMP`,
          [JSON.stringify(nextCfg)]
        );
        cloudFailoverState.automatedTasksConfig = nextCfg;
        broadcastRealtimeRconEvent('tasks:automation_config', nextCfg, { source: 'server-scheduler' });
        return { success: true, config: nextCfg };
      }

      case 'saveChatVisibilityFilterConfig': {
        const nextCfg = normalizeChatVisibilityFilterConfig({
          ...(payload || {}),
          updatedAt: new Date().toISOString(),
          updatedBy:
            (_viewerAdmin && (_viewerAdmin.nickname || _viewerAdmin.login)) ||
            (payload && payload.updatedBy) ||
            'Master Admin',
        });
        await pool.execute(
          `INSERT INTO \`ai_bot_state_store\` (\`store_key\`, \`payload_json\`) VALUES ('chat_visibility_filter_config', ?)
           ON DUPLICATE KEY UPDATE \`payload_json\` = VALUES(\`payload_json\`), \`updated_at\` = CURRENT_TIMESTAMP`,
          [JSON.stringify(nextCfg)]
        );
        cloudFailoverState.chatVisibilityFilterConfig = nextCfg;
        cachedSyncSnapshot = null;
        broadcastRealtimeRconEvent('chat_visibility_filter:updated', { config: nextCfg }, { source: 'master-admin' });
        return { success: true, config: nextCfg };
      }

      case 'updateAdminPermissions': {
        const { adminId, role, canManageServers, permissions } = payload || {};
        if (adminId) {
          const [rows] = await pool.execute(
            `SELECT \`role\`, \`can_manage_servers\`, \`permissions_json\` FROM \`arma_admins\` WHERE \`id\` = ? LIMIT 1`,
            [String(adminId)]
          );
          const row = Array.isArray(rows) && rows[0] ? rows[0] : {};
          let currentPerms = {};
          if (row.permissions_json) {
            try {
              currentPerms = JSON.parse(row.permissions_json) || {};
            } catch {
              currentPerms = {};
            }
          }
          const nextRole = role || row.role || 'admin';
          const isMaster = nextRole === 'master';
          const mergedPerms = {
            ...currentPerms,
            ...(permissions || {}),
          };
          const nextManageSrv = isMaster || (canManageServers !== undefined ? Boolean(canManageServers) : Boolean(mergedPerms.canManageServers ?? row.can_manage_servers));
          mergedPerms.canManageServers = nextManageSrv;
          if (isMaster) {
            mergedPerms.canKickPlayers = true;
            mergedPerms.canBanPlayers = true;
            mergedPerms.canChangeMission = true;
            mergedPerms.canManageTasks = true;
            mergedPerms.canSendRconCommands = true;
            mergedPerms.canManageNotes = true;
          }
          await pool.execute(
            `UPDATE \`arma_admins\` SET \`role\` = ?, \`can_manage_servers\` = ?, \`permissions_json\` = ? WHERE \`id\` = ?`,
            [String(nextRole), nextManageSrv ? 1 : 0, JSON.stringify(mergedPerms), String(adminId)]
          );
          if (Array.isArray(cloudFailoverState?.adminAccounts)) {
            cloudFailoverState.adminAccounts = cloudFailoverState.adminAccounts.map((a) =>
              a && String(a.id) === String(adminId)
                ? {
                    ...a,
                    ...mergedPerms,
                    role: String(nextRole),
                    canManageServers: nextManageSrv,
                  }
                : a
            );
          }
          broadcastRealtimeRconEvent(
            'admin:mutation',
            {
              action: 'permissions',
              adminId: String(adminId),
              role: String(nextRole),
              canManageServers: nextManageSrv,
              permissions: mergedPerms,
            },
            { adminId: String(adminId) }
          );
        }
        break;
      }

      case 'recordTelemetry':
        if (Array.isArray(payload)) {
          for (const pt of payload) await mariaUpsertTelemetry(pool, pt);
        } else if (payload && payload.serverId) {
          await mariaUpsertTelemetry(pool, payload);
        }
        break;

      case 'saveBackupDatabaseNode':
        if (payload) {
          await mariaUpsertBackupDatabase(pool, payload);
        }
        break;

      case 'deleteBackupDatabaseNode':
        if (payload && payload.id) {
          await pool.execute(`DELETE FROM \`arma_backup_databases\` WHERE \`id\` = ?`, [String(payload.id)]).catch(() => {});
          activeMariaConfig.backupDatabases = (activeMariaConfig.backupDatabases || []).filter(b => b.id !== payload.id);
          if (Array.isArray(cloudFailoverState.backupDatabases)) {
            cloudFailoverState.backupDatabases = cloudFailoverState.backupDatabases.filter(b => b.id !== payload.id);
          }
        }
        break;

      case 'toggleBackupDatabaseNode':
        if (payload && payload.id) {
          await pool.execute(`UPDATE \`arma_backup_databases\` SET \`enabled\` = ? WHERE \`id\` = ?`, [payload.enabled ? 1 : 0, String(payload.id)]).catch(() => {});
          if (Array.isArray(activeMariaConfig.backupDatabases)) {
            activeMariaConfig.backupDatabases = activeMariaConfig.backupDatabases.map(b => b.id === payload.id ? { ...b, enabled: Boolean(payload.enabled) } : b);
          }
          if (Array.isArray(cloudFailoverState.backupDatabases)) {
            cloudFailoverState.backupDatabases = cloudFailoverState.backupDatabases.map(b => b.id === payload.id ? { ...b, enabled: Boolean(payload.enabled) } : b);
          }
        }
        break;

      case 'clearTable': {
        const table = String(payload && payload.tableName || '').trim();
        if (table === 'arma_servers') {
          await pool.query(`DELETE FROM \`arma_servers\``);
        } else if (table === 'arma_player_dossiers') {
          await pool.query(`DELETE FROM \`arma_player_dossiers\``);
          await pool.query(`DELETE FROM \`arma_player_aliases\``).catch(() => {});
          await pool.query(`DELETE FROM \`arma_player_ips\``).catch(() => {});
          invalidateMariaDossiersDeltaCache();
        } else if (table === 'player_bans') {
          await pool.query(`DELETE FROM \`player_bans\``);
        } else if (table === 'player_comments') {
          await pool.query(`DELETE FROM \`player_comments\``);
        } else if (table === 'game_chat_logs') {
          await pool.query(`DELETE FROM \`game_chat_logs\``);
        } else if (table === 'scheduled_rcon_tasks') {
          await pool.query(`DELETE FROM \`scheduled_rcon_tasks\``);
        } else if (table === 'arma_server_telemetry') {
          await pool.query(`DELETE FROM \`arma_server_telemetry\``).catch(() => {});
        } else if (table === 'arma_admins') {
          await pool.query(`DELETE FROM \`arma_admins\` WHERE \`role\` != 'master'`);
        }
        break;
      }

      case 'clearAll':
        await pool.query(`DELETE FROM \`arma_servers\``);
        await pool.query(`DELETE FROM \`arma_player_aliases\``).catch(() => {});
        await pool.query(`DELETE FROM \`arma_player_ips\``).catch(() => {});
        await pool.query(`DELETE FROM \`arma_player_dossiers\``);
        await pool.query(`DELETE FROM \`player_comments\``);
        await pool.query(`DELETE FROM \`player_bans\``);
        await pool.query(`DELETE FROM \`game_chat_logs\``);
        await pool.query(`DELETE FROM \`scheduled_rcon_tasks\``);
        await pool.query(`DELETE FROM \`arma_server_telemetry\``).catch(() => {});
        invalidateMariaDossiersDeltaCache();
        break;

      case 'registerNetworkNode': {
        const node = payload || {};
        const nodeId = String(node.id || `node-${Date.now()}`);
        const nowMs = Number(node.lastSeen) || Date.now();
        await pool.execute(
          `INSERT INTO \`system_nodes\` (
            \`id\`, \`name\`, \`local_ip\`, \`external_ip\`, \`port\`,
            \`ws_endpoint\`, \`http_endpoint\`, \`role\`, \`status\`,
            \`nat_method\`, \`upnp_mapped\`, \`latency_ms\`, \`peers_json\`,
            \`capabilities_json\`, \`last_seen_ms\`
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            \`name\` = VALUES(\`name\`),
            \`local_ip\` = VALUES(\`local_ip\`),
            \`external_ip\` = IF(VALUES(\`external_ip\`) != '', VALUES(\`external_ip\`), \`external_ip\`),
            \`port\` = VALUES(\`port\`),
            \`ws_endpoint\` = VALUES(\`ws_endpoint\`),
            \`http_endpoint\` = VALUES(\`http_endpoint\`),
            \`role\` = VALUES(\`role\`),
            \`status\` = VALUES(\`status\`),
            \`nat_method\` = VALUES(\`nat_method\`),
            \`upnp_mapped\` = VALUES(\`upnp_mapped\`),
            \`latency_ms\` = VALUES(\`latency_ms\`),
            \`peers_json\` = VALUES(\`peers_json\`),
            \`capabilities_json\` = VALUES(\`capabilities_json\`),
            \`last_seen_ms\` = VALUES(\`last_seen_ms\`),
            \`updated_at\` = CURRENT_TIMESTAMP`,
          [
            nodeId,
            String(node.name || `Mesh-Node-${nodeId.slice(-6)}`),
            String(node.localIp || '127.0.0.1'),
            String(node.externalIp || ''),
            Number(node.port) || 19845,
            String(node.wsEndpoint || ''),
            String(node.httpEndpoint || ''),
            String(node.role || 'worker'),
            String(node.status || 'online'),
            String(node.natMethod || 'NONE'),
            node.upnpMapped ? 1 : 0,
            Number(node.latencyMs) || 0,
            JSON.stringify(Array.isArray(node.peers) ? node.peers : []),
            JSON.stringify(Array.isArray(node.capabilities) ? node.capabilities : ['rcon', 'relay', 'pex']),
            nowMs,
          ]
        );
        // Also prune nodes that haven't been seen in 24 hours
        await pool.execute(`DELETE FROM \`system_nodes\` WHERE \`last_seen_ms\` < ?`, [nowMs - 24 * 3600 * 1000]).catch(() => {});
        const [sysRows] = await pool.query(`SELECT * FROM \`system_nodes\` ORDER BY \`last_seen_ms\` DESC`).catch(() => [[]]);
        const [bakRows] = await pool.query(`SELECT * FROM \`backup_nodes\` ORDER BY \`priority\` ASC`).catch(() => [[]]);
        return {
          success: true,
          action,
          systemNodes: mapSystemNodesRows(sysRows),
          backupNodes: mapBackupNodesRows(bakRows),
          latencyMs: Date.now() - startTime,
        };
      }

      case 'getNetworkNodes': {
        const [sysRows] = await pool.query(`SELECT * FROM \`system_nodes\` ORDER BY \`last_seen_ms\` DESC`).catch(() => [[]]);
        const [bakRows] = await pool.query(`SELECT * FROM \`backup_nodes\` ORDER BY \`priority\` ASC`).catch(() => [[]]);
        return {
          success: true,
          action,
          systemNodes: mapSystemNodesRows(sysRows),
          backupNodes: mapBackupNodesRows(bakRows),
          latencyMs: Date.now() - startTime,
        };
      }

      case 'removeNetworkNode': {
        const nodeId = String((payload && payload.id) || (payload && payload.nodeId) || '');
        if (nodeId) {
          await pool.execute(`DELETE FROM \`system_nodes\` WHERE \`id\` = ?`, [nodeId]).catch(() => {});
        }
        break;
      }

      case 'upsertBackupNode': {
        const b = payload || {};
        if (b.id && b.endpoint) {
          await pool.execute(
            `INSERT INTO \`backup_nodes\` (
              \`id\`, \`name\`, \`endpoint\`, \`ws_endpoint\`, \`priority\`, \`is_active\`, \`status\`, \`latency_ms\`, \`last_checked_ms\`
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              \`name\` = VALUES(\`name\`),
              \`endpoint\` = VALUES(\`endpoint\`),
              \`ws_endpoint\` = VALUES(\`ws_endpoint\`),
              \`priority\` = VALUES(\`priority\`),
              \`is_active\` = VALUES(\`is_active\`),
              \`status\` = VALUES(\`status\`),
              \`latency_ms\` = VALUES(\`latency_ms\`),
              \`last_checked_ms\` = VALUES(\`last_checked_ms\`)`,
            [
              String(b.id),
              String(b.name || 'Резервный узел'),
              String(b.endpoint),
              String(b.wsEndpoint || ''),
              Number(b.priority) || 1,
              b.isActive !== false ? 1 : 0,
              String(b.status || 'standby'),
              Number(b.latencyMs) || 0,
              Number(b.lastChecked) || Date.now(),
            ]
          );
        }
        break;
      }

      case 'deleteBackupNode': {
        const bId = String((payload && payload.id) || '');
        if (bId) {
          await pool.execute(`DELETE FROM \`backup_nodes\` WHERE \`id\` = ?`, [bId]).catch(() => {});
        }
        break;
      }

      default:
        break;
    }
    };

    let sqlMutateTimer = null;
    const switchResult = await Promise.race([
      executeMutationSwitch(),
      new Promise((_, reject) => {
        sqlMutateTimer = setTimeout(() => reject(new Error(`Таймаут SQL-операции (${action})`)), mutateTimeoutMs);
      }),
    ]).finally(() => {
      if (sqlMutateTimer) clearTimeout(sqlMutateTimer);
    });

    const isReadOnlyQueryAction =
      action === 'fetchChatsByCursor' ||
      action === 'fetchBansByCursor' ||
      action === 'fetchCommentsByCursor' ||
      action === 'searchDossiersSql' ||
      action === 'getNetworkNodes' ||
      action === 'scanDatabaseDuplicatesAndInvalidIps' ||
      action === 'exportDatabaseSqlDump';

    // Automatically mirror mutations to Yandex.Disk & Cloud Failover immediately
    const isCriticalAction =
      action === 'saveServer' ||
      action === 'deleteServer' ||
      action === 'addBan' ||
      action === 'removeBan' ||
      action === 'addComment' ||
      action === 'deleteComment' ||
      action === 'saveAdmin' ||
      action === 'updateAdminPermissions' ||
      action === 'clearChatLogs' ||
      action === 'deleteChatLog' ||
      action === 'claimTaskExecution' ||
      action === 'logChat';
    const isRoutineLowImpactAction =
      action === 'heartbeatAdmin' ||
      action === 'recordTelemetry';
    if (hasHydratedFromPrimaryMysql && !isReadOnlyQueryAction && !isRoutineLowImpactAction) {
      pushCloudFailoverSnapshot(cloudFailoverState, isCriticalAction).catch(() => {});

      // Replicate state in background to standby backup MySQL databases on critical writes or periodically (every 120s)
      const nowReplicaWriteMs = Date.now();
      if (
        Array.isArray(resolved.replicaPools) &&
        resolved.replicaPools.length > 0 &&
        (isCriticalAction || nowReplicaWriteMs - lastBackgroundReplicaSyncAtMs >= 120000)
      ) {
        lastBackgroundReplicaSyncAtMs = nowReplicaWriteMs;
        for (const rep of resolved.replicaPools) {
          replicateFullStateToMysqlPool(rep.pool, cloudFailoverState).catch(() => {});
        }
      }
    }

    if (switchResult && typeof switchResult === 'object') {
      return {
        success: true,
        ...switchResult,
        failoverActive: Boolean(resolved.isBackupNode),
        isBackupNode: Boolean(resolved.isBackupNode),
        activeNodeId: resolved.activeNodeId,
        activeNodeLabel: resolved.activeNodeLabel,
        storageSource: resolved.isBackupNode ? 'mariadb_backup' : 'mariadb',
        action,
        latencyMs: Date.now() - startTime,
      };
    }

    return {
      success: true,
      failoverActive: Boolean(resolved.isBackupNode),
      isBackupNode: Boolean(resolved.isBackupNode),
      activeNodeId: resolved.activeNodeId,
      activeNodeLabel: resolved.activeNodeLabel,
      storageSource: resolved.isBackupNode ? 'mariadb_backup' : 'mariadb',
      action,
      latencyMs: Date.now() - startTime,
    };
  } catch (err) {
    console.error(`[MariaDB mutate:${action || 'unknown'} error]`, err && err.message ? err.message : err);
    const isCodeRuntimeError =
      err instanceof ReferenceError || err instanceof TypeError || err instanceof SyntaxError || err instanceof RangeError;
    if (!isCodeRuntimeError) {
      // AUTOMATIC CLOUD FAILOVER ON MUTATION WHEN MYSQL IS DOWN
      isMysqlFailoverActive = true;
      lastMysqlErrorText = err.message || 'MySQL offline';
      cloudDirtyNeedsMysqlPush = true;
    }
    if (
      action &&
      action !== 'searchDossiersSql' &&
      action !== 'fetchChatsByCursor' &&
      action !== 'fetchBansByCursor' &&
      action !== 'fetchCommentsByCursor' &&
      action !== 'scanDatabaseDuplicatesAndInvalidIps' &&
      action !== 'exportDatabaseSqlDump'
    ) {
      pendingOfflineMutationsQueue.push({ action, payload, timestamp: Date.now() });
      if (pendingOfflineMutationsQueue.length > 500) {
        pendingOfflineMutationsQueue.shift();
      }
    }

    if (action === 'claimTaskExecution') {
      const taskId = String((payload && payload.taskId) || (payload && payload.task && payload.task.id) || '');
      const slotKey = String((payload && payload.slotKey) || `${taskId}_${Math.floor(Date.now() / 60000)}`);
      const nowIso = String((payload && payload.nowIso) || new Date().toISOString());
      const nowMs = new Date(nowIso).getTime() || Date.now();
      const minCooldownMs = Math.max(25000, Number(payload && payload.minCooldownMs) || 50000);
      const prevSlotTs = claimedTaskExecutionSlots.get(slotKey) || 0;
      const prevTaskTs = claimedTaskExecutionSlots.get(`task:${taskId}`) || 0;

      const taskContent = String((payload && payload.task && payload.task.content) || (payload && payload.content) || '').trim().toLowerCase();
      const taskTitle = String((payload && payload.task && payload.task.title) || (payload && payload.title) || '').trim().toLowerCase();
      const isAlreadyInCloudLogs = (cloudFailoverState.chatLogs || []).some(m => {
        if (!m || !m.message) return false;
        const msgTime = m.createdAt ? new Date(m.createdAt).getTime() : m.timestamp || 0;
        if (nowMs - msgTime > minCooldownMs) return false;
        const sName = (m.senderName || '').toLowerCase();
        if (!sName.includes('auto-dispatch') && !sName.includes('rcon scheduler')) return false;
        const mLower = m.message.toLowerCase();
        if (taskContent && taskContent.length > 5 && mLower.includes(taskContent.slice(0, 25))) return true;
        if (taskTitle && taskTitle.length > 3 && mLower.includes(taskTitle)) return true;
        return false;
      });

      if (
        (prevSlotTs > 0 && nowMs - prevSlotTs < Math.max(minCooldownMs, 60000)) ||
        (prevTaskTs > 0 && nowMs - prevTaskTs < minCooldownMs) ||
        isAlreadyInCloudLogs
      ) {
        return {
          success: true,
          claimed: false,
          failoverActive: true,
          storageSource: 'yandex_cloud_failover',
          action,
        };
      }
      claimedTaskExecutionSlots.set(slotKey, nowMs);
      claimedTaskExecutionSlots.set(`task:${taskId}`, nowMs);
      pushCloudFailoverSnapshot(cloudFailoverState, true).catch(() => {});
      return {
        success: true,
        claimed: true,
        lastExecuted: nowIso,
        failoverActive: true,
        storageSource: 'yandex_cloud_failover',
        action,
      };
    }

    if (action === 'fetchChatsByCursor') {
      const cursorTs = payload && payload.cursor ? Number(payload.cursor) : 0;
      const cursorId = payload && payload.cursorId ? String(payload.cursorId).trim() : '';
      const direction = payload && payload.direction === 'newer' ? 'newer' : 'older';
      const jumpToOldest = Boolean(payload && payload.jumpToOldest);
      const pageSize = Math.min(50000, Math.max(1, Number(payload && payload.pageSize) || 500));
      const srvId = payload && payload.serverId ? String(payload.serverId) : 'all';
      const srvName = payload && payload.serverName ? String(payload.serverName).trim() : '';
      const serverIdsSet = new Set(
        (payload && Array.isArray(payload.serverIds) ? payload.serverIds : [])
          .map((id) => String(id || '').trim())
          .filter(Boolean)
      );
      const serverNamesSet = new Set(
        (payload && Array.isArray(payload.serverNames) ? payload.serverNames : [])
          .map((nm) => String(nm || '').trim())
          .filter(Boolean)
      );
      const ch = payload && payload.channel ? String(payload.channel) : 'all';
      const excludeChannels =
        payload && Array.isArray(payload.excludeChannels)
          ? payload.excludeChannels.map((c) => String(c || '').trim()).filter(Boolean)
          : [];
      const qSearch = payload && payload.search ? String(payload.search).trim().toLowerCase() : '';
      const startDate = payload && payload.startDate ? String(payload.startDate).trim() : '';
      const endDate = payload && payload.endDate ? String(payload.endDate).trim() : '';
      const startMs = startDate ? new Date(`${startDate}T00:00:00+03:00`).getTime() : 0;
      const endMs = endDate ? new Date(`${endDate}T23:59:59.999+03:00`).getTime() : 0;
      const pGuid = payload && payload.playerGuid ? String(payload.playerGuid).trim().toLowerCase() : '';
      const pNames = new Set(
        (payload && Array.isArray(payload.playerNames) ? payload.playerNames : [])
          .map((n) => String(n || '').trim().toLowerCase())
          .filter(Boolean)
      );
      const excludeAdminHub = payload && payload.excludeAdminHub !== false;

      const offlineFilterCfg = getActiveChatVisibilityFilterConfig();
      const baseFiltered = filterChatLogsForViewer(
        cloudFailoverState.chatLogs || [],
        offlineFilterCfg,
        viewerIsMaster
      )
        .filter((m) => {
          if (!m) return false;
          if (excludeAdminHub && ch !== 'admin_team' && ch !== 'admin_dm') {
            if (m.channel === 'admin_team' || m.channel === 'admin_dm') return false;
          }
          const sNameRaw = String(m.senderName || '');
          const sNameLower = sNameRaw.toLowerCase();
          const msgRaw = String(m.message || '');
          const msgLower = msgRaw.toLowerCase();
          const sGuidRaw = String(m.senderGuid || '');
          const isAutoMsg =
            sNameLower.includes('auto-dispatch') ||
            sNameLower.includes('rcon scheduler') ||
            sGuidRaw === 'auto-dispatch' ||
            msgLower.includes('[auto-dispatch]') ||
            msgLower.includes('доставлено по rcon');
          const isAdminOrRconInteractive =
            !isAutoMsg &&
            (sGuidRaw === 'admin-console' ||
              sGuidRaw === 'admin-pm' ||
              sGuidRaw === 'rcon-engine' ||
              sNameRaw.startsWith('[Админ') ||
              sNameRaw.startsWith('[ЛС'));
          if (!isAdminOrRconInteractive && m.channel !== 'admin_team' && m.channel !== 'admin_dm' && isNoisyRconSystemMessage(msgRaw)) {
            return false;
          }
          const ts = Number(m.timestamp) || (m.createdAt ? new Date(m.createdAt).getTime() : 0);
          if (startMs > 0 && ts < startMs) return false;
          if (endMs > 0 && ts > endMs) return false;
          if (serverIdsSet.size > 0) {
            if (!serverIdsSet.has(m.serverId) && (!m.serverName || !serverNamesSet.has(m.serverName))) {
              return false;
            }
          } else if (srvId && srvId !== 'all') {
            if (m.serverId !== srvId && (!srvName || m.serverName !== srvName)) return false;
          }
          const isJoinLeaveOrMod =
            msgRaw.includes('[ИГРОК ПОДКЛЮЧИЛСЯ]') ||
            msgRaw.includes('[ВХОД]') ||
            msgRaw.includes('[ИГРОК ОТКЛЮЧИЛСЯ]') ||
            msgRaw.includes('[ВЫХОД]') ||
            msgRaw.includes('[ПОПЫТКА ВХОДА ОТКЛОНЕНА]') ||
            msgRaw.includes('[BAN]') ||
            msgRaw.includes('[KICK]');
          const sNameTrimLower = sNameRaw.trim().toLowerCase();
          const isCmdMsg =
            m.channel === 'command' ||
            (m.channel === 'admin' &&
              !isJoinLeaveOrMod &&
              (sGuidRaw === 'player-chat' ||
                (Boolean(sNameTrimLower) &&
                  !sNameTrimLower.startsWith('[') &&
                  !sNameTrimLower.includes('rcon') &&
                  !sNameTrimLower.includes('система') &&
                  !sNameTrimLower.includes('battleye'))));
          const isSysMsg =
            !isAutoMsg &&
            !isCmdMsg &&
            (m.channel === 'admin' ||
              sGuidRaw === 'rcon-engine' ||
              sGuidRaw === 'rcon-broadcast' ||
              sGuidRaw === 'rcon-system-broadcast' ||
              sNameLower.includes('[battleye сервер]') ||
              sNameLower.includes('[система]') ||
              isJoinLeaveOrMod);

          if (ch && ch !== 'all' && ch !== 'ALL') {
            if (ch === 'auto_dispatch') {
              if (!isAutoMsg) return false;
            } else if (ch === 'players_only') {
              if (isAutoMsg || isSysMsg) return false;
            } else if (ch === 'admin') {
              if (!isSysMsg && !isAdminOrRconInteractive) return false;
            } else if (ch === 'command') {
              if (!isCmdMsg) return false;
            } else if (ch === 'global') {
              if (!((m.channel === 'global' && !isSysMsg && !isAutoMsg) || isAdminOrRconInteractive)) return false;
            } else if (m.channel !== ch || isSysMsg || isAutoMsg) {
              return false;
            }
          }
          if ((ch === 'all' || ch === 'ALL' || ch === 'players_only') && excludeChannels.length > 0) {
            const effKey = isAutoMsg ? 'auto_dispatch' : isCmdMsg ? 'command' : isSysMsg ? 'admin' : m.channel;
            if (excludeChannels.includes(effKey) && !isAdminOrRconInteractive) return false;
          }
          if (qSearch) {
            const sGuid = sGuidRaw.toLowerCase();
            if (!sNameLower.includes(qSearch) && !msgLower.includes(qSearch) && !sGuid.includes(qSearch)) return false;
          }
          if (pGuid || pNames.size > 0) {
            if (m.channel === 'admin_team' || m.channel === 'admin_dm') return false;
            const sg = String(m.senderGuid || '').trim().toLowerCase();
            const sn = String(m.senderName || '').trim().toLowerCase();
            const mb = String(m.message || '').toLowerCase();
            let matched = false;
            if (pGuid && !pGuid.startsWith('a2s-') && sg === pGuid) matched = true;
            if (!matched && pGuid && pGuid.length >= 8 && mb.includes(pGuid.slice(0, 8))) matched = true;
            if (!matched && sn && pNames.has(sn)) matched = true;
            if (!matched && sn.startsWith('[лс ->')) {
              for (const nm of pNames) {
                if (nm && sn.includes(`[лс -> ${nm}]`)) {
                  matched = true;
                  break;
                }
              }
            }
            if (!matched) return false;
          }
          return true;
        })
        .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0) || String(b.id).localeCompare(String(a.id)));

      let windowed = baseFiltered;
      let hasMoreOlder = false;
      let hasMoreNewer = false;

      if (jumpToOldest) {
        const asc = [...baseFiltered].reverse();
        const slice = asc.slice(0, pageSize);
        hasMoreNewer = asc.length > pageSize;
        hasMoreOlder = false;
        windowed = slice.reverse();
      } else if (direction === 'newer' && cursorTs > 0) {
        const newerList = baseFiltered
          .filter((m) => {
            const ts = Number(m.timestamp) || 0;
            if (ts > cursorTs) return true;
            if (cursorId && ts === cursorTs && String(m.id) > cursorId) return true;
            return false;
          })
          .reverse();
        const slice = newerList.slice(0, pageSize);
        hasMoreNewer = newerList.length > pageSize;
        hasMoreOlder = true;
        windowed = slice.reverse();
      } else if (cursorTs > 0) {
        const olderList = baseFiltered.filter((m) => {
          const ts = Number(m.timestamp) || 0;
          if (ts < cursorTs) return true;
          if (cursorId && ts === cursorTs && String(m.id) < cursorId) return true;
          return false;
        });
        windowed = olderList.slice(0, pageSize);
        hasMoreOlder = olderList.length > pageSize;
        hasMoreNewer = true;
      } else {
        windowed = baseFiltered.slice(0, pageSize);
        hasMoreOlder = baseFiltered.length > pageSize;
        hasMoreNewer = false;
      }

      const items = windowed;
      const oldestDbTimestamp = baseFiltered.length > 0 ? Number(baseFiltered[baseFiltered.length - 1].timestamp) : null;
      const newestDbTimestamp = baseFiltered.length > 0 ? Number(baseFiltered[0].timestamp) : null;
      const nextCursor = items.length > 0 ? items[items.length - 1].timestamp : null;
      const nextCursorId = items.length > 0 ? items[items.length - 1].id : null;
      const prevCursor = items.length > 0 ? items[0].timestamp : null;
      const prevCursorId = items.length > 0 ? items[0].id : null;

      const isFullOfflineVault = Boolean(activeMariaConfig.forceLocalOfflineMode);
      return {
        success: true,
        action,
        items,
        nextCursor,
        nextCursorId,
        prevCursor,
        prevCursorId,
        hasMore: hasMoreOlder,
        hasMoreOlder,
        hasMoreNewer,
        isFirstMessageReached: isFullOfflineVault ? (jumpToOldest || (direction === 'older' && !hasMoreOlder)) : false,
        isNewestReached: direction === 'newer' ? !hasMoreNewer : cursorTs <= 0 && !jumpToOldest,
        oldestDbTimestamp,
        newestDbTimestamp,
        totalCount: isFullOfflineVault ? baseFiltered.length : -1,
        failoverActive: true,
        mysqlError: err && err.message ? err.message : 'MySQL failover',
        storageSource: 'yandex_cloud_failover',
        latencyMs: Date.now() - startTime,
      };
    }

    if (action === 'fetchBansByCursor') {
      const offset = Math.max(0, Number(payload && payload.offset) || 0);
      const limit = Math.min(2000, Math.max(10, Number(payload && payload.limit) || 200));
      const searchRaw = String((payload && payload.search) || '').trim().toLowerCase();
      const category = String((payload && payload.category) || 'all').trim();
      const srvFilter = String((payload && payload.serverId) || 'all').trim();
      const statusFilter = String((payload && payload.statusFilter) || 'all').trim();
      const filtered = (cloudFailoverState.bans || []).filter((b) => {
        if (!b) return false;
        if (srvFilter && srvFilter !== 'all' && b.serverId !== srvFilter) return false;
        if (statusFilter === 'active' && b.active === false) return false;
        if (statusFilter === 'lifted' && b.active !== false) return false;
        if (searchRaw) {
          const pName = String(b.playerName || '').toLowerCase();
          const pGuid = String(b.playerGuid || b.targetGuid || '').toLowerCase();
          const tIp = String(b.targetIp || '').toLowerCase();
          const reason = String(b.reason || '').toLowerCase();
          if (category === 'nickname') return pName.includes(searchRaw);
          if (category === 'guid') return pGuid.includes(searchRaw);
          if (category === 'ip') return tIp.includes(searchRaw);
          if (category === 'reason') return reason.includes(searchRaw);
          return pName.includes(searchRaw) || pGuid.includes(searchRaw) || tIp.includes(searchRaw) || reason.includes(searchRaw);
        }
        return true;
      });
      const items = filtered.slice(offset, offset + limit);
      return {
        success: true,
        action,
        items,
        totalCount: filtered.length,
        hasMore: offset + items.length < filtered.length,
        nextOffset: offset + items.length,
        failoverActive: true,
        storageSource: 'yandex_cloud_failover',
        latencyMs: Date.now() - startTime,
      };
    }

    if (action === 'fetchCommentsByCursor') {
      const offset = Math.max(0, Number(payload && payload.offset) || 0);
      const limit = Math.min(2000, Math.max(10, Number(payload && payload.limit) || 200));
      const searchRaw = String((payload && payload.search) || '').trim().toLowerCase();
      const category = String((payload && payload.category) || 'all').trim();
      const filtered = (cloudFailoverState.comments || []).filter((c) => {
        if (!c) return false;
        if (category && category !== 'all' && c.category !== category) return false;
        if (searchRaw) {
          return (
            String(c.playerName || '').toLowerCase().includes(searchRaw) ||
            String(c.playerGuid || '').toLowerCase().includes(searchRaw) ||
            String(c.comment || '').toLowerCase().includes(searchRaw) ||
            String(c.adminName || '').toLowerCase().includes(searchRaw)
          );
        }
        return true;
      });
      const items = filtered.slice(offset, offset + limit);
      return {
        success: true,
        action,
        items,
        totalCount: filtered.length,
        hasMore: offset + items.length < filtered.length,
        nextOffset: offset + items.length,
        failoverActive: true,
        storageSource: 'yandex_cloud_failover',
        latencyMs: Date.now() - startTime,
      };
    }

    pushCloudFailoverSnapshot(cloudFailoverState, true).catch(() => {});

    return {
      success: true,
      failoverActive: true,
      storageSource: 'yandex_cloud_failover',
      action,
      latencyMs: Date.now() - startTime,
      mysqlError: err.message,
    };
  }
}

// ============================================================================
// 8. STANDALONE HTTP API REQUEST HANDLER (USED BY BOTH EXPRESS & ELECTRON)
// ============================================================================
function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === 'object') {
      return resolve(req.body);
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  if (!res.headersSent && !res.writableEnded) {
    const jsonStr = JSON.stringify(data);
    const acceptEncoding = String(
      res._armaAcceptEncoding || (res.req && res.req.headers && res.req.headers['accept-encoding']) || ''
    );
    const reqOrigin = String(
      res._armaRequestOrigin || (res.req && res.req.headers && res.req.headers['origin']) || ''
    );
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': resolveCorsOrigin(reqOrigin),
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Arma-Admin-Id, X-Admin-Login, X-Admin-Token, X-Cluster-Secret, X-Master-Recovery-Token, X-Master-Device-Id, X-Master-Hardware-Sig, X-Master-Remember-Token, X-Update-Filename',
      'Vary': 'Origin, Accept-Encoding',
    };
    if (status === 429 && data && Number(data.retryAfterSec) > 0) {
      headers['Retry-After'] = String(Math.ceil(Number(data.retryAfterSec)));
    }
    const rawBuf = Buffer.from(jsonStr, 'utf8');
    if (rawBuf.length > 1024 && /\bgzip\b/i.test(acceptEncoding)) {
      zlib.gzip(rawBuf, { level: 4 }, (err, compressed) => {
        if (res.headersSent || res.writableEnded) return;
        if (!err && compressed) {
          headers['Content-Encoding'] = 'gzip';
          headers['Content-Length'] = String(compressed.length);
          res.writeHead(status, headers);
          res.end(compressed);
        } else {
          headers['Content-Length'] = String(rawBuf.length);
          res.writeHead(status, headers);
          res.end(rawBuf);
        }
      });
      return true;
    }
    headers['Content-Length'] = String(rawBuf.length);
    res.writeHead(status, headers);
    res.end(rawBuf);
  }
  return true;
}

const rconEngineGeoIpCache = new BoundedLruMap(5000);

async function resolveEngineSingleIpGeo(rawIp) {
  const cleanIp = String(rawIp || '').replace(/^::ffff:/i, '').split(':')[0].trim();
  if (!cleanIp || cleanIp === '0.0.0.0') return null;
  if (cleanIp === '127.0.0.1' || cleanIp === 'localhost' || cleanIp === '::1') {
    return { countryCode: 'LOCAL', countryName: 'Локальный сервер', city: 'Локальный узел' };
  }
  const parts = cleanIp.split('.').map(Number);
  if (
    parts.length === 4 &&
    (parts[0] === 10 ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 169 && parts[1] === 254))
  ) {
    return { countryCode: 'LAN', countryName: 'Локальная сеть (LAN)', city: 'Внутренняя сеть' };
  }

  const cached = rconEngineGeoIpCache.get(cleanIp);
  if (cached && cached.city) return cached;

  let resolvedCode = (cached && cached.countryCode) || '';
  let resolvedName = (cached && cached.countryName) || '';
  let resolvedCity = (cached && cached.city) || '';
  let resolvedRegion = (cached && cached.region) || '';
  let resolvedIsp = (cached && cached.isp) || '';

  if (typeof fetch === 'function') {
    try {
      const ctrl = new AbortController();
      const tid = setTimeout(() => ctrl.abort(), 2200);
      const resp = await fetch(
        `http://ip-api.com/json/${encodeURIComponent(cleanIp)}?lang=ru&fields=status,countryCode,country,regionName,city,isp,org`,
        { signal: ctrl.signal }
      );
      clearTimeout(tid);
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.status === 'success' && typeof data.countryCode === 'string') {
          resolvedCode = data.countryCode.toUpperCase();
          resolvedName = data.country || '';
          resolvedCity = data.city || '';
          resolvedRegion = data.regionName || '';
          resolvedIsp = data.isp || data.org || '';
        }
      }
    } catch {}

    if (!resolvedCode || !resolvedCity) {
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 2200);
        const resp = await fetch(`https://ipwho.is/${encodeURIComponent(cleanIp)}?lang=ru`, {
          signal: ctrl.signal,
        });
        clearTimeout(tid);
        if (resp.ok) {
          const data = await resp.json();
          if (data && data.success !== false && typeof data.country_code === 'string') {
            resolvedCode = data.country_code.toUpperCase();
            resolvedName = data.country || resolvedName;
            resolvedCity = data.city || resolvedCity;
            resolvedRegion = data.region || resolvedRegion;
            resolvedIsp = (data.connection && (data.connection.isp || data.connection.org)) || resolvedIsp;
          }
        }
      } catch {}
    }

    if (!resolvedCode) {
      try {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), 1800);
        const resp = await fetch(`https://api.country.is/${encodeURIComponent(cleanIp)}`, {
          signal: ctrl.signal,
        });
        clearTimeout(tid);
        if (resp.ok) {
          const data = await resp.json();
          if (data && typeof data.country === 'string' && data.country.length === 2) {
            resolvedCode = data.country.toUpperCase();
          }
        }
      } catch {}
    }
  }

  if (resolvedCode) {
    const resObj = {
      countryCode: resolvedCode,
      countryName: resolvedName,
      city: resolvedCity,
      region: resolvedRegion,
      isp: resolvedIsp,
    };
    rconEngineGeoIpCache.set(cleanIp, resObj);
    return resObj;
  }
  return null;
}

async function handleApiRequest(req, res) {
  if (res && req && req.headers) {
    res._armaAcceptEncoding = String(req.headers['accept-encoding'] || '');
    res._armaRequestOrigin = String(req.headers['origin'] || '');
  }
  if (req.method === 'OPTIONS') {
    return sendJson(res, 200, { ok: true });
  }

  const rawPath = (req.url || '').split('?')[0] || '/';
  const url = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;

  try {
    // ========================================================================
    // SELF-HOSTED DIFFERENTIAL UPDATE SERVER (`/api/updates/*`)
    // Works inside Russia without VPN — serves latest.yml, server.yml, Setup.exe & .blockmap with HTTP Range (206)
    // ========================================================================
    if (url === '/api/updates/status' && req.method === 'GET') {
      const updatesDir = ensureUpdatesDirectory(SERVER_DATA_DIR);
      const status = listUpdateServerAssets(updatesDir);
      return sendJson(res, 200, { success: true, ...status });
    }

    if (url === '/api/updates/upload' && req.method === 'POST') {
      const masterAuth = await verifyMasterAdminRequest(req, {});
      if (!masterAuth.authorized) {
        return sendJson(res, masterAuth.statusCode || 403, {
          success: false,
          error: masterAuth.error || 'Загрузка файлов обновлений доступна только Мастер-Администратору',
        });
      }
      const qs = (req.url || '').split('?')[1] || '';
      const params = new URLSearchParams(qs);
      const rawName = String(req.headers['x-update-filename'] || params.get('filename') || '').trim();
      let decodedName = rawName;
      try {
        decodedName = decodeURIComponent(rawName);
      } catch {}
      const updatesDir = ensureUpdatesDirectory(SERVER_DATA_DIR);
      try {
        const result = await saveUploadedUpdateAssetStream(req, updatesDir, decodedName);
        return sendJson(res, 200, {
          success: true,
          filename: result.filename,
          size: result.size,
          ...result.status,
        });
      } catch (uploadErr) {
        return sendJson(res, 400, {
          success: false,
          error: uploadErr?.message || 'Ошибка сохранения файла обновления',
        });
      }
    }

    if (url.startsWith('/api/updates/') && (req.method === 'GET' || req.method === 'HEAD')) {
      const rawFile = url.slice('/api/updates/'.length);
      let fileName = rawFile;
      try {
        fileName = decodeURIComponent(rawFile);
      } catch {}
      const updatesDir = ensureUpdatesDirectory(SERVER_DATA_DIR);
      return serveUpdateAssetHttp(req, res, updatesDir, fileName);
    }

    if (url.startsWith('/api/updates/') && req.method === 'DELETE') {
      const masterAuth = await verifyMasterAdminRequest(req, {});
      if (!masterAuth.authorized) {
        return sendJson(res, masterAuth.statusCode || 403, {
          success: false,
          error: masterAuth.error || 'Удаление файлов обновлений доступно только Мастер-Администратору',
        });
      }
      const rawFile = url.slice('/api/updates/'.length);
      let fileName = rawFile;
      try {
        fileName = decodeURIComponent(rawFile);
      } catch {}
      if (!isSafeUpdateAssetFilename(fileName)) {
        return sendJson(res, 400, { success: false, error: 'Недопустимое имя файла обновления' });
      }
      const updatesDir = ensureUpdatesDirectory(SERVER_DATA_DIR);
      const targetPath = path.join(updatesDir, fileName);
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
      const status = listUpdateServerAssets(updatesDir);
      return sendJson(res, 200, { success: true, deleted: fileName, ...status });
    }

    if (url === '/api/admin/personal-prefs' && (req.method === 'GET' || req.method === 'PUT')) {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized || !authCheck.admin) {
        return sendJson(res, authCheck.statusCode || 401, {
          success: false,
          error: authCheck.error || 'Требуется авторизация администратора',
        });
      }
      const adminId = String(authCheck.admin.id || authCheck.admin.login || '').trim();
      if (!adminId) {
        return sendJson(res, 400, { success: false, error: 'Не удалось определить идентификатор администратора' });
      }
      if (req.method === 'GET') {
        const prefs = await loadAdminPersonalUiPrefs(adminId);
        return sendJson(res, 200, { success: true, adminId, prefs });
      }
      const body = (await parseJsonBody(req)) || {};
      const incomingPrefs = body.prefs && typeof body.prefs === 'object' ? body.prefs : body;
      const saved = await saveAdminPersonalUiPrefs(adminId, incomingPrefs);
      return sendJson(res, 200, { success: true, adminId, prefs: saved });
    }

    if (url === '/api/geoip' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const qs = (req.url || '').split('?')[1] || '';
      const params = new URLSearchParams(qs);
      const rawIp = params.get('ip') || '';
      const result = await resolveEngineSingleIpGeo(rawIp);
      if (result) {
        return sendJson(res, 200, { success: true, ip: rawIp, ...result });
      }
      return sendJson(res, 404, { success: false, error: 'Could not resolve GeoIP' });
    }

    if (url === '/api/geoip/batch' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const ips = Array.isArray(body && body.ips) ? body.ips : [];
      const uniqueIps = Array.from(
        new Set(
          ips
            .map((ip) => String(ip || '').replace(/^::ffff:/i, '').split(':')[0].trim())
            .filter((ip) => Boolean(ip) && ip !== '0.0.0.0')
        )
      ).slice(0, 100);
      const results = {};
      const CHUNK_SIZE = 10;
      for (let i = 0; i < uniqueIps.length; i += CHUNK_SIZE) {
        const chunk = uniqueIps.slice(i, i + CHUNK_SIZE);
        const resolvedList = await Promise.all(chunk.map((ip) => resolveEngineSingleIpGeo(ip)));
        chunk.forEach((ip, idx) => {
          if (resolvedList[idx]) {
            results[ip] = resolvedList[idx];
          }
        });
      }
      return sendJson(res, 200, { success: true, results });
    }

    if (url === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        mode: 'server',
        engine: 'BattlEye-UDP-RCON-MariaDB13-UPnP-DirectServer-v5',
        failoverActive: isMysqlFailoverActive,
        yandexDiskUrl: activeMariaConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
        upnp: getServerUpnpStatus(),
      });
    }

    if (url === '/api/server/status' && req.method === 'GET') {
      return sendJson(res, 200, getServerHealthStatus());
    }

    if (url === '/api/server/cluster' && req.method === 'GET') {
      return sendJson(res, 200, {
        success: true,
        ...serverCluster.getClusterPublicSummary(),
      });
    }

    if (url === '/api/server/cluster/register' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      let isMasterAuthorized = false;
      if (body && body.manual) {
        const authCheck = await verifyAdminPermission(req, body, 'master_or_senior');
        if (!authCheck.authorized) {
          return sendJson(res, 403, {
            success: false,
            error: authCheck.error || 'Требуются права Старшего или Мастер-администратора',
          });
        }
        isMasterAuthorized = true;
      }
      const regRes = await serverCluster.registerPeerFromApi(body || {}, req, { isMasterAuthorized });
      return sendJson(res, regRes.status || (regRes.success ? 200 : 400), regRes);
    }

    if (url === '/api/server/cluster/config' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, 403, {
          success: false,
          error: authCheck.error || 'Доступно только Старшему / Мастер-администратору',
        });
      }
      return sendJson(res, 200, serverCluster.getClusterConfigForMaster());
    }

    if (url === '/api/server/cluster/config' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, 403, {
          success: false,
          error: authCheck.error || 'Доступно только Старшему / Мастер-администратору',
        });
      }
      const result = await serverCluster.updateClusterConfig(body || {});
      return sendJson(res, 200, result);
    }

    const clusterPeerProbeMatch = url.match(/^\/api\/server\/cluster\/peers\/([^/]+)\/probe$/);
    if (clusterPeerProbeMatch && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, 403, {
          success: false,
          error: authCheck.error || 'Доступно только Старшему / Мастер-администратору',
        });
      }
      const peerId = decodeURIComponent(clusterPeerProbeMatch[1]);
      const probeRes = await serverCluster.probePeerNow(peerId);
      return sendJson(res, probeRes.success ? 200 : 404, probeRes);
    }

    const clusterPeerDeleteMatch = url.match(/^\/api\/server\/cluster\/peers\/([^/]+)$/);
    if (clusterPeerDeleteMatch && req.method === 'DELETE') {
      const body = await parseJsonBody(req).catch(() => ({}));
      const authCheck = await verifyAdminPermission(req, body, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, 403, {
          success: false,
          error: authCheck.error || 'Доступно только Старшему / Мастер-администратору',
        });
      }
      const peerId = decodeURIComponent(clusterPeerDeleteMatch[1]);
      const delRes = await serverCluster.removePeerById(peerId);
      return sendJson(res, 200, delRes);
    }

    if (url === '/api/server/upnp/status' && req.method === 'GET') {
      return sendJson(res, 200, { success: true, upnp: getServerUpnpStatus() });
    }

    if (url === '/api/server/upnp/map' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, 403, { success: false, error: authCheck.error || 'Доступ разрешён только Старшему / Мастер-администратору' });
      }
      const upnp = await performServerUpnpMapping(body || {});
      return sendJson(res, 200, { success: Boolean(upnp.mapped), upnp });
    }

    if (url === '/api/server/upnp/unmap' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, 403, { success: false, error: authCheck.error || 'Доступ разрешён только Старшему / Мастер-администратору' });
      }
      const upnp = await performServerUpnpUnmap(body || {});
      return sendJson(res, 200, { success: true, upnp });
    }

    if (url === '/api/server/config' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, 403, { success: false, error: authCheck.error || 'Полная конфигурация сервера доступна только Старшему / Мастер-администратору' });
      }
      return sendJson(res, 200, getFullServerConfigForMaster());
    }

    if (url === '/api/server/config' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, 403, { success: false, error: authCheck.error || 'Изменение конфигурации сервера доступно только Старшему / Мастер-администратору' });
      }
      const result = await updateFullServerConfigByMaster(body || {}, authCheck.admin);
      if (result && result.success !== false) {
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'server:config_update',
          targetType: 'server_config',
          targetId: 'runtime',
          targetLabel: 'Конфигурация Серверного приложения',
          details: body?.sql?.host ? `SQL=${body.sql.host}:${body.sql.port || 3306}` : 'Обновление параметров сервера/UPnP',
        }, req);
      }
      return sendJson(res, result.success ? 200 : 500, result);
    }

    if (url === '/api/audit-logs' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, {
          success: false,
          error: authCheck.error || 'Журнал аудита доступен только Старшему и Мастер-администратору',
        });
      }
      const fullUrl = new URL(req.url || url, 'http://localhost');
      const limit = Number(fullUrl.searchParams.get('limit')) || 100;
      const offset = Number(fullUrl.searchParams.get('offset')) || 0;
      const cursorTs = Number(fullUrl.searchParams.get('cursorTs')) || 0;
      const cursorId = fullUrl.searchParams.get('cursorId') || '';
      const search = fullUrl.searchParams.get('search') || '';
      const actionFilter = fullUrl.searchParams.get('action') || '';
      const adminIdFilter = fullUrl.searchParams.get('adminId') || '';
      const auditRes = await queryAdminAuditLogs({
        limit,
        offset,
        cursorTs,
        cursorId,
        search,
        action: actionFilter,
        adminId: adminIdFilter,
      });
      return sendJson(res, 200, auditRes);
    }

    if (url === '/api/server/telemetry' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, {
          success: false,
          error: authCheck.error || 'Требуется авторизация администратора',
        });
      }
      const fullUrl = new URL(req.url || url, 'http://localhost');
      const serverId = String(fullUrl.searchParams.get('serverId') || '').trim();
      const interval = String(fullUrl.searchParams.get('interval') || '24h').trim();
      const maxPoints = Math.max(24, Math.min(400, Number(fullUrl.searchParams.get('maxPoints')) || 240));
      const telemetryRes = await fetchServerTelemetryDownsampled({ serverId, interval, maxPoints });
      return sendJson(res, 200, telemetryRes);
    }

    if (url === '/api/server/restart-services' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, 403, { success: false, error: authCheck.error || 'Доступ разрешён только Старшему / Мастер-администратору' });
      }
      const result = await restartServerSubsystems();
      recordAdminAuditLog({
        admin: authCheck.admin,
        action: 'server:restart_services',
        targetType: 'server_config',
        targetId: 'services',
        targetLabel: 'Перезапуск подсистем сервера',
      }, req);
      return sendJson(res, 200, result);
    }

    if (url === '/api/servers' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const fullUrl = new URL(req.url || url, 'http://localhost');
      const refreshSql = fullUrl.searchParams.get('refresh') !== '0';
      const servers = await getAuthoritativeServersList({ refreshFromSql: refreshSql });
      return sendJson(res, 200, {
        success: true,
        servers: Array.isArray(servers) ? servers.map(sanitizeServerForClient) : [],
        timestamp: Date.now(),
        queue: serverTransactionQueue.getSnapshot(),
      });
    }

    if (url === '/api/chat-visibility-filter' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      return sendJson(res, 200, {
        success: true,
        config: getActiveChatVisibilityFilterConfig(),
        timestamp: Date.now(),
      });
    }

    if (url === '/api/chat-visibility-filter' && req.method === 'PUT') {
      const body = (await parseJsonBody(req)) || {};
      const authCheck = await verifyAdminPermission(req, body, 'master_only');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, {
          success: false,
          error: 'Настраивать фильтр видимости системных сообщений чата может только Главный (Мастер) администратор.',
        });
      }
      const incoming = body.config && typeof body.config === 'object' ? body.config : body;
      const mutRes = await mutateMariaDB({
        config: activeMariaConfig,
        action: 'saveChatVisibilityFilterConfig',
        payload: incoming,
        _viewerAdmin: authCheck.admin,
      });
      const savedConfig = mutRes?.config || getActiveChatVisibilityFilterConfig();
      if (!mutRes?.success) {
        cloudFailoverState.chatVisibilityFilterConfig = normalizeChatVisibilityFilterConfig({
          ...incoming,
          updatedAt: new Date().toISOString(),
          updatedBy: authCheck.admin?.nickname || authCheck.admin?.login || 'Master Admin',
        });
        cachedSyncSnapshot = null;
        broadcastRealtimeRconEvent(
          'chat_visibility_filter:updated',
          { config: cloudFailoverState.chatVisibilityFilterConfig },
          { source: 'master-admin' }
        );
      }
      recordAdminAuditLog(
        {
          admin: authCheck.admin,
          action: 'chat:visibility_filter_save',
          targetType: 'chat',
          targetId: 'chat_visibility_filter_config',
          targetLabel: 'Фильтр скрытия сообщений чата',
          details: `Правил: ${(savedConfig.rules || []).length}, активен: ${savedConfig.enabled ? 'да' : 'нет'}`,
        },
        req
      );
      return sendJson(res, 200, {
        success: true,
        config: savedConfig,
        failoverActive: Boolean(mutRes?.failoverActive),
      });
    }

    if (url === '/api/servers' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body, 'canManageServers');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Нет прав на добавление серверов' });
      }
      const result = await manageServerOnServer('add', body);
      if (result && result.success) {
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'server:add',
          targetType: 'arma_server',
          targetId: String(body?.id || ''),
          targetLabel: String(body?.name || body?.ip || 'Новый сервер'),
          details: `${body?.ip || ''}:${body?.port || 2302}`,
        }, req);
      }
      return sendJson(res, result.success ? 200 : 500, result);
    }

    if (url === '/api/servers/reorder' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body, 'canManageServers');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Нет прав на изменение порядка серверов' });
      }
      const result = await manageServerOnServer('reorder', body);
      if (result && result.success) {
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'server:reorder',
          targetType: 'arma_server',
          targetLabel: 'Порядок серверов',
          details: Array.isArray(body?.orderedIds) ? `${body.orderedIds.length} серв.` : '',
        }, req);
      }
      return sendJson(res, result.success ? 200 : 500, result);
    }

    if (url.startsWith('/api/servers/') && req.method === 'PUT') {
      const serverId = decodeURIComponent(url.slice('/api/servers/'.length));
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body, 'canManageServers', serverId);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Нет прав на изменение настроек сервера' });
      }
      if (authCheck.admin?.role !== 'master' && body && body.enabled !== undefined) {
        const existingSrv = (cloudFailoverState.servers || []).find((s) => String(s.id) === serverId);
        const prevEnabled = existingSrv ? existingSrv.enabled !== false : true;
        if (Boolean(body.enabled) !== prevEnabled) {
          return sendJson(res, 403, {
            success: false,
            error: 'Выключать и включать сервер может только Главный (Мастер) администратор.',
          });
        }
      }
      const result = await manageServerOnServer('update', { ...body, id: serverId });
      if (result && result.success) {
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'server:update',
          targetType: 'arma_server',
          targetId: serverId,
          targetLabel: String(body?.name || serverId),
          details: body?.enabled === false ? 'Отключён' : 'Настройки обновлены',
        }, req);
      }
      return sendJson(res, result.success ? 200 : 500, result);
    }

    if (url.startsWith('/api/servers/') && req.method === 'DELETE') {
      const serverId = decodeURIComponent(url.slice('/api/servers/'.length));
      const authCheck = await verifyAdminPermission(req, {}, ['canManageServers', 'canManageNodeConfig'], serverId);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Нет прав на удаление сервера' });
      }
      const existingSrv = (cloudFailoverState.servers || []).find((s) => String(s.id) === serverId);
      const boundNodeId = String(existingSrv?.nodeId || existingSrv?.nodeConfig?.nodeId || '').trim();
      if (boundNodeId) {
        // Отвязываем сервер от Watchdog ноды БЕЗ удаления файлов и БЕЗ остановки игрового процесса на диске
        await dispatchBridgeNodeCommand(
          boundNodeId,
          'detach_server',
          { serverId, stopProcess: false },
          8000
        ).catch(() => {});
      }
      const result = await manageServerOnServer('delete', { id: serverId });
      if (result && result.success) {
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'server:delete',
          targetType: 'arma_server',
          targetId: serverId,
          targetLabel: String(existingSrv?.name || serverId),
          details: 'Удалён из панели (файлы на диске ноды сохранены)',
        }, req);
      }
      return sendJson(res, result.success ? 200 : 500, {
        ...result,
        message: result?.success
          ? 'Сервер убран из панели. Файлы сервера, конфиги и моды на диске ноды НЕ удалены.'
          : result?.error || 'Ошибка удаления сервера из панели',
      });
    }

    if (url === '/api/tx/execute' && req.method === 'POST') {
      const body = (await parseJsonBody(req)) || {};
      const txOp = String(body.operationKey || body.type || '');
      let requiredTxPerm = null;
      let txServerId = '';
      if (txOp === 'rcon:command') {
        const cmdStr = Array.isArray(body.payload?.commands)
          ? body.payload.commands.join('; ')
          : String(body.payload?.command || '');
        requiredTxPerm = resolveRconCommandPermission(body.payload?.commands || cmdStr);
        txServerId = String(body.payload?.serverId || body.payload?.id || '').trim();
      } else if (txOp === 'rcon:inspect') {
        requiredTxPerm = 'canQueryServer';
        txServerId = String(body.payload?.serverId || body.payload?.id || '').trim();
      } else if (txOp === 'sql:mutate') {
        const act = String(body.payload?.action || '');
        requiredTxPerm = resolveMysqlMutatePermission(act);
        txServerId =
          act === 'saveServer' || act === 'deleteServer'
            ? String(body.payload?.payload?.serverId || body.payload?.payload?.id || '').trim()
            : '';
      }
      const authCheck = await verifyAdminPermission(req, body, requiredTxPerm, txServerId);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const result = await executeServerTransaction({ ...body, _viewerAdmin: authCheck.admin });
      return sendJson(res, result.success === false && !result.tx ? 500 : 200, result);
    }

    if (url === '/api/tx/cancel' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const cancelled = await serverTransactionQueue.cancelTransaction(
        String(body?.txId || ''),
        String(body?.reason || 'Отменено клиентом')
      );
      return sendJson(res, 200, { success: cancelled, txId: body?.txId || '' });
    }

    if (url === '/api/tx/status' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      return sendJson(res, 200, { success: true, queue: serverTransactionQueue.getSnapshot() });
    }

    if (url === '/api/rcon/connect-and-query' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const srvId = String(body?.serverId || body?.id || '').trim();
      const authCheck = await verifyAdminPermission(req, body || {}, 'canQueryServer', srvId);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Нет прав на опрос сервера' });
      }
      const targetSrv = srvId
        ? (cloudFailoverState.servers || []).find((s) => String(s.id) === srvId)
        : null;
      if (targetSrv && targetSrv.enabled === false && !body?.forceTestEnabled) {
        return sendJson(res, 200, {
          success: false,
          rconAuthenticated: false,
          a2sSuccess: false,
          status: 'disabled',
          rconError: 'Сервер выключен администратором',
          players: [],
          serverMessages: [],
          playerEvents: [],
          availableMissions: [],
          latencyMs: 0,
        });
      }
      const { promise } = serverTransactionQueue.enqueue({
        operationKey: 'rcon:inspect',
        label: `Опрос сервера ${body?.serverName || body?.ip || srvId || ''}`,
        command: `INSPECT ${srvId || `${body?.ip}:${body?.rconPort || body?.port || 2306}`}`,
        dedupeKey: `rcon:inspect:${srvId || `${body?.ip}:${body?.rconPort || body?.port || 2306}`}`,
        priority: normalizeExecutionPriority(body?.priority, 3),
        execute: async () => await connectAndInspectArmaServer(body),
      });
      const result = await promise;
      return sendJson(res, 200, result);
    }

    if (url === '/api/rcon/peek-events' && (req.method === 'GET' || req.method === 'POST')) {
      const body = req.method === 'POST' ? await parseJsonBody(req) : {};
      const authCheck = await verifyAdminPermission(req, body || {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      return sendJson(res, 200, peekRconLiveEvents(authCheck.admin?.role === 'master'));
    }

    if ((url === '/api/rcon/events-stream' || url === '/api/events/stream') && req.method === 'GET') {
      handleRconEventStreamSse(req, res);
      return true;
    }

    if (url === '/api/rcon/broadcast-event' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      broadcastRealtimeRconEvent(body.type || 'custom', body.data || body, body.meta || {});
      return sendJson(res, 200, { ok: true, timestamp: Date.now() });
    }

    if (url === '/api/rcon/command' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const srvId = String(body?.serverId || body?.id || '').trim();
      const cmdStr = Array.isArray(body?.commands) ? body.commands.join('; ') : String(body?.command || '');
      const requiredRconPerm = resolveRconCommandPermission(body?.commands || cmdStr);
      const authCheck = await verifyAdminPermission(req, body || {}, requiredRconPerm, srvId);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, {
          success: false,
          authenticated: false,
          error: authCheck.error || 'Недостаточно прав для выполнения RCON-команды',
        });
      }
      const { promise } = serverTransactionQueue.enqueue({
        operationKey: 'rcon:command',
        label: `RCON команда: ${cmdStr.slice(0, 60)}`,
        command: `RCON ${body?.serverId || body?.ip || ''}: ${cmdStr}`,
        dedupeKey: body?.dedupeKey || `rcon:cmd:${body?.serverId || body?.ip}:${cmdStr}:${Date.now()}`,
        priority: normalizeExecutionPriority(body?.priority, 4),
        execute: async () => await executeDirectRconCommand(body),
      });
      const result = await promise;
      const trimmedCmd = cmdStr.trim();
      const isReadOnlyPollCmd = /^(?:players|missions|bans)$/i.test(trimmedCmd);
      if (!isReadOnlyPollCmd && trimmedCmd && !body?.isAutomated) {
        const srvObj = (cloudFailoverState.servers || []).find((s) => s && String(s.id) === srvId);
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'rcon:command',
          targetType: 'arma_server',
          targetId: srvId || String(body?.ip || ''),
          targetLabel: srvObj?.name || srvId || String(body?.ip || 'Сервер'),
          details: `${trimmedCmd.slice(0, 300)} → ${result?.authenticated ? 'OK' : (result?.error || 'ERR')}`,
        }, req);
      }
      return sendJson(res, 200, result);
    }

    if (url === '/api/mysql/test' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const existingAdmins = await ensureServerAdminsFreshFromSql(1000).catch(() => []);
      if (Array.isArray(existingAdmins) && existingAdmins.length > 0) {
        const authCheck = await verifyAdminPermission(req, body || {}, 'master_or_senior');
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Требуются права Старшего или Мастер-администратора' });
        }
      }
      const result = await testAndInitMySQL(body);
      return sendJson(res, 200, result);
    }

    if (url === '/api/mysql/test-node' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Требуются права Старшего или Мастер-администратора' });
      }
      const result = await testSingleMySQLNode(body);
      return sendJson(res, 200, result);
    }

    if (url === '/api/mysql/sync' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const { promise } = serverTransactionQueue.enqueue({
        operationKey: 'sql:sync',
        label: 'Синхронизация базы данных SQL',
        command: 'SQL_SYNC',
        dedupeKey: `sql:sync:${authCheck.admin?.role === 'master' ? 'master' : authCheck.admin?.id || 'admin'}`,
        priority: normalizeExecutionPriority(body?.priority, 2),
        execute: async () => await syncMariaDB({ ...(body || {}), _viewerAdmin: authCheck.admin }),
      });
      const result = await promise;
      return sendJson(res, 200, result);
    }

    if (url === '/api/mysql/mutate' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const act = String(body?.action || '');
      const requiredMutatePerm = resolveMysqlMutatePermission(act);
      const mutateServerId = String(body?.payload?.serverId || body?.payload?.id || '').trim();
      const authCheck = await verifyAdminPermission(
        req,
        body || {},
        requiredMutatePerm,
        act === 'saveServer' || act === 'deleteServer' ? mutateServerId : ''
      );
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, {
          success: false,
          error: authCheck.error || `Недостаточно прав для SQL-операции (${act})`,
        });
      }
      if ((act === 'saveAdmin' || act === 'deleteAdmin' || act === 'updateAdminPermissions') && authCheck.admin?.role !== 'master') {
        const targetId = String(body?.payload?.id || '');
        const targetRole = String(body?.payload?.role || '');
        const existingTarget = (cloudFailoverState.adminAccounts || []).find((a) => String(a.id) === targetId);
        if (targetRole === 'master' || existingTarget?.role === 'master') {
          return sendJson(res, 403, {
            success: false,
            error: 'Изменение или создание Мастер-Администратора доступно только самому Мастер-Администратору',
          });
        }
      }
      if (act === 'saveServer' && authCheck.admin?.role !== 'master' && body?.payload && body.payload.enabled !== undefined) {
        const targetSrvId = String(body.payload.id || '').trim();
        const existingSrv = (cloudFailoverState.servers || []).find((s) => String(s.id) === targetSrvId);
        const prevEnabled = existingSrv ? existingSrv.enabled !== false : true;
        if (Boolean(body.payload.enabled) !== prevEnabled) {
          return sendJson(res, 403, {
            success: false,
            error: 'Выключать и включать сервер может только Главный (Мастер) администратор.',
          });
        }
      }
      const inferredPriority =
        act === 'saveServer' || act === 'deleteServer' || act === 'saveServerOrder'
          ? 5
          : act === 'addBan' || act === 'removeBan' || act === 'saveAdmin' || act === 'deleteAdmin'
          ? 4
          : act === 'recordTelemetry' || act === 'heartbeatAdmin'
          ? 1
          : 3;
      const { promise } = serverTransactionQueue.enqueue({
        operationKey: `sql:mutate:${act}`,
        label: `SQL операция: ${act || 'mutate'}`,
        command: `SQL_MUTATE ${act}`,
        dedupeKey:
          act === 'recordTelemetry' || act === 'heartbeatAdmin'
            ? `sql:mutate:${act}:${body?.payload?.serverId || body?.payload?.adminId || 'global'}`
            : `sql:mutate:${act}:${body?.payload?.id || ''}:${Date.now()}`,
        priority: normalizeExecutionPriority(body?.priority, inferredPriority),
        execute: async () => await mutateMariaDB({ ...(body || {}), _viewerAdmin: authCheck.admin }),
      });
      const result = await promise;
      const AUDITABLE_MUTATIONS = new Set([
        'addBan',
        'removeBan',
        'resetPlayerBansCount',
        'deleteBanHistoryEntry',
        'saveTask',
        'deleteTask',
        'toggleTask',
        'saveAutomatedTasksConfig',
        'saveChatVisibilityFilterConfig',
        'clearChatLogs',
        'deleteChatLog',
        'saveAdmin',
        'deleteAdmin',
        'updateAdminPermissions',
        'cleanDatabaseDuplicatesAndInvalidIps',
        'optimizeDatabaseTables',
        'clearTable',
        'clearAll',
        'saveForbiddenNicknamesConfig',
      ]);
      if (result && result.success !== false && AUDITABLE_MUTATIONS.has(act)) {
        const p = body?.payload || {};
        const targetLabel = String(
          p.playerName || p.title || p.nickname || p.login || p.tableName || p.serverName || p.serverId || p.id || ''
        ).slice(0, 200);
        const details =
          act === 'addBan'
            ? `Причина: ${p.reason || '—'} | Срок: ${p.duration || '—'}`
            : act === 'removeBan'
            ? `Разбан ID=${p.id || ''}`
            : act === 'saveTask'
            ? `Режим: ${p.mode || 'interval'} | ${p.enabled === false ? 'Выкл' : 'Вкл'}`
            : act === 'saveAutomatedTasksConfig'
            ? `Автосообщения: ${p.enableAutomatedTasks === false ? 'ОТКЛ' : 'ВКЛ'}`
            : act === 'updateAdminPermissions'
            ? `Роль: ${p.role || '—'}`
            : '';
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: `mysql:${act}`,
          targetType: act.includes('Ban') ? 'ban' : act.includes('Task') ? 'task' : act.includes('Admin') ? 'admin' : act.includes('Chat') ? 'chat' : 'database',
          targetId: String(p.id || p.adminId || p.playerGuid || p.serverId || ''),
          targetLabel: targetLabel || act,
          details,
        }, req);
      }
      return sendJson(res, 200, result);
    }

    if (url === '/api/system/compact-disk' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Требуются права Старшего или Мастер-администратора' });
      }
      const compacted = compactLocalDiskStorage();
      return sendJson(res, 200, compacted);
    }

    if (url === '/api/cloud-backup/status' && (req.method === 'GET' || req.method === 'POST')) {
      const body = req.method === 'POST' ? await parseJsonBody(req) : {};
      const authCheck = await verifyAdminPermission(req, body || {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const yaMeta = await checkYandexDiskPublicFolder(false);
      return sendJson(res, 200, {
        success: true,
        failoverActive: isMysqlFailoverActive,
        mysqlError: lastMysqlErrorText || null,
        yandexDiskUrl: activeMariaConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
        yandexFolderName: yaMeta.folderName || YANDEX_DISK_FOLDER_NAME,
        yandexVerified: yaMeta.verified,
        localYandexDiskDir: yaMeta.localYandexDiskDir || '',
        lastCloudSyncAt: lastCloudSyncAt || cloudFailoverState.updatedAt,
        encryptionStandard: 'AES-256-ENCv1',
        counts: getCloudStateCounts(),
      });
    }

    if (url === '/api/cloud-backup/sync' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, 'canManageBackups');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Нет прав на управление резервными копиями' });
      }
      if (body && (body.yandexDiskUrl || body.yandexOAuthToken !== undefined)) {
        updateActiveMariaConfig(body);
      }
      const yaMeta = await checkYandexDiskPublicFolder(true);
      await pullCloudFailoverSnapshot(true);
      const snap = await pushCloudFailoverSnapshot(cloudFailoverState, true);
      return sendJson(res, 200, {
        success: true,
        failoverActive: isMysqlFailoverActive,
        yandexDiskUrl: activeMariaConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
        yandexFolderName: yaMeta.folderName || YANDEX_DISK_FOLDER_NAME,
        yandexVerified: yaMeta.verified,
        localYandexDiskDir: yaMeta.localYandexDiskDir || '',
        lastCloudSyncAt: snap.updatedAt,
        encryptionStandard: 'AES-256-ENCv1',
        counts: getCloudStateCounts(),
        snapshot: snap,
      });
    }

    if (url === '/api/steam/resolve' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const result = await resolveSteamProfile(body);
      return sendJson(res, 200, result);
    }

    if (url === '/api/system/open-url' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const result = openExternalUrlOnHost(body.url);
      return sendJson(res, 200, result);
    }

    if (url === '/api/auth/client-info' && (req.method === 'POST' || req.method === 'GET')) {
      const result = await getClientConnectionInfo(req);
      return sendJson(res, 200, result);
    }

    if (url === '/api/auth/login' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await authenticateAdminOnServer(body, req);
      if (result && result.success && result.account) {
        recordAdminAuditLog({
          admin: result.account,
          action: 'auth:login',
          targetType: 'session',
          targetId: result.account.id,
          targetLabel: result.account.nickname || result.account.login,
          details: 'Успешный вход администратора',
        }, req);
      } else if (result && (result.statusCode === 401 || result.statusCode === 429)) {
        recordAdminAuditLog({
          admin: { id: '', login: String(body?.login || '').trim(), nickname: String(body?.login || '').trim(), role: '' },
          action: result.statusCode === 429 ? 'auth:rate_limited' : 'auth:login_failed',
          targetType: 'session',
          targetId: '',
          targetLabel: String(body?.login || '').trim() || 'unknown',
          details: String(result.error || 'Неудачная попытка входа'),
        }, req);
      }
      return sendJson(res, result.success ? 200 : (result.statusCode || 401), result);
    }

    if (url === '/api/auth/verify-session' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await verifyAdminSessionOnServer(body, req);
      return sendJson(res, result.success ? 200 : (result.statusCode || 401), result);
    }

    if (url === '/api/auth/first-login' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await completeFirstLoginOnServer(body, req);
      return sendJson(res, result.success ? 200 : (result.statusCode || 400), result);
    }

    if (url === '/api/auth/logout' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await logoutAdminOnServer(body, req);
      return sendJson(res, 200, result);
    }

    if (url === '/api/auth/admins' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const admins = await listServerAdmins();
      return sendJson(res, 200, { success: true, admins });
    }

    if (url === '/api/auth/admins' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Управление администраторами доступно только Старшему / Мастер-администратору' });
      }
      const result = await saveServerAdminRecord(body, authCheck.admin);
      if (result && result.success && result.admin) {
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'admin:create',
          targetType: 'admin',
          targetId: result.admin.id,
          targetLabel: `${result.admin.nickname || result.admin.login} (${result.admin.role})`,
        }, req);
      }
      return sendJson(res, result.success ? 200 : (result.statusCode || 400), result);
    }

    if (url.startsWith('/api/auth/admins/') && req.method === 'PUT') {
      const adminId = decodeURIComponent(url.slice('/api/auth/admins/'.length));
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Управление администраторами доступно только Старшему / Мастер-администратору' });
      }
      const result = await saveServerAdminRecord({ ...body, id: adminId }, authCheck.admin);
      if (result && result.success) {
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'admin:update',
          targetType: 'admin',
          targetId: adminId,
          targetLabel: `${result.admin?.nickname || body?.login || adminId}`,
          details: body?.role ? `Роль: ${body.role}` : '',
        }, req);
      }
      return sendJson(res, result.success ? 200 : (result.statusCode || 400), result);
    }

    if (url.startsWith('/api/auth/admins/') && req.method === 'DELETE') {
      const adminId = decodeURIComponent(url.slice('/api/auth/admins/'.length));
      const authCheck = await verifyAdminPermission(req, {}, 'master_or_senior');
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error || 'Удаление администраторов доступно только Старшему / Мастер-администратору' });
      }
      const result = await deleteServerAdminRecord(adminId, authCheck.admin);
      if (result && result.success) {
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'admin:delete',
          targetType: 'admin',
          targetId: adminId,
          targetLabel: adminId,
        }, req);
      }
      return sendJson(res, result.success ? 200 : (result.statusCode || 400), result);
    }



    // Dynamic Server Banner SVG & HTML Widget Generator for External Websites / Forums / Discord
    if ((url.startsWith('/api/banner/') || url.startsWith('/api/widget/')) && req.method === 'GET') {
      const fullUrl = new URL(req.url || url, 'http://localhost');
      const isWidget = url.startsWith('/api/widget/');
      const rawServerId = decodeURIComponent(
        url.replace(/^\/api\/(banner|widget)\//, '').replace(/\.(svg|png|html)$/i, '')
      );
      const theme = fullUrl.searchParams.get('theme') || 'tactical';
      const size = fullUrl.searchParams.get('size') || 'wide';
      const showIp = fullUrl.searchParams.get('ip') !== '0';
      const showGraph = fullUrl.searchParams.get('graph') !== '0';
      const showMission = fullUrl.searchParams.get('mission') !== '0';
      const customBrand = fullUrl.searchParams.get('brand') || 'ARMA COMMANDER';

      let serversList = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
      let telemetryList = Array.isArray(cloudFailoverState?.telemetryHistory) ? cloudFailoverState.telemetryHistory : [];
      try {
        const pool = await getMariaConnection(activeMariaConfig);
        const state = await readAllFromMariaDB(pool);
        if (Array.isArray(state.servers) && state.servers.length > 0) serversList = state.servers;
        if (Array.isArray(state.telemetryHistory)) telemetryList = state.telemetryHistory;
      } catch {
        // fallback to cloudFailoverState
      }

      const srv =
        serversList.find(
          (s) =>
            String(s.id).toLowerCase() === rawServerId.toLowerCase() ||
            String(s.name).toLowerCase() === rawServerId.toLowerCase()
        ) ||
        serversList[0] || {
          id: rawServerId || 'srv-1',
          name: fullUrl.searchParams.get('name') || 'Arma Server',
          ip: fullUrl.searchParams.get('srvIp') || '127.0.0.1',
          port: Number(fullUrl.searchParams.get('port')) || 2302,
          gameType: fullUrl.searchParams.get('game') || 'Arma 3',
          currentMap: fullUrl.searchParams.get('map') || 'Altis',
          mission: fullUrl.searchParams.get('missionName') || 'Cooperative Mission',
          playersOnline: Number(fullUrl.searchParams.get('players')) || 0,
          maxPlayers: Number(fullUrl.searchParams.get('max')) || 64,
          serverFps: 50,
          queryLatencyMs: 32,
          isOnline: true,
        };

      const srvTel = telemetryList
        .filter((t) => t.serverId === srv.id)
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(-24);

      const escapeXml = (str) =>
        String(str || '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&apos;');

      const palettes = {
        tactical: { bg1: '#070b14', bg2: '#0f172a', border: '#f59e0b', accent: '#fbbf24', bar1: '#10b981', bar2: '#f59e0b' },
        emerald: { bg1: '#041311', bg2: '#062822', border: '#10b981', accent: '#34d399', bar1: '#059669', bar2: '#34d399' },
        cyber: { bg1: '#080a1a', bg2: '#111836', border: '#06b6d4', accent: '#22d3ee', bar1: '#06b6d4', bar2: '#8b5cf6' },
        crimson: { bg1: '#16070b', bg2: '#290d15', border: '#f43f5e', accent: '#fb7185', bar1: '#f59e0b', bar2: '#f43f5e' },
      };
      const pal = palettes[theme] || palettes.tactical;

      const maxP = Math.max(1, Number(srv.maxPlayers) || 64);
      const curP = srv.isOnline ? Math.max(0, Number(srv.playersOnline) || 0) : 0;
      const pct = Math.min(100, Math.round((curP / maxP) * 100));
      const statusColor = srv.isOnline ? '#10b981' : '#f43f5e';
      const statusLabel = srv.isOnline ? 'ONLINE' : 'OFFLINE';

      let width = 728;
      let height = 120;
      if (size === 'standard') {
        width = 560;
        height = 95;
      } else if (size === 'compact') {
        width = 350;
        height = 24;
      }

      let svgOut = '';
      if (size === 'compact') {
        const barW = Math.round((pct / 100) * 70);
        svgOut = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" rx="6" fill="${pal.bg1}" stroke="${pal.border}" stroke-opacity="0.5"/>
  <circle cx="12" cy="12" r="4" fill="${statusColor}"/>
  <text x="22" y="16" fill="#ffffff" font-family="monospace, sans-serif" font-size="11" font-weight="bold">${escapeXml(String(srv.name).slice(0, 22))}</text>
  <text x="180" y="16" fill="#94a3b8" font-family="monospace" font-size="10">${escapeXml(srv.ip)}:${escapeXml(srv.port)}</text>
  <rect x="270" y="7" width="70" height="10" rx="5" fill="#1e293b"/>
  <rect x="270" y="7" width="${barW}" height="10" rx="5" fill="${pal.accent}"/>
  <text x="305" y="15" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="9" font-weight="bold">${curP}/${maxP}</text>
</svg>`;
      } else {
        const barFullW = width - 40;
        const barFillW = Math.max(4, Math.round((pct / 100) * barFullW));
        const pts = srvTel.length > 1
          ? srvTel.map((t, i) => {
              const x = width - 190 + Math.round((i / (srvTel.length - 1)) * 165);
              const y = 62 - Math.round((Math.min(maxP, t.playersOnline || 0) / maxP) * 34);
              return `${x},${y}`;
            }).join(' ')
          : `${width - 190},58 ${width - 135},46 ${width - 80},50 ${width - 25},${62 - Math.round((pct / 100) * 34)}`;

        svgOut = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${pal.bg1}"/>
      <stop offset="100%" stop-color="${pal.bg2}"/>
    </linearGradient>
    <linearGradient id="barGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="${pal.bar1}"/>
      <stop offset="100%" stop-color="${pal.bar2}"/>
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" rx="14" fill="url(#bgGrad)" stroke="${pal.border}" stroke-width="1.5" stroke-opacity="0.55"/>
  <circle cx="24" cy="26" r="5" fill="${statusColor}"/>
  <text x="36" y="30" fill="${pal.accent}" font-family="sans-serif" font-size="10" font-weight="bold" letter-spacing="1.2">${escapeXml(customBrand)} • ${escapeXml(srv.gameType || 'ARMA 3')} • ${statusLabel}</text>
  <text x="20" y="54" fill="#ffffff" font-family="sans-serif" font-size="${size === 'wide' ? '19' : '16'}" font-weight="800">${escapeXml(String(srv.name).slice(0, 38))}</text>
  <text x="20" y="74" fill="#cbd5e1" font-family="monospace, sans-serif" font-size="11">
    ${showIp ? `IP: ${escapeXml(srv.ip)}:${escapeXml(srv.port)}   |   ` : ''}Карта: ${escapeXml(srv.currentMap || 'Altis')}${showMission && srv.mission ? `   |   Миссия: ${escapeXml(String(srv.mission).slice(0, 30))}` : ''}
  </text>
  ${showGraph ? `
  <rect x="${width - 198}" y="16" width="178" height="52" rx="8" fill="#020617" fill-opacity="0.65" stroke="#1e293b"/>
  <text x="${width - 190}" y="28" fill="#64748b" font-family="sans-serif" font-size="9" font-weight="bold">ОНЛАЙН: ${curP} / ${maxP} (${pct}%)</text>
  <polyline fill="none" stroke="${pal.accent}" stroke-width="2" points="${pts}"/>
  ` : `
  <text x="${width - 20}" y="45" text-anchor="end" fill="#ffffff" font-family="monospace" font-size="20" font-weight="900">${curP} / ${maxP}</text>
  `}
  <rect x="20" y="${height - 24}" width="${barFullW}" height="10" rx="5" fill="#0f172a" stroke="#1e293b"/>
  <rect x="20" y="${height - 24}" width="${srv.isOnline ? barFillW : 0}" height="10" rx="5" fill="url(#barGrad)"/>
  <text x="${width - 20}" y="${height - 29}" text-anchor="end" fill="#94a3b8" font-family="monospace" font-size="10">Игроков: ${curP}/${maxP} (${pct}%) • FPS: ${srv.serverFps || 50} • Пинг: ${srv.queryLatencyMs || 28}мс</text>
</svg>`;
      }

      if (isWidget) {
        const htmlOut = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8"/>
<meta http-equiv="refresh" content="30"/>
<title>${escapeXml(srv.name)} — Мониторинг</title>
<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden;display:flex;align-items:center;justify-content:center;}</style>
</head>
<body>${svgOut}</body>
</html>`;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache, max-age=15',
        });
        res.end(htmlOut);
        return true;
      }

      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache, max-age=15',
      });
      res.end(svgOut);
      return true;
    }

    if ((url === '/api/auth/recovery-status' || url.startsWith('/api/auth/recovery-status?')) && req.method === 'GET') {
      const authCheck = await verifyMasterRecoveryAuthorization({}, req);
      const admins = await ensureServerAdminsFreshFromSql(1500);
      let sqlConnected = false;
      let sqlError = lastMysqlErrorText || null;
      try {
        const pool = await getMariaConnection(activeMariaConfig);
        if (pool) {
          await pool.query({ sql: 'SELECT 1', timeout: 2000 });
          sqlConnected = true;
          sqlError = null;
        }
      } catch (err) {
        sqlConnected = false;
        sqlError = err?.message || lastMysqlErrorText || 'MySQL недоступна';
      }
      const masterKeyInfo = ensureMasterRecoveryKeyFile();
      return sendJson(res, 200, {
        success: true,
        authorizedAsMaster: Boolean(authCheck.authorized),
        authMethod: authCheck.method || null,
        sqlConnected,
        sqlError: authCheck.authorized ? sqlError : (sqlConnected ? null : 'Требуется подтверждение ключа Старшего Администратора'),
        mysqlConfig: authCheck.authorized
          ? {
              host: activeMariaConfig.host || '127.0.0.1',
              port: Number(activeMariaConfig.port) || 3306,
              user: activeMariaConfig.user || 'root',
              database: activeMariaConfig.database || 'arma_commander',
              allowLocalOfflineMode: activeMariaConfig.allowLocalOfflineMode !== false,
            }
          : undefined,
        adminCount: admins.length,
        masterLogins: authCheck.authorized
          ? admins
              .filter((a) => a && (a.role === 'master' || a.is_master))
              .map((a) => String(a.login || '').trim())
              .filter(Boolean)
          : [],
        masterKeyFilePath: masterKeyInfo.filePath,
        dataDir: authCheck.authorized ? SERVER_DATA_DIR : undefined,
        configFiles: authCheck.authorized
          ? [
              CONFIG_FILE_PATH,
              SERVER_SETTINGS_FILE_PATH,
              SERVER_ADMINS_FILE_PATH,
              LOCAL_CLOUD_BACKUP_PATH,
              path.join(SERVER_DATA_DIR, 'db-config.vault'),
            ]
          : undefined,
      });
    }

    if (url === '/api/auth/verify-master-recovery' && req.method === 'POST') {
      const body = (await parseJsonBody(req)) || {};
      const authCheck = await verifyMasterRecoveryAuthorization(body, req);
      if (!authCheck.authorized) {
        return sendJson(res, 403, {
          success: false,
          authorized: false,
          error:
            authCheck.error ||
            'Неверный Мастер-ключ владельца. Доступ к сбросу и настройке БД разрешён только Старшему Администратору проекта.',
        });
      }
      const grantToken = issueMasterRecoveryGrantToken();
      return sendJson(res, 200, {
        success: true,
        authorized: true,
        method: authCheck.method,
        recoveryGrantToken: grantToken,
        message: 'Права Старшего Администратора подтверждены.',
      });
    }

    if (url === '/api/auth/master-recovery-key' && (req.method === 'GET' || req.method === 'POST')) {
      const body = req.method === 'POST' ? (await parseJsonBody(req)) || {} : {};
      const perm = await verifyAdminPermission(req, body, null);
      if (!perm.authorized || !perm.admin || perm.admin.role !== 'master') {
        return sendJson(res, 403, {
          success: false,
          error: 'Доступ запрещён: просмотр и перевыпуск аварийного Мастер-ключа доступны только Старшему Администратору (Master Admin).',
        });
      }
      const shouldRotate = req.method === 'POST' && Boolean(body?.regenerate);
      const keyData = ensureMasterRecoveryKeyFile(shouldRotate);
      return sendJson(res, 200, {
        success: true,
        masterRecoveryKey: keyData.key,
        filePath: keyData.filePath,
        regenerated: shouldRotate,
      });
    }

    if (url === '/api/auth/emergency-recovery' && req.method === 'POST') {
      const body = (await parseJsonBody(req)) || {};
      const result = await handleEmergencyServerRecovery(body, req);
      return sendJson(res, result.success ? 200 : (result.statusCode || 400), result);
    }

    if (url === '/api/nodes/create-token' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const authCheck = await verifyAdminPermission(req, body || {}, 'canManageNodeConfig');
      if (!authCheck.authorized) {
        return sendJson(res, 403, {
          success: false,
          error: authCheck.error || 'Forbidden: Insufficient permissions to generate node tokens',
          message: authCheck.error || 'Доступ запрещен: нет прав на настройку нод и генерацию токенов.',
        });
      }
      const nodeName = String((body && body.name) || 'Arma Node').trim() || 'Arma Node';
      const nodeId = `node-${crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(12).toString('hex')}`;
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      const createdBy = String((authCheck.admin && (authCheck.admin.login || authCheck.admin.id)) || 'master');
      const createdAtIso = new Date().toISOString();

      try {
        const regPath = path.resolve(process.cwd(), '.node-tokens.json');
        let existing = [];
        if (fs.existsSync(regPath)) {
          const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
          if (Array.isArray(parsed)) existing = parsed;
        }
        existing.push({ nodeId, name: nodeName, tokenHash, createdBy, createdAt: createdAtIso });
        atomicWriteFileSync(regPath, JSON.stringify(existing, null, 2), 'utf8');
      } catch {
        // ignore local registry write errors
      }

      try {
        const pool = await getMariaConnection().catch(() => null);
        if (pool) {
          await pool.query(`
            CREATE TABLE IF NOT EXISTS \`node_tokens\` (
              \`node_id\` VARCHAR(64) PRIMARY KEY,
              \`node_name\` VARCHAR(255) NOT NULL DEFAULT '',
              \`token_hash\` VARCHAR(128) NOT NULL,
              \`created_by\` VARCHAR(128) NULL,
              \`created_at\` DATETIME DEFAULT CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
          `);
          await pool.execute(
            `INSERT INTO \`node_tokens\` (\`node_id\`, \`node_name\`, \`token_hash\`, \`created_by\`)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE \`node_name\` = VALUES(\`node_name\`), \`token_hash\` = VALUES(\`token_hash\`)`,
            [nodeId, nodeName, tokenHash, createdBy]
          );
          await pool.execute(
            `INSERT IGNORE INTO \`node_settings\` (\`node_id\`, \`steam_credentials_json\`, \`last_heartbeat\`) VALUES (?, NULL, NOW())`,
            [nodeId]
          ).catch(() => {});
        }
      } catch {
        // keep local token registry even if MySQL is offline
      }

      const proto = String((req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim() || 'http';
      const host = String((req.headers && (req.headers['x-forwarded-host'] || req.headers['host'])) || `127.0.0.1:${getConfiguredServerPort() || 3000}`).split(',')[0].trim();
      return sendJson(res, 200, {
        success: true,
        nodeId,
        name: nodeName,
        token,
        serverUrl: `${proto}://${host}`,
        message: 'Токен ноды успешно сгенерирован. Сохраните его сейчас — он больше не будет показан!',
      });
    }

    if (url === '/api/nodes' && req.method === 'GET') {
      const authCheck = await verifyAdminPermission(req, {}, null);
      if (!authCheck.authorized) {
        return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error || 'Требуется авторизация' });
      }
      const nodesMap = new Map();
      const ensureNodeEntry = (nidRaw, extra = {}) => {
        const nid = String(nidRaw || '').trim();
        if (!nid) return;
        const prev = nodesMap.get(nid);
        if (!prev) {
          nodesMap.set(nid, {
            nodeId: nid,
            nodeName: extra.nodeName || '',
            connected: false,
            cpuLoad: 0,
            ramUsage: 0,
            uptime: 0,
            activeServers: [],
            hasSteamCredentials: Boolean(extra.hasSteamCredentials),
          });
        } else {
          if (extra.nodeName && !prev.nodeName) prev.nodeName = extra.nodeName;
          if (extra.hasSteamCredentials) prev.hasSteamCredentials = true;
        }
      };

      try {
        const regPath = path.resolve(process.cwd(), '.node-tokens.json');
        if (fs.existsSync(regPath)) {
          const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
          if (Array.isArray(parsed)) {
            for (const rec of parsed) {
              if (rec && rec.nodeId) {
                ensureNodeEntry(rec.nodeId, { nodeName: rec.name || '' });
              }
            }
          }
        }
      } catch {
        // ignore
      }

      const cachedServers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
      for (const srv of cachedServers) {
        if (!srv) continue;
        const nid = String(srv.nodeId || srv.nodeConfig?.nodeId || '').trim();
        if (nid) ensureNodeEntry(nid);
      }

      try {
        if (activeMariaConfig && activeMariaConfig.host) {
          const pool = await getMariaPool(activeMariaConfig, 2500);
          if (pool) {
            const [tokRows] = await pool.query('SELECT `node_id`, `node_name` FROM `node_tokens`').catch(() => [[]]);
            if (Array.isArray(tokRows)) {
              for (const r of tokRows) {
                if (r?.node_id) ensureNodeEntry(r.node_id, { nodeName: r.node_name || '' });
              }
            }
            const [setRows] = await pool.query('SELECT `node_id`, `steam_credentials_json` FROM `node_settings`').catch(() => [[]]);
            if (Array.isArray(setRows)) {
              for (const r of setRows) {
                if (!r?.node_id) continue;
                let hasCreds = false;
                if (r.steam_credentials_json) {
                  try {
                    const parsedCred = typeof r.steam_credentials_json === 'string'
                      ? JSON.parse(r.steam_credentials_json)
                      : r.steam_credentials_json;
                    if (parsedCred?.login) hasCreds = true;
                  } catch {}
                }
                ensureNodeEntry(r.node_id, {
                  hasSteamCredentials: hasCreds,
                });
              }
            }
            const [srvRows] = await pool.query('SELECT DISTINCT `node_id` FROM `arma_servers` WHERE `node_id` IS NOT NULL AND `node_id` != ""').catch(() => [[]]);
            if (Array.isArray(srvRows)) {
              for (const r of srvRows) {
                if (r?.node_id) ensureNodeEntry(r.node_id);
              }
            }
          }
        }
      } catch {
        // ignore transient DB read errors
      }

      const nowMs = Date.now();
      for (const [nid, info] of connectedBridgeNodes.entries()) {
        const wsOpen = Boolean(info.ws && info.ws.readyState === 1);
        const httpAlive = Boolean(info.lastSeen && nowMs - Number(info.lastSeen) <= 35000);
        const creds = bridgeNodeSteamCredentials.get(nid);
        const existing = nodesMap.get(nid) || {};
        nodesMap.set(nid, {
          ...existing,
          nodeId: nid,
          connected: wsOpen || httpAlive,
          cpuLoad: Number(info.cpuLoad) || 0,
          ramUsage: Number(info.ramUsage) || 0,
          uptime: Number(info.uptime) || 0,
          activeServers: Array.isArray(info.activeServers) ? info.activeServers : [],
          hasSteamCredentials: Boolean((creds && creds.login) || existing.hasSteamCredentials),
        });
      }

      const list = Array.from(nodesMap.values()).sort((a, b) => {
        if (a.connected !== b.connected) return a.connected ? -1 : 1;
        return String(a.nodeId).localeCompare(String(b.nodeId));
      });
      return sendJson(res, 200, {
        success: true,
        message: `Найдено узлов: ${list.length}`,
        data: list,
      });
    }

    if (url === '/api/nodes/sync-batch' && req.method === 'POST') {
      const body = (await parseJsonBody(req)) || {};
      const nodeId = String(body.nodeId || '').trim();
      const token = String(body.token || '').trim();
      if (!nodeId) {
        return sendJson(res, 400, {
          success: false,
          serverTime: Date.now(),
          commands: [],
          message: 'Не указан nodeId в пакетном запросе.',
        });
      }
      const ok = await verifyBridgeNodeToken(nodeId, token);
      if (!ok) {
        return sendJson(res, 403, {
          success: false,
          serverTime: Date.now(),
          commands: [],
          message: `Неверный токен авторизации для ноды "${nodeId}".`,
        });
      }

      const prev = connectedBridgeNodes.get(nodeId);
      const wasConnected = Boolean(
        prev &&
          ((prev.ws && prev.ws.readyState === 1) ||
            (prev.lastSeen && Date.now() - Number(prev.lastSeen) <= 35000))
      );

      const rawStatus = body.telemetry || body.status;
      const st = rawStatus && typeof rawStatus === 'object' ? rawStatus : null;
      connectedBridgeNodes.set(nodeId, {
        ...(prev || {}),
        cpuLoad: st ? Math.min(100, Math.max(0, Number(st.cpuLoad) || 0)) : Number(prev?.cpuLoad) || 0,
        ramUsage: st ? Math.min(100, Math.max(0, Number(st.ramUsage) || 0)) : Number(prev?.ramUsage) || 0,
        uptime: st ? Math.max(0, Number(st.uptime) || 0) : Number(prev?.uptime) || 0,
        activeServers:
          st && Array.isArray(st.activeServers)
            ? st.activeServers.map((s) => String(s))
            : Array.isArray(prev?.activeServers)
            ? prev.activeServers
            : [],
        lastSeen: Date.now(),
      });

      if (Array.isArray(body.results)) {
        for (const r of body.results) {
          if (r && r.commandId) {
            const pending = pendingBridgeNodeCommands.get(r.commandId);
            if (pending) {
              clearTimeout(pending.timer);
              pendingBridgeNodeCommands.delete(r.commandId);
              pending.resolve({
                success: Boolean(r.success),
                message: r.message || '',
                data: r.data ?? null,
              });
            }
          }
        }
      }

      if (Array.isArray(body.events)) {
        for (const ev of body.events) {
          if (!ev || typeof ev !== 'object') continue;
          recordBridgeNodeEvent(nodeId, ev);
        }
      }

      if (!wasConnected) {
        const allServers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
        const autoServers = allServers.filter(
          (s) =>
            String(s?.nodeId || s?.nodeConfig?.nodeId || '').trim() === nodeId &&
            s?.isAutoStart !== false
        );
        if (autoServers.length > 0) {
          enqueueBridgeNodeHttpCommand(nodeId, {
            type: 'command',
            commandId: `cmd-autostart-${Date.now()}`,
            action: 'sync_start_servers',
            payload: { servers: autoServers },
          });
        }
      }

      const queued = queuedBridgeNodeHttpCommands.get(nodeId) || [];
      queuedBridgeNodeHttpCommands.set(nodeId, []);
      const clusterEndpoints =
        typeof serverCluster?.getNodeFailoverEndpoints === 'function'
          ? serverCluster.getNodeFailoverEndpoints()
          : { primaryUrl: '', failoverUrls: [], revision: Date.now() };

      return sendJson(res, 200, {
        success: true,
        serverTime: Date.now(),
        commands: queued,
        cluster: clusterEndpoints,
      });
    }

    if (url === '/api/nodes/batch-command' && req.method === 'POST') {
      const body = (await parseJsonBody(req)) || {};
      const authCheck = await verifyAdminPermission(req, body, [
        'canControlNodes',
        'canManageNodeConfig',
      ]);
      if (!authCheck.authorized) {
        return sendJson(res, 403, {
          success: false,
          error: authCheck.error || 'Недостаточно прав для пакетного управления нодами',
          message: authCheck.error || 'Недостаточно прав для пакетного управления нодами',
        });
      }
      const rawItems = Array.isArray(body.commands) ? body.commands.slice(0, 25) : [];
      if (rawItems.length === 0) {
        return sendJson(res, 400, {
          success: false,
          message: 'Передайте непустой массив commands (до 25 команд в пакете).',
        });
      }
      const results = await Promise.all(
        rawItems.map(async (item) => {
          const targetNodeId = String(item?.nodeId || body.nodeId || '').trim();
          const action = String(item?.action || '').trim();
          if (!targetNodeId || !action) {
            return { nodeId: targetNodeId, action, success: false, message: 'Пропущен nodeId или action' };
          }
          const cmdRes = await dispatchBridgeNodeCommand(
            targetNodeId,
            action,
            item?.payload ?? {},
            Number(item?.timeoutMs) || 20000
          );
          return {
            nodeId: targetNodeId,
            action,
            success: Boolean(cmdRes?.success),
            message: cmdRes?.message || '',
            data: cmdRes?.data ?? null,
          };
        })
      );
      const okCount = results.filter((r) => r.success).length;
      return sendJson(res, 200, {
        success: okCount > 0,
        message: `Пакет команд выполнен: успешно ${okCount} из ${results.length}.`,
        data: { results },
      });
    }

    if (url === '/api/servers/batch-action' && req.method === 'POST') {
      const body = (await parseJsonBody(req)) || {};
      const items = Array.isArray(body.items) ? body.items.slice(0, 25) : [];
      if (items.length === 0) {
        return sendJson(res, 400, {
          success: false,
          message: 'Передайте массив items для пакетного выполнения.',
        });
      }
      const allServers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
      const results = await Promise.all(
        items.map(async (item) => {
          const srvId = String(item?.serverId || '').trim();
          const action = String(item?.action || body.action || '').trim();
          if (!srvId || !action) {
            return { serverId: srvId, action, success: false, message: 'Не указан serverId или action' };
          }
          const isStopAction = action === 'stop' || action === 'stop_server';
          const permCheck = await verifyAdminPermission(
            req,
            body,
            isStopAction ? 'master_only' : ['canControlNodes', 'canManageNodeConfig'],
            srvId
          );
          if (!permCheck.authorized) {
            return {
              serverId: srvId,
              action,
              success: false,
              message: isStopAction
                ? 'Выключать и останавливать сервер может только Главный (Мастер) администратор.'
                : permCheck.error || `Нет прав для сервера ${srvId}`,
            };
          }
          const srv = allServers.find((s) => String(s.id) === srvId);
          const resolvedNodeId = String(
            item?.nodeId || body.nodeId || srv?.nodeId || srv?.nodeConfig?.nodeId || ''
          ).trim();
          if (!resolvedNodeId) {
            return { serverId: srvId, action, success: false, message: 'Не привязан nodeId' };
          }
          const cmdRes = await dispatchBridgeNodeCommand(
            resolvedNodeId,
            action,
            {
              serverId: srvId,
              id: srvId,
              ...(srv?.nodeConfig || {}),
              ...(srv || {}),
              ...(item?.payload || {}),
            },
            20000
          );
          return {
            serverId: srvId,
            nodeId: resolvedNodeId,
            action,
            success: Boolean(cmdRes?.success),
            message: cmdRes?.message || '',
            data: cmdRes?.data ?? null,
          };
        })
      );
      const okCount = results.filter((r) => r.success).length;
      return sendJson(res, 200, {
        success: okCount > 0,
        message: `Пакетная операция завершена: успешно ${okCount} из ${results.length}.`,
        data: { results },
      });
    }

    const nodeDirectMatch = url.match(
      /^\/api\/nodes\/([^/]+)\/(steam-credentials|steamcmd-logs|steam-guard|diagnostics|firewall|discover-servers|attach-server|install-server)$/
    );
    if (nodeDirectMatch) {
      const targetNodeId = decodeURIComponent(nodeDirectMatch[1]);
      const subOp = nodeDirectMatch[2];
      const body = req.method === 'GET' ? {} : (await parseJsonBody(req)) || {};
      const requiredNodePerm =
        subOp === 'install-server' || subOp === 'attach-server' || subOp === 'firewall' || subOp === 'steam-credentials'
          ? ['canManageNodeConfig', 'canManageServers']
          : ['canControlNodes', 'canManageNodeConfig', 'canManageServers'];
      const authCheck = await verifyAdminPermission(req, body, requiredNodePerm);
      if (!authCheck.authorized) {
        return sendJson(res, 403, {
          success: false,
          error: authCheck.error || 'Недостаточно прав для управления узлом',
          message: authCheck.error || 'Недостаточно прав для управления узлом',
        });
      }

      if (subOp === 'steam-credentials' && req.method === 'PUT') {
        const login = String(body.login || '').trim();
        const password = String(body.password || '');
        if (!login) {
          return sendJson(res, 400, { success: false, message: 'Укажите логин Steam.' });
        }
        bridgeNodeSteamCredentials.set(targetNodeId, {
          login,
          password,
          updatedAt: new Date().toISOString(),
        });
        return sendJson(res, 200, {
          success: true,
          message: `Учетные данные Steam сохранены для узла "${targetNodeId}".`,
          data: { nodeId: targetNodeId, login },
        });
      }

      if (subOp === 'steamcmd-logs' && req.method === 'GET') {
        const state = bridgeNodeSteamLogs.get(targetNodeId) || {
          lines: [],
          percent: 0,
          guardRequired: false,
          guardType: 'unknown',
          updatedAt: '',
        };
        return sendJson(res, 200, {
          success: true,
          data: {
            ...state,
            logs: Array.isArray(state.lines) ? state.lines : [],
          },
        });
      }

      if (subOp === 'steam-guard' && req.method === 'POST') {
        const code = String(body.code || '').trim();
        const cmdRes = await dispatchBridgeNodeCommand(targetNodeId, 'submit_steam_guard', { code });
        return sendJson(res, cmdRes.success ? 200 : 500, cmdRes);
      }

      if (subOp === 'diagnostics' && req.method === 'POST') {
        const cmdRes = await dispatchBridgeNodeCommand(targetNodeId, 'check_environment', body);
        return sendJson(res, cmdRes.success ? 200 : 500, cmdRes);
      }

      if (subOp === 'firewall' && req.method === 'POST') {
        const cmdRes = await dispatchBridgeNodeCommand(targetNodeId, 'configure_firewall', body);
        return sendJson(res, cmdRes.success ? 200 : 500, cmdRes);
      }

      if (subOp === 'discover-servers' && req.method === 'POST') {
        const cmdRes = await dispatchBridgeNodeCommand(
          targetNodeId,
          'discover_existing_servers',
          {
            scanPaths: Array.isArray(body.scanPaths) ? body.scanPaths : [],
            includeStoppedFolders: body.includeStoppedFolders !== false,
          },
          25000
        );
        if (!cmdRes.success) {
          return sendJson(res, 500, cmdRes);
        }
        const existingServers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
        const discovered = Array.isArray(cmdRes.data?.servers) ? cmdRes.data.servers : [];
        const enriched = discovered.map((item) => {
          const itemPathNorm = String(item.installPath || '').replace(/[\\/]+$/, '').toLowerCase();
          const itemPort = Number(item.port) || 0;
          const cacheKey = `${targetNodeId}::${itemPathNorm || `pid:${item.pid || ''}`}`;
          if (Number(item.rconPort || 0) > 0 || !isMaskedSecretPlaceholder(item.rconPassword)) {
            discoveredBridgeServerSecretsCache.set(cacheKey, {
              rconPort: Number(item.rconPort || 0),
              rconPassword: String(item.rconPassword || ''),
              cachedAt: Date.now(),
            });
          }
          const matched =
            (item.attachedServerId
              ? existingServers.find((s) => String(s.id) === String(item.attachedServerId))
              : null) ||
            existingServers.find((s) => {
              const sNode = String(s.nodeId || s.nodeConfig?.nodeId || '').trim();
              const sPath = String(s.installPath || s.nodeConfig?.installPath || '').replace(/[\\/]+$/, '').toLowerCase();
              const sPort = Number(s.port) || 0;
              if (sNode === targetNodeId && itemPathNorm && sPath && sPath === itemPathNorm) return true;
              if (sNode === targetNodeId && itemPort > 0 && sPort === itemPort) return true;
              return false;
            });
          const safeCmdLine =
            typeof item.commandLine === 'string'
              ? item.commandLine.replace(/(-(?:password|adminPassword|rconPassword)\s*=?\s*)(\S+)/gi, '$1***')
              : item.commandLine;
          return {
            ...item,
            rconPort: 0,
            rconPassword: '',
            hasRconPort: Number(item.rconPort || 0) > 0,
            hasRconPassword: !isMaskedSecretPlaceholder(item.rconPassword),
            commandLine: safeCmdLine,
            linkedServerId: matched ? String(matched.id) : item.attachedServerId || null,
            linkedServerName: matched ? String(matched.name || matched.id) : null,
          };
        });
        return sendJson(res, 200, {
          success: true,
          message: cmdRes.message || `Обнаружено серверов на ноде: ${enriched.length}`,
          data: {
            nodeId: targetNodeId,
            servers: enriched,
            scannedAt: new Date().toISOString(),
          },
        });
      }

      if (subOp === 'attach-server' && req.method === 'POST') {
        const requestedServerId = String(body.serverId || '').trim();
        const existingServers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
        const existingSrv = requestedServerId
          ? existingServers.find((s) => String(s.id) === requestedServerId)
          : null;
        const srvId = requestedServerId || `server-node-${Date.now()}`;
        const requestedPid = Number(body.pid) || 0;
        const preserveExisting = Boolean(existingSrv && body.preserveExistingConnection !== false);
        const initialInstallPath = String(
          body.installPath || existingSrv?.installPath || existingSrv?.nodeConfig?.installPath || ''
        ).trim();
        if (!initialInstallPath && !requestedPid) {
          return sendJson(res, 400, {
            success: false,
            message: 'Укажите путь к папке установленного сервера (installPath) или выберите запущенный процесс (PID).',
          });
        }
        const attachCacheKey = `${targetNodeId}::${String(initialInstallPath || '').replace(/[\\/]+$/, '').toLowerCase() || `pid:${requestedPid || ''}`}`;
        const cachedDiscoveredSecrets = discoveredBridgeServerSecretsCache.get(attachCacheKey) || null;
        const incomingAttachRconPort = Number(body.rconPort || 0) > 0 ? Number(body.rconPort) : (cachedDiscoveredSecrets?.rconPort || 0);
        const incomingAttachRconPass = !isMaskedSecretPlaceholder(body.rconPassword)
          ? String(body.rconPassword)
          : (cachedDiscoveredSecrets?.rconPassword || '');
        const attachRes = await dispatchBridgeNodeCommand(
          targetNodeId,
          'attach_existing_server',
          {
            serverId: srvId,
            pid: requestedPid || undefined,
            installPath: initialInstallPath,
            modsPath: String(body.modsPath || existingSrv?.modsPath || existingSrv?.nodeConfig?.modsPath || initialInstallPath).trim(),
            executable: String(body.executable || existingSrv?.nodeConfig?.executable || '').trim(),
            gameType: String(body.gameType || existingSrv?.nodeConfig?.gameType || existingSrv?.gameType || 'arma3').trim(),
            port: Number(preserveExisting ? (existingSrv?.port || body.port) : (body.port || existingSrv?.port)) || 2302,
            rconPort: Number(preserveExisting ? (existingSrv?.rconPort || incomingAttachRconPort) : (incomingAttachRconPort || existingSrv?.rconPort)) || 2306,
            rconPassword: String(preserveExisting ? (existingSrv?.rconPassword || incomingAttachRconPass || '') : (incomingAttachRconPass || existingSrv?.rconPassword || '')),
            configFile: String(body.configFile || existingSrv?.nodeConfig?.configFile || 'server.cfg').trim(),
            basicCfgFile: String(body.basicCfgFile || existingSrv?.nodeConfig?.basicCfgFile || 'basic.cfg').trim(),
            profilesPath: String(body.profilesPath || existingSrv?.nodeConfig?.profilesPath || 'profiles').trim(),
            bePath: String(body.bePath || existingSrv?.nodeConfig?.bePath || '').trim(),
            mods: Array.isArray(body.mods) && body.mods.length > 0 ? body.mods : (existingSrv?.nodeConfig?.mods || []),
            serverMods: Array.isArray(body.serverMods) && body.serverMods.length > 0 ? body.serverMods : (existingSrv?.nodeConfig?.serverMods || []),
            isAutoStart: body.isAutoStart !== false,
          },
          20000
        );
        if (!attachRes.success) {
          return sendJson(res, 500, attachRes);
        }

        const resolvedInstallPath = String(
          attachRes.data?.installPath || initialInstallPath || existingSrv?.installPath || existingSrv?.nodeConfig?.installPath || ''
        ).trim();
        const resolvedModsPath = String(
          body.modsPath || existingSrv?.modsPath || existingSrv?.nodeConfig?.modsPath || resolvedInstallPath
        ).trim();

        const imported = attachRes.data?.importedConfig || {};
        const importedDetailed = imported.detailedSettings || {};
        const resolvedPort = preserveExisting
          ? Number(existingSrv?.port || attachRes.data?.port || imported.port || body.port) || 2302
          : Number(body.port || attachRes.data?.port || imported.port || existingSrv?.port) || 2302;
        const resolvedRconPort = preserveExisting
          ? Number(existingSrv?.rconPort || imported.rconPort || body.rconPort) || 2306
          : Number(body.rconPort || imported.rconPort || existingSrv?.rconPort) || 2306;
        const resolvedRconPass = preserveExisting
          ? String(existingSrv?.rconPassword || imported.rconPassword || body.rconPassword || '')
          : String(body.rconPassword || imported.rconPassword || existingSrv?.rconPassword || '');
        const resolvedName = String(
          preserveExisting
            ? (existingSrv?.name || importedDetailed.serverName || body.name || `Сервер ${targetNodeId}:${resolvedPort}`)
            : (body.name || importedDetailed.serverName || existingSrv?.name || `Сервер ${targetNodeId}:${resolvedPort}`)
        ).trim();
        const resolvedIp = preserveExisting
          ? (resolveValidatedServerIpNode(existingSrv?.ip, existingSrv?.encryptedIp, body.ip, '127.0.0.1') || '127.0.0.1')
          : (resolveValidatedServerIpNode(body.ip, existingSrv?.ip, existingSrv?.encryptedIp, '127.0.0.1') || '127.0.0.1');
        const rawGameTypeStr = String(
          preserveExisting
            ? (existingSrv?.gameType || body.gameType || imported.gameType || 'arma3')
            : (body.gameType || imported.gameType || existingSrv?.gameType || 'arma3')
        ).toLowerCase();
        const resolvedGameType = rawGameTypeStr.includes('arma 2') || rawGameTypeStr.includes('arma2')
          ? 'Arma 2'
          : rawGameTypeStr.includes('reforger')
          ? 'Arma Reforger'
          : 'Arma 3';
        const resolvedGameProfile = resolvedGameType === 'Arma 2'
          ? 'arma2oa'
          : resolvedGameType === 'Arma Reforger'
          ? 'reforger'
          : 'arma3';
        const nextNodeConfig = {
          ...(existingSrv?.nodeConfig || {}),
          nodeId: targetNodeId,
          installPath: resolvedInstallPath,
          modsPath: resolvedModsPath,
          executable: String(body.executable || attachRes.data?.executable || existingSrv?.nodeConfig?.executable || '').trim(),
          gameType: resolvedGameProfile,
          port: resolvedPort,
          rconPort: resolvedRconPort,
          rconPassword: resolvedRconPass,
          configFile: String(body.configFile || imported.configFile || existingSrv?.nodeConfig?.configFile || 'server.cfg'),
          basicCfgFile: String(body.basicCfgFile || imported.basicCfgFile || existingSrv?.nodeConfig?.basicCfgFile || 'basic.cfg'),
          profilesPath: String(body.profilesPath || imported.profilesPath || existingSrv?.nodeConfig?.profilesPath || 'profiles'),
          bePath: String(body.bePath || imported.bePath || existingSrv?.nodeConfig?.bePath || ''),
          isAutoStart: body.isAutoStart !== false,
          mods: Array.isArray(body.mods) && body.mods.length > 0 ? body.mods : (imported.mods || existingSrv?.nodeConfig?.mods || []),
          serverMods: Array.isArray(body.serverMods) && body.serverMods.length > 0 ? body.serverMods : (imported.serverMods || existingSrv?.nodeConfig?.serverMods || []),
          detailedSettings: {
            ...(existingSrv?.nodeConfig?.detailedSettings || {}),
            ...importedDetailed,
            serverName: resolvedName,
            manageCfgs: false, // По умолчанию НЕ перезаписываем конфиги существующего живого сервера без явного разрешения
          },
          basicCfgSettings: imported.basicCfgSettings || existingSrv?.nodeConfig?.basicCfgSettings,
          missions: Array.isArray(imported.missions) ? imported.missions : existingSrv?.nodeConfig?.missions,
        };

        const serverRecord = {
          ...(existingSrv || {}),
          id: srvId,
          name: resolvedName,
          ip: resolvedIp,
          port: resolvedPort,
          rconPort: resolvedRconPort,
          rconPassword: resolvedRconPass,
          maxPlayers: Number(
            preserveExisting
              ? (existingSrv?.maxPlayers || importedDetailed.playerLimit || body.maxPlayers)
              : (body.maxPlayers || importedDetailed.playerLimit || existingSrv?.maxPlayers)
          ) || 64,
          gameType: resolvedGameType,
          enabled: existingSrv ? existingSrv.enabled !== false : true,
          nodeId: targetNodeId,
          installPath: resolvedInstallPath,
          modsPath: resolvedModsPath,
          isAutoStart: body.isAutoStart !== false,
          nodeConfig: nextNodeConfig,
          allowNew: !existingSrv,
          isExplicitAdminSave: true,
          skipRconProbe: true,
        };

        const manageRes = await manageServerOnServer(existingSrv ? 'update' : 'add', serverRecord);
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'node:attach_server',
          targetType: 'arma_server',
          targetId: srvId,
          targetLabel: resolvedName,
          details: `Нода=${targetNodeId}, путь=${resolvedInstallPath || '(по PID)'}${attachRes.data?.pid ? `, PID=${attachRes.data.pid}` : ''}`,
        }, req);

        return sendJson(res, manageRes?.success !== false ? 200 : 500, {
          success: manageRes?.success !== false,
          message: attachRes.message || `Сервер "${resolvedName}" успешно подключён к ноде "${targetNodeId}" без перезапуска.`,
          data: {
            serverId: srvId,
            server: sanitizeServerForClient(manageRes?.server || serverRecord),
            attachedPid: attachRes.data?.pid || null,
            importedConfig: sanitizeNodeConfigForClient(imported),
          },
        });
      }

      if (subOp === 'install-server' && req.method === 'POST') {
        const srvId = String(body.serverId || `server-clean-${Date.now()}`).trim();
        const installPath = String(body.installPath || '').trim();
        if (!installPath) {
          return sendJson(res, 400, {
            success: false,
            message: 'Укажите целевую папку установки сервера (installPath).',
          });
        }
        const savedCreds = bridgeNodeSteamCredentials.get(targetNodeId);
        const steamLogin = String(body.steamLogin || savedCreds?.login || 'anonymous').trim() || 'anonymous';
        const steamPassword = String(
          body.steamPassword !== undefined && body.steamPassword !== ''
            ? body.steamPassword
            : steamLogin === savedCreds?.login
            ? savedCreds?.password || ''
            : ''
        );

        bridgeNodeSteamLogs.set(targetNodeId, {
          lines: [`[${new Date().toLocaleTimeString('ru-RU')}] Запуск чистой установки сервера в ${installPath}...`],
          percent: 1,
          guardRequired: false,
          guardType: 'unknown',
          updatedAt: new Date().toISOString(),
        });

        const gameProfile = String(body.gameType || 'arma3').toLowerCase().includes('arma2') ? 'arma2oa' : 'arma3';
        const appId = Number(body.appId) || (gameProfile === 'arma2oa' ? 33930 : 233780);
        const resolvedPort = Number(body.port) || 2302;
        const resolvedRconPort = Number(body.rconPort) || 2306;
        const resolvedRconPassword = String(body.rconPassword || `armaRcon${Math.floor(1000 + Math.random() * 9000)}`);
        const resolvedName = String(body.name || (gameProfile === 'arma2oa' ? 'Arma 2 OA Server' : 'Arma 3 Server')).trim();
        const resolvedModsPath = String(body.modsPath || installPath).trim();
        const workshopModIds = Array.isArray(body.workshopModIds)
          ? body.workshopModIds.map((x) => String(x).trim()).filter((x) => /^\d+$/.test(x))
          : [];

        const installRes = await dispatchBridgeNodeCommand(
          targetNodeId,
          'install_clean_server',
          {
            serverId: srvId,
            name: resolvedName,
            installPath,
            modsPath: resolvedModsPath,
            gameType: gameProfile,
            appId,
            branch: String(body.branch || 'public').trim(),
            branchPassword: String(body.branchPassword || ''),
            validate: body.validate !== false,
            port: resolvedPort,
            rconPort: resolvedRconPort,
            rconPassword: resolvedRconPassword,
            maxPlayers: Number(body.maxPlayers) || 64,
            configFile: String(body.configFile || 'server.cfg').trim(),
            basicCfgFile: String(body.basicCfgFile || 'basic.cfg').trim(),
            profilesPath: String(body.profilesPath || 'profiles').trim(),
            bePath: String(body.bePath || 'battleye').trim(),
            steamLogin,
            steamPassword,
            workshopModIds,
            autoStartAfterInstall: Boolean(body.autoStartAfterInstall),
          },
          900000 // до 15 минут на загрузку SteamCMD
        );

        if (!installRes.success) {
          return sendJson(res, 500, installRes);
        }

        const resolvedIp = resolveValidatedServerIpNode(body.ip, '127.0.0.1') || '127.0.0.1';
        const nextNodeConfig = {
          nodeId: targetNodeId,
          installPath,
          modsPath: resolvedModsPath,
          gameType: gameProfile,
          port: resolvedPort,
          rconPort: resolvedRconPort,
          rconPassword: resolvedRconPassword,
          configFile: String(body.configFile || 'server.cfg').trim(),
          basicCfgFile: String(body.basicCfgFile || 'basic.cfg').trim(),
          profilesPath: String(body.profilesPath || 'profiles').trim(),
          bePath: String(body.bePath || 'battleye').trim(),
          isAutoStart: body.isAutoStart !== false,
          executable: installRes.data?.executable || (gameProfile === 'arma2oa' ? 'arma2oaserver.exe' : 'arma3server_x64.exe'),
          mods: Array.isArray(installRes.data?.installedMods) ? installRes.data.installedMods : [],
          detailedSettings: {
            serverName: resolvedName,
            playerLimit: Number(body.maxPlayers) || 64,
            rconPassword: resolvedRconPassword,
            manageCfgs: true,
          },
        };

        const serverRecord = {
          id: srvId,
          name: resolvedName,
          ip: resolvedIp,
          port: resolvedPort,
          rconPort: resolvedRconPort,
          rconPassword: resolvedRconPassword,
          maxPlayers: Number(body.maxPlayers) || 64,
          gameType: gameProfile === 'arma2oa' ? 'Arma 2' : 'Arma 3',
          enabled: true,
          nodeId: targetNodeId,
          installPath,
          modsPath: resolvedModsPath,
          isAutoStart: body.isAutoStart !== false,
          nodeConfig: nextNodeConfig,
          allowNew: true,
          isExplicitAdminSave: true,
          skipRconProbe: !body.autoStartAfterInstall,
        };

        const manageRes = await manageServerOnServer('add', serverRecord);
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'node:install_clean_server',
          targetType: 'arma_server',
          targetId: srvId,
          targetLabel: resolvedName,
          details: `Нода=${targetNodeId}, AppID=${appId}, путь=${installPath}`,
        }, req);

        return sendJson(res, manageRes?.success !== false ? 200 : 500, {
          success: manageRes?.success !== false,
          message: installRes.message || `Сервер "${resolvedName}" полностью установлен и зарегистрирован в панели.`,
          data: {
            serverId: srvId,
            server: sanitizeServerForClient(manageRes?.server || serverRecord),
            install: installRes.data || null,
          },
        });
      }
    }

    const serverNodeMatch = url.match(
      /^\/api\/servers\/([^/]+)\/(start|stop|restart|validate-paths|node-config|apply-cfg|read-cfg|scan-missions|logs|logs\/delete|crash-dumps|scan-local-mods|keys\/sync|workshop\/inspect|workshop\/purge|check-game-updates|check-mods-updates|update-game|mods\/update|start-hc|be-filters)$/
    );
    if (serverNodeMatch) {
      const srvId = decodeURIComponent(serverNodeMatch[1]);
      const op = serverNodeMatch[2];
      const body = req.method === 'GET' ? {} : (await parseJsonBody(req)) || {};
      const seniorOps = new Set([
        'node-config',
        'validate-paths',
        'apply-cfg',
        'logs/delete',
        'keys/sync',
        'workshop/purge',
        'update-game',
        'mods/update',
        'start-hc',
      ]);
      const requiredPerm =
        op === 'stop'
          ? 'master_only'
          : seniorOps.has(op)
          ? 'canManageNodeConfig'
          : ['canControlNodes', 'canManageNodeConfig'];
      const authCheck = await verifyAdminPermission(req, body || {}, requiredPerm, srvId);
      if (!authCheck.authorized) {
        return sendJson(res, 403, {
          success: false,
          error:
            op === 'stop'
              ? 'Выключать и останавливать сервер может только Главный (Мастер) администратор.'
              : authCheck.error || 'Недостаточно прав для выполнения операции над нодой',
          message:
            op === 'stop'
              ? 'Выключать и останавливать сервер может только Главный (Мастер) администратор.'
              : authCheck.error || 'Недостаточно прав для выполнения операции над нодой',
        });
      }
      if (op === 'node-config' && req.method === 'PUT') {
        const servers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
        let target = servers.find((s) => String(s.id) === srvId);
        if (!target && activeMariaConfig && activeMariaConfig.host) {
          try {
            const pool = await getMariaPool(activeMariaConfig, 3000);
            if (pool) {
              const [rows] = await pool.query('SELECT * FROM `arma_servers` WHERE `id` = ? LIMIT 1', [srvId]);
              if (Array.isArray(rows) && rows[0]) {
                const r = rows[0];
                let parsedCfg = undefined;
                if (r.config) {
                  try { parsedCfg = typeof r.config === 'string' ? JSON.parse(r.config) : r.config; } catch {}
                }
                target = {
                  id: String(r.id),
                  name: r.name,
                  ip: r.ip,
                  port: Number(r.port) || 2302,
                  rconPort: Number(r.rcon_port) || 2306,
                  rconPassword: r.rcon_password || '',
                  maxPlayers: Number(r.max_players) || 64,
                  gameType: r.game_type || 'Arma 3',
                  nodeId: r.node_id || '',
                  installPath: r.install_path || '',
                  modsPath: r.mods_path || '',
                  isAutoStart: r.is_auto_start === undefined || r.is_auto_start === null ? true : Boolean(r.is_auto_start),
                  nodeConfig: parsedCfg,
                };
                if (!Array.isArray(cloudFailoverState.servers)) cloudFailoverState.servers = [];
                cloudFailoverState.servers.push(target);
              }
            }
          } catch {
            // ignore SQL lookup error
          }
        }

        const nextNodeConfig = mergePreservingNodeConfigSecrets(target?.nodeConfig || {}, body || {});
        delete nextNodeConfig.applyToNode;
        delete nextNodeConfig.generatedServerCfgText;
        delete nextNodeConfig.generatedBasicCfgText;
        delete nextNodeConfig.generatedProfileCfgText;
        const resolvedNodeId = String(body?.nodeId ?? target?.nodeId ?? nextNodeConfig.nodeId ?? '').trim();
        const resolvedInstallPath = String(body?.installPath ?? target?.installPath ?? nextNodeConfig.installPath ?? '').trim();
        const resolvedModsPath = String(body?.modsPath ?? target?.modsPath ?? nextNodeConfig.modsPath ?? '').trim();
        const resolvedIsAutoStart =
          body?.isAutoStart !== undefined
            ? body.isAutoStart !== false
            : target?.isAutoStart !== false;
        const resolvedGameTypeLabel =
          String(body?.gameType || nextNodeConfig.gameType || '').toLowerCase().includes('arma2')
            ? 'Arma 2'
            : 'Arma 3';
        const resolvedIp = resolveValidatedServerIpNode(
          body?.ip,
          target?.ip,
          target?.encryptedIp,
          '127.0.0.1'
        ) || '127.0.0.1';

        const incomingNodeRconPort = Number(body?.rconPort || body?.detailedSettings?.rconPort || 0);
        const resolvedNodeRconPort =
          incomingNodeRconPort > 0
            ? incomingNodeRconPort
            : Number(nextNodeConfig.rconPort || target?.rconPort || 0) || 2306;
        const resolvedNodeRconPassword =
          !isMaskedSecretPlaceholder(body?.rconPassword)
            ? String(body.rconPassword)
            : !isMaskedSecretPlaceholder(body?.detailedSettings?.rconPassword)
            ? String(body.detailedSettings.rconPassword)
            : !isMaskedSecretPlaceholder(nextNodeConfig.rconPassword)
            ? String(nextNodeConfig.rconPassword)
            : target?.rconPassword || '';
        nextNodeConfig.rconPort = resolvedNodeRconPort;
        if (resolvedNodeRconPassword) {
          nextNodeConfig.rconPassword = resolvedNodeRconPassword;
        }

        const updatedTarget = {
          ...(target || {}),
          id: srvId,
          ip: resolvedIp,
          name: body?.detailedSettings?.serverName || target?.name || `Сервер ${srvId}`,
          port: Number(body?.port ?? target?.port) || 2302,
          rconPort: resolvedNodeRconPort,
          rconPassword: resolvedNodeRconPassword,
          maxPlayers: Number(body?.maxPlayers ?? body?.detailedSettings?.playerLimit ?? target?.maxPlayers) || 64,
          gameType: resolvedGameTypeLabel,
          nodeId: resolvedNodeId,
          installPath: resolvedInstallPath,
          modsPath: resolvedModsPath,
          isAutoStart: resolvedIsAutoStart,
          nodeConfig: nextNodeConfig,
          allowNew: !target,
          isExplicitAdminSave: true,
          skipRconProbe: true,
        };

        if (target) {
          Object.assign(target, updatedTarget);
        } else {
          if (!Array.isArray(cloudFailoverState.servers)) {
            cloudFailoverState.servers = [];
          }
          cloudFailoverState.servers.push(updatedTarget);
        }

        const mutRes = await mutateMariaDB({
          config: activeMariaConfig,
          action: 'saveServer',
          payload: updatedTarget,
        }).catch((err) => ({ success: false, error: err?.message || String(err) }));

        if (mutRes && mutRes.success === false && activeMariaConfig && activeMariaConfig.host && !isMysqlFailoverActive) {
          return sendJson(res, 500, {
            success: false,
            message: `Ошибка сохранения в БД: ${mutRes.error || 'не удалось записать конфигурацию в MySQL'}`,
            data: null,
          });
        }

        let appliedToNode = false;
        let applyNodeMessage = '';
        if (
          resolvedNodeId &&
          body?.applyToNode !== false &&
          nextNodeConfig?.detailedSettings &&
          nextNodeConfig.detailedSettings.manageCfgs !== false &&
          resolvedInstallPath
        ) {
          const applyRes = await dispatchBridgeNodeCommand(resolvedNodeId, 'apply_server_cfg', {
            serverId: srvId,
            ip: body?.ip ?? target?.ip,
            installPath: resolvedInstallPath,
            gameType: nextNodeConfig.gameType || 'arma3',
            rconPort: nextNodeConfig.rconPort || target?.rconPort || 2306,
            rconPassword: nextNodeConfig.rconPassword,
            configFile: nextNodeConfig.configFile,
            basicCfgFile: nextNodeConfig.basicCfgFile,
            profilesPath: nextNodeConfig.profilesPath,
            bePath: nextNodeConfig.bePath,
            rawOverrides: nextNodeConfig.rawOverrides,
            detailedSettings: nextNodeConfig.detailedSettings,
            basicCfgSettings: nextNodeConfig.basicCfgSettings,
            difficultySettings: nextNodeConfig.difficultySettings,
            missions: nextNodeConfig.missions,
            cliFlags: nextNodeConfig.cliFlags,
            generatedServerCfgText:
              typeof body?.generatedServerCfgText === 'string' && !body.generatedServerCfgText.includes('***')
                ? body.generatedServerCfgText
                : undefined,
            generatedBasicCfgText: body?.generatedBasicCfgText,
            generatedProfileCfgText: body?.generatedProfileCfgText,
          }).catch((err) => ({ success: false, message: err?.message || String(err) }));
          appliedToNode = Boolean(applyRes?.success);
          applyNodeMessage = applyRes?.message || '';
        }

        broadcastRealtimeRconEvent(
          'server:mutation',
          { action: 'save', server: computeAuthoritativeServerRecord(updatedTarget), isExplicitAdminSave: true },
          { serverId: srvId }
        );

        return sendJson(res, 200, {
          success: true,
          message: appliedToNode
            ? `Конфигурация для сервера "${srvId}" сохранена в БД и применена на ноде "${resolvedNodeId}".`
            : resolvedNodeId && applyNodeMessage
            ? `Конфигурация сохранена в БД. Нода: ${applyNodeMessage}`
            : 'Конфигурация ноды и все настройки сервера сохранены в БД.',
          data: {
            serverId: srvId,
            nodeId: resolvedNodeId,
            installPath: resolvedInstallPath,
            modsPath: resolvedModsPath,
            isAutoStart: resolvedIsAutoStart,
            appliedToNode,
            applyNodeMessage,
            nodeConfig: sanitizeNodeConfigForClient(nextNodeConfig),
          },
        });
      }
      const servers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
      const target = servers.find((s) => String(s.id) === srvId);
      const targetNodeId = String(body?.nodeId || target?.nodeId || target?.nodeConfig?.nodeId || '').trim();
      if (!targetNodeId) {
        return sendJson(res, 400, { success: false, message: `Для сервера "${srvId}" не указан nodeId.` });
      }
      const actionMap = {
        start: 'start_server',
        stop: 'stop_server',
        restart: 'restart_server',
        'validate-paths': 'validate_paths',
        'apply-cfg': 'apply_server_cfg',
        'read-cfg': 'read_server_cfg',
        'scan-missions': 'scan_missions',
        logs: body?.filePath ? 'read_rpt_log' : 'scan_rpt_logs',
        'logs/delete': 'delete_log_file',
        'crash-dumps': 'collect_crash_dumps',
        'scan-local-mods': 'scan_local_mods',
        'keys/sync': 'sync_keys_strict',
        'workshop/inspect': 'inspect_workshop',
        'workshop/purge': 'purge_mod_cache',
        'check-game-updates': 'check_game_updates',
        'check-mods-updates': 'check_mods_updates',
        'update-game': 'update_game',
        'mods/update': 'update_mods',
        'start-hc': 'start_hc',
        'be-filters': 'scan_be_filter_logs',
      };
      const mappedAction = actionMap[op];
      if (!mappedAction) {
        return sendJson(res, 400, { success: false, message: `Неизвестная операция "${op}".` });
      }
      const savedSteamCreds = bridgeNodeSteamCredentials.get(targetNodeId);
      const timeoutForOp =
        mappedAction === 'update_game' || mappedAction === 'update_mods' ? 120000 : 20000;
      const cmdRes = await dispatchBridgeNodeCommand(
        targetNodeId,
        mappedAction,
        {
          serverId: srvId,
          id: srvId,
          ...(target?.nodeConfig || {}),
          ...(target || {}),
          ...(savedSteamCreds ? { steamCredentials: savedSteamCreds } : {}),
          ...(body || {}),
        },
        timeoutForOp
      );
      if (mappedAction === 'read_server_cfg' && cmdRes && cmdRes.data && typeof cmdRes.data === 'object') {
        const safeReadData = sanitizeNodeConfigForClient(cmdRes.data);
        if (typeof safeReadData.serverCfgText === 'string') {
          safeReadData.serverCfgText = redactArmaCfgSecrets(safeReadData.serverCfgText);
        }
        return sendJson(res, cmdRes.success ? 200 : 500, { ...cmdRes, data: safeReadData });
      }
      return sendJson(res, cmdRes.success ? 200 : 500, cmdRes);
    }

    // === Встроенный движок модерации серверов (/api/bec/* и /api/server-moderation/*) ===
    const becRouteMatch = url.match(/^\/api\/(?:bec|server-moderation)\/(.+)$/);
    if (becRouteMatch) {
      const becOp = becRouteMatch[1];
      if (becOp === 'config' && req.method === 'GET') {
        const authCheck = await verifyAdminPermission(req, {}, null);
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 401, {
            success: false,
            error: authCheck.error || 'Требуется авторизация администратора',
          });
        }
        const cfg = await loadBridgeModerationConfig();
        const auditLogs = loadBridgeModerationAuditLogs().slice(0, 150);
        return sendJson(res, 200, { success: true, config: sanitizeModerationConfigForClient(cfg), auditLogs });
      }

      if (becOp === 'config' && req.method === 'PUT') {
        const body = (await parseJsonBody(req)) || {};
        const authCheck = await verifyAdminPermission(req, body, [
          'master_or_senior',
          'canManageServers',
          'canManageTasks',
          'canKickPlayers',
          'canBanPlayers',
        ]);
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 403, {
            success: false,
            error: authCheck.error || 'Недостаточно прав для изменения настроек модерации',
          });
        }
        const incoming = body.config && typeof body.config === 'object' ? body.config : body;
        const actorName = authCheck.admin?.nickname || authCheck.admin?.login || 'Admin';
        const saved = await saveBridgeModerationConfig(incoming, actorName);
        recordAdminAuditLog({
          admin: authCheck.admin,
          action: 'moderation:config_save',
          targetType: 'moderation_config',
          targetId: 'global',
          targetLabel: 'Настройки модерации сервера',
          details: `Обновлено администратором ${actorName}`,
        }, req);
        return sendJson(res, 200, { success: true, config: sanitizeModerationConfigForClient(saved) });
      }

      if (becOp === 'audit-logs' && req.method === 'GET') {
        const authCheck = await verifyAdminPermission(req, {}, null);
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error });
        }
        const fullUrl = new URL(req.url || url, 'http://localhost');
        const serverIdFilter = String(fullUrl.searchParams.get('serverId') || '').trim();
        const limit = Math.max(10, Math.min(500, Number(fullUrl.searchParams.get('limit')) || 150));
        const allLogs = loadBridgeModerationAuditLogs();
        const filtered = serverIdFilter
          ? allLogs.filter((l) => String(l.serverId || '') === serverIdFilter)
          : allLogs;
        return sendJson(res, 200, { success: true, logs: filtered.slice(0, limit) });
      }

      if ((becOp === 'audit-logs' && req.method === 'DELETE') || (becOp === 'audit-logs/clear' && req.method === 'POST')) {
        const authCheck = await verifyAdminPermission(req, {}, 'master_or_senior');
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error });
        }
        clearBridgeModerationAuditLogs();
        broadcastRealtimeRconEvent('bec:audit_cleared', { ts: Date.now() });
        return sendJson(res, 200, { success: true });
      }

      if (becOp === 'test-ts3' && req.method === 'POST') {
        const body = (await parseJsonBody(req)) || {};
        const authCheck = await verifyAdminPermission(req, body, ['master_or_senior', 'canManageNodeConfig', 'canManageServers']);
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error });
        }
        const storedCfg = await loadBridgeModerationConfig();
        const incomingTs3 = (body.ts3 && typeof body.ts3 === 'object' ? body.ts3 : body) || {};
        const mergedTs3 = {
          ...(storedCfg?.global?.ts3 || {}),
          ...incomingTs3,
          username: !isMaskedSecretPlaceholder(incomingTs3.username)
            ? String(incomingTs3.username)
            : storedCfg?.global?.ts3?.username || '',
          password: !isMaskedSecretPlaceholder(incomingTs3.password)
            ? String(incomingTs3.password)
            : storedCfg?.global?.ts3?.password || '',
        };
        const testRes = await testBridgeTs3Query(mergedTs3);
        return sendJson(res, testRes.success ? 200 : 400, testRes);
      }

      if (becOp === 'test-rss' && req.method === 'POST') {
        const body = (await parseJsonBody(req)) || {};
        const authCheck = await verifyAdminPermission(req, body, ['master_or_senior', 'canManageTasks', 'canManageServers']);
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error });
        }
        const testRes = await testBridgeRssFeed(body.feedUrl || body.rss?.feedUrl || '');
        return sendJson(res, testRes.success ? 200 : 400, testRes);
      }

      if (becOp === 'export-native' && req.method === 'POST') {
        const body = (await parseJsonBody(req)) || {};
        const authCheck = await verifyAdminPermission(req, body, null);
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 401, { success: false, error: authCheck.error });
        }
        const cfg = await loadBridgeModerationConfig();
        const files = buildBridgeNativeBecExport(cfg, String(body.serverId || '').trim());
        return sendJson(res, 200, { success: true, files });
      }

      if (becOp === 'execute-command-test' && req.method === 'POST') {
        const body = (await parseJsonBody(req)) || {};
        const authCheck = await verifyAdminPermission(req, body, ['master_or_senior', 'canSendRconCommands', 'canKickPlayers']);
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error });
        }
        const cmdText = String(body.command || '').trim();
        const cfg = await loadBridgeModerationConfig();
        const srvId = String(body.serverId || '').trim();
        const prof = (srvId && cfg.perServerOverrides?.[srvId]) || cfg.global;
        const token = cmdText.split(/\s+/)[0]?.toLowerCase() || '';
        const matched = (prof.commands || []).find(
          (c) => c.enabled && (String(c.command).toLowerCase() === token || (c.aliases || []).some((a) => String(a).toLowerCase() === token))
        );
        if (!matched) {
          return sendJson(res, 200, { success: false, message: `Команда "${token || cmdText}" не найдена или отключена в профиле.` });
        }
        return sendJson(res, 200, {
          success: true,
          message: `Команда "${matched.command}" активна (тип: ${matched.actionType}, мин. уровень: ${matched.minLevel}).`,
          command: matched,
        });
      }

      if (becOp === 'scan-be-filters' && req.method === 'POST') {
        const body = (await parseJsonBody(req)) || {};
        const authCheck = await verifyAdminPermission(req, body, ['canControlNodes', 'canManageNodeConfig', 'master_or_senior']);
        if (!authCheck.authorized) {
          return sendJson(res, authCheck.statusCode || 403, { success: false, error: authCheck.error });
        }
        const srvId = String(body.serverId || '').trim();
        const target = (cloudFailoverState?.servers || []).find((s) => String(s.id) === srvId);
        const targetNodeId = String(body.nodeId || target?.nodeId || target?.nodeConfig?.nodeId || '').trim();
        if (!targetNodeId) {
          return sendJson(res, 400, { success: false, message: 'Для сервера не привязана нода (nodeId).' });
        }
        const cmdRes = await dispatchBridgeNodeCommand(
          targetNodeId,
          'scan_be_filter_logs',
          {
            serverId: srvId,
            installPath: body.installPath || target?.installPath || target?.nodeConfig?.installPath || '',
            bePath: body.bePath || target?.nodeConfig?.bePath || '',
            profilesPath: body.profilesPath || target?.nodeConfig?.profilesPath || 'profiles',
            fileNames: body.fileNames,
          },
          20000
        );
        return sendJson(res, cmdRes.success ? 200 : 500, cmdRes);
      }
    }

    return false;
  } catch (err) {
    sendJson(res, 500, {
      success: false,
      error: err.message || 'Internal RCON/MariaDB Bridge Error',
    });
    return true;
  }
}

let cachedPublicIp = { ip: '', fetchedAt: 0 };

async function getClientConnectionInfo(req) {
  let reqIp = '';
  try {
    reqIp = resolveTrustedClientIp(req);
  } catch {
    // ignore
  }

  reqIp = reqIp.replace(/^::ffff:/i, '');
  const isLoopbackOrPrivate =
    !reqIp ||
    reqIp === '127.0.0.1' ||
    reqIp === '::1' ||
    reqIp.startsWith('10.') ||
    reqIp.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(reqIp);

  let resolvedIp = reqIp;
  if (isLoopbackOrPrivate) {
    const now = Date.now();
    if (cachedPublicIp.ip && now - cachedPublicIp.fetchedAt < 120000) {
      resolvedIp = cachedPublicIp.ip;
    } else {
      try {
        const raw = await fetchHttpsText('https://api.ipify.org?format=json', 2500);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.ip) {
            resolvedIp = String(parsed.ip).trim();
            cachedPublicIp = { ip: resolvedIp, fetchedAt: now };
          }
        }
      } catch {
        // ignore
      }
      if (!resolvedIp || resolvedIp === '127.0.0.1' || resolvedIp === '::1') {
        try {
          const rawTxt = await fetchHttpsText('https://icanhazip.com', 2500);
          if (rawTxt && /^\d{1,3}(\.\d{1,3}){3}$/.test(rawTxt.trim())) {
            resolvedIp = rawTxt.trim();
            cachedPublicIp = { ip: resolvedIp, fetchedAt: now };
          }
        } catch {
          // ignore
        }
      }
    }
  }

  // Machine hardware traits for local desktop / Electron environment
  let machineHash = '';
  let hostname = '';
  try {
    hostname = os.hostname() || '';
    const cpus = os.cpus() || [];
    const cpuModel = cpus[0] ? cpus[0].model : '';
    const netIfaces = os.networkInterfaces() || {};
    const macs = [];
    for (const key of Object.keys(netIfaces)) {
      for (const iface of netIfaces[key] || []) {
        if (!iface.internal && iface.mac && iface.mac !== '00:00:00:00:00:00') {
          macs.push(iface.mac);
        }
      }
    }
    macs.sort();
    const rawMachineStr = `${hostname}|${os.platform()}|${os.arch()}|${cpuModel}|${macs.join(',')}`;
    machineHash = crypto.createHash('sha256').update(rawMachineStr).digest('hex').slice(0, 24);
  } catch {
    // ignore
  }

  return {
    success: true,
    ip: resolvedIp || reqIp || '127.0.0.1',
    hostname,
    platform: os.platform ? os.platform() : '',
    machineHash,
  };
}

// ============================================================================
// 8.5 DISK COMPACTION & DIRECT SERVER UPNP PORT MANAGER + LIVE WS ENGINE
// ============================================================================
function compactLocalDiskStorage() {
  let bytesBefore = 0;
  let bytesAfter = 0;
  try {
    const filesToCompact = [LOCAL_FAILOVER_FILE_PATH, CONFIG_FILE_PATH, SERVER_SETTINGS_FILE_PATH];
    for (const fp of filesToCompact) {
      if (fp && fs.existsSync(fp)) {
        try {
          bytesBefore += fs.statSync(fp).size;
        } catch {}
      }
    }
    if (cloudFailoverState && typeof cloudFailoverState === 'object') {
      if (Array.isArray(cloudFailoverState.chatLogs) && cloudFailoverState.chatLogs.length > 500) {
        cloudFailoverState.chatLogs = cloudFailoverState.chatLogs.slice(0, 500);
      }
      if (Array.isArray(cloudFailoverState.telemetryHistory) && cloudFailoverState.telemetryHistory.length > 240) {
        cloudFailoverState.telemetryHistory = cloudFailoverState.telemetryHistory.slice(-240);
      }
      writeLocalFailoverFile(cloudFailoverState);
    }
    updateActiveMariaConfig(activeMariaConfig);
    saveServerRuntimeConfig({});
    for (const fp of filesToCompact) {
      if (fp && fs.existsSync(fp)) {
        try {
          bytesAfter += fs.statSync(fp).size;
        } catch {}
      }
    }
  } catch {
    // ignore
  }
  return {
    success: true,
    bytesBefore,
    bytesAfter,
    savedBytes: Math.max(0, bytesBefore - bytesAfter),
  };
}

// ============================================================================
// 9. AUTOMATIC YANDEX.DISK CLOUD BACKUP & MYSQL FAILOVER / RECOVERY MONITOR
// ============================================================================
let autoCloudFailoverInterval = null;

function startAutoCloudBackupAndFailoverLoop() {
  if (autoCloudFailoverInterval) {
    clearInterval(autoCloudFailoverInterval);
    autoCloudFailoverInterval = null;
  }
  if (serverRuntimeConfig.autoCloudBackupEnabled === false) {
    return;
  }
  const intervalMs = Math.max(10000, Number(serverRuntimeConfig.autoCloudBackupIntervalMs) || 25000);
  autoCloudFailoverInterval = setInterval(async () => {
    try {
      const pool = await getMariaConnection(activeMariaConfig);
      if (isMysqlFailoverActive || cloudDirtyNeedsMysqlPush) {
        await reconcileCloudFailoverToMariaDB(pool);
      }
      const state = await readAllFromMariaDB(pool);
      isMysqlFailoverActive = false;
      lastMysqlErrorText = '';
      await pushCloudFailoverSnapshot(state, false);
    } catch (err) {
      isMysqlFailoverActive = true;
      lastMysqlErrorText = (err && err.message) || 'MySQL connection lost';
      await pullCloudFailoverSnapshot(true).catch(() => {});
      await pushCloudFailoverSnapshot(cloudFailoverState, false).catch(() => {});
    }
  }, intervalMs);
}

startAutoCloudBackupAndFailoverLoop();

// ============================================================================
// 10. SERVER UPNP / NAT-PMP AUTO PORT FORWARDING & DIRECT WS EVENT SERVER
// ============================================================================
let activeServerListeningPort = Number(serverRuntimeConfig.listenPort) || Number(process.env.PORT) || 3000;
let upnpRenewTimer = null;

let serverUpnpStatus = {
  enabled: Boolean(serverRuntimeConfig.upnpEnabled),
  mapped: false,
  protocol: 'NONE',
  internalPort: activeServerListeningPort,
  externalPort: activeServerListeningPort,
  externalIp: '',
  localIp: '',
  gateway: '',
  udpMapped: false,
  description: serverRuntimeConfig.upnpDescription || 'ArmaCommander-Server',
  leaseTtlSec: serverRuntimeConfig.upnpLeaseTtlSec || 3600,
  activeMappings: [],
  inFlight: false,
  lastAttemptAt: null,
  lastSuccessAt: null,
  error: null,
  natPmpError: null,
};

function setServerListeningPort(port) {
  const num = Number(port);
  if (Number.isInteger(num) && num >= 1 && num <= 65535) {
    activeServerListeningPort = num;
    serverUpnpStatus.internalPort = num;
    serverUpnpStatus.externalPort = serverUpnpStatus.externalPort || num;
  }
}

function getConfiguredServerPort() {
  return Number(serverRuntimeConfig.listenPort) || Number(process.env.PORT) || 3000;
}

function detectLocalIpv4Address() {
  try {
    const netIfaces = os.networkInterfaces() || {};
    for (const name of Object.keys(netIfaces)) {
      for (const iface of netIfaces[name] || []) {
        if (iface && iface.family === 'IPv4' && !iface.internal && iface.address && !iface.address.startsWith('169.254.')) {
          return iface.address;
        }
      }
    }
  } catch {}
  return '127.0.0.1';
}

function deriveDefaultGatewayIp(localIp) {
  const parts = String(localIp || '').split('.');
  if (parts.length === 4 && parts[0] !== '127') {
    return `${parts[0]}.${parts[1]}.${parts[2]}.1`;
  }
  return '192.168.1.1';
}

async function resolvePublicIpv4Fallback() {
  const now = Date.now();
  if (cachedPublicIp.ip && now - cachedPublicIp.fetchedAt < 120000) {
    return cachedPublicIp.ip;
  }
  try {
    const raw = await fetchHttpsText('https://api.ipify.org?format=json', 2200);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.ip) {
        cachedPublicIp = { ip: String(parsed.ip).trim(), fetchedAt: now };
        return cachedPublicIp.ip;
      }
    }
  } catch {}
  try {
    const rawTxt = await fetchHttpsText('https://icanhazip.com', 2200);
    if (rawTxt && /^\d{1,3}(\.\d{1,3}){3}$/.test(rawTxt.trim())) {
      cachedPublicIp = { ip: rawTxt.trim(), fetchedAt: now };
      return cachedPublicIp.ip;
    }
  } catch {}
  return cachedPublicIp.ip || '';
}

async function tryServerNatUpnpMapping(port, options = {}) {
  const protocol = String(options.protocol || 'TCP').toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
  const ttlSec = Math.max(120, Math.min(86400, Number(options.ttlSec) || 3600));
  const description = String(options.description || serverRuntimeConfig.upnpDescription || 'ArmaCommander-Server').trim();
  const timeoutMs = Math.max(2500, Number(options.timeoutMs) || 4800);

  return new Promise((resolve) => {
    let settled = false;
    let client = null;
    const done = (res) => {
      if (settled) return;
      settled = true;
      try {
        if (client && typeof client.close === 'function') client.close();
      } catch {}
      resolve(res);
    };
    const timer = setTimeout(() => {
      done({
        mapped: false,
        protocol: 'NONE',
        internalPort: port,
        externalPort: port,
        error: 'Таймаут ожидания ответа от UPnP-маршрутизатора (проверьте UPnP в настройках роутера)',
      });
    }, timeoutMs);

    try {
      const natUpnp = require('nat-upnp');
      client = natUpnp.createClient({ timeout: Math.max(2000, timeoutMs - 500) });
      client.portMapping(
        {
          public: port,
          private: port,
          ttl: ttlSec,
          protocol,
          description,
        },
        (err) => {
          if (err) {
            clearTimeout(timer);
            return done({
              mapped: false,
              protocol: 'NONE',
              internalPort: port,
              externalPort: port,
              error: err.message || 'UPnP роутер отклонил запрос',
            });
          }

          client.externalIp((ipErr, extIp) => {
            if (typeof client.getMappings === 'function') {
              client.getMappings({ local: true }, (mapErr, list) => {
                clearTimeout(timer);
                const mappings = !mapErr && Array.isArray(list)
                  ? list.slice(0, 20).map((m) => ({
                      publicPort: Number(m?.public?.port) || port,
                      privatePort: Number(m?.private?.port) || port,
                      protocol: String(m?.protocol || protocol).toUpperCase(),
                      description: String(m?.description || ''),
                      ttl: Number(m?.ttl) || ttlSec,
                      enabled: m?.enabled !== false,
                    }))
                  : [];
                done({
                  mapped: true,
                  protocol: 'UPnP',
                  transportProtocol: protocol,
                  internalPort: port,
                  externalPort: port,
                  externalIp: !ipErr && extIp ? String(extIp).trim() : '',
                  activeMappings: mappings,
                });
              });
            } else {
              clearTimeout(timer);
              done({
                mapped: true,
                protocol: 'UPnP',
                transportProtocol: protocol,
                internalPort: port,
                externalPort: port,
                externalIp: !ipErr && extIp ? String(extIp).trim() : '',
                activeMappings: [],
              });
            }
          });
        }
      );
    } catch (e) {
      clearTimeout(timer);
      done({
        mapped: false,
        protocol: 'NONE',
        internalPort: port,
        externalPort: port,
        error: e.message || 'nat-upnp error',
      });
    }
  });
}

async function tryServerNatUpnpUnmap(port, protocol = 'TCP') {
  const proto = String(protocol || 'TCP').toUpperCase() === 'UDP' ? 'UDP' : 'TCP';
  return new Promise((resolve) => {
    let settled = false;
    let client = null;
    const done = (res) => {
      if (settled) return;
      settled = true;
      try {
        if (client && typeof client.close === 'function') client.close();
      } catch {}
      resolve(res);
    };
    const timer = setTimeout(() => done({ unmapped: false, error: 'UPnP unmap timeout' }), 3500);
    try {
      const natUpnp = require('nat-upnp');
      client = natUpnp.createClient({ timeout: 2800 });
      client.portUnmapping({ public: port, protocol: proto }, (err) => {
        clearTimeout(timer);
        if (err) return done({ unmapped: false, error: err.message });
        done({ unmapped: true });
      });
    } catch (e) {
      clearTimeout(timer);
      done({ unmapped: false, error: e.message || 'nat-upnp error' });
    }
  });
}

// Fallback NAT-PMP (RFC 6886) UDP request to default gateway port 5351
async function tryServerNatPmpMapping(port, gatewayIp, lifetimeSec = 3600, protocol = 'TCP') {
  const opCode = String(protocol || 'TCP').toUpperCase() === 'UDP' ? 1 : 2;
  return new Promise((resolve) => {
    let settled = false;
    const sock = dgram.createSocket('udp4');
    const finish = (res) => {
      if (settled) return;
      settled = true;
      try {
        sock.close();
      } catch {}
      resolve(res);
    };
    const timer = setTimeout(() => finish({ mapped: false, error: 'NAT-PMP timeout' }), 2000);

    sock.on('error', (err) => {
      clearTimeout(timer);
      finish({ mapped: false, error: err.message });
    });

    sock.on('message', (msg) => {
      clearTimeout(timer);
      if (msg && msg.length >= 16) {
        const resultCode = msg.readUInt16BE(2);
        const mappedInternal = msg.readUInt16BE(8);
        const mappedExternal = msg.readUInt16BE(10);
        if (resultCode === 0) {
          return finish({
            mapped: true,
            protocol: 'NAT-PMP',
            internalPort: mappedInternal || port,
            externalPort: mappedExternal || port,
            gateway: gatewayIp,
          });
        }
      }
      finish({ mapped: false, error: 'Некорректный ответ NAT-PMP шлюза' });
    });

    try {
      const reqBuf = Buffer.alloc(12);
      reqBuf.writeUInt8(0, 0);
      reqBuf.writeUInt8(opCode, 1);
      reqBuf.writeUInt16BE(0, 2);
      reqBuf.writeUInt16BE(port, 4);
      reqBuf.writeUInt16BE(port, 6);
      reqBuf.writeUInt32BE(lifetimeSec, 8);
      sock.send(reqBuf, 0, reqBuf.length, 5351, gatewayIp, (err) => {
        if (err) {
          clearTimeout(timer);
          finish({ mapped: false, error: err.message });
        }
      });
    } catch (e) {
      clearTimeout(timer);
      finish({ mapped: false, error: e.message });
    }
  });
}

function scheduleUpnpAutoRenew() {
  if (upnpRenewTimer) {
    clearInterval(upnpRenewTimer);
    upnpRenewTimer = null;
  }
  if (!serverRuntimeConfig.upnpEnabled || !serverRuntimeConfig.upnpAutoRenew) {
    return;
  }
  const ttlSec = Math.max(120, Number(serverRuntimeConfig.upnpLeaseTtlSec) || 3600);
  const renewEveryMs = Math.max(180000, Math.round((ttlSec * 1000) / 2));
  upnpRenewTimer = setInterval(() => {
    performServerUpnpMapping({ silent: true }).catch(() => {});
  }, renewEveryMs);
}

async function performServerUpnpMapping(options = {}) {
  const localIp = detectLocalIpv4Address();
  const gateway = deriveDefaultGatewayIp(localIp);
  const targetPort = Number(options.port) || activeServerListeningPort || getConfiguredServerPort() || 3000;
  const ttlSec = Number(options.ttlSec) || Number(serverRuntimeConfig.upnpLeaseTtlSec) || 3600;
  const mapTcp = options.tcp !== undefined ? Boolean(options.tcp) : serverRuntimeConfig.upnpTcpEnabled !== false;
  const mapUdp = options.udp !== undefined ? Boolean(options.udp) : Boolean(serverRuntimeConfig.upnpUdpEnabled);
  const description = String(options.description || serverRuntimeConfig.upnpDescription || 'ArmaCommander-Server').trim();

  if (serverRuntimeConfig.upnpEnabled === false && !options.force) {
    serverUpnpStatus = {
      ...serverUpnpStatus,
      enabled: false,
      mapped: false,
      protocol: 'NONE',
      internalPort: targetPort,
      externalPort: targetPort,
      localIp,
      gateway,
      externalIp: serverUpnpStatus.externalIp || (await resolvePublicIpv4Fallback()),
      inFlight: false,
      lastAttemptAt: Date.now(),
      error: 'Авто-UPnP отключён в настройках сервера',
    };
    scheduleUpnpAutoRenew();
    return getServerUpnpStatus();
  }

  serverUpnpStatus.inFlight = true;
  serverUpnpStatus.enabled = true;
  serverUpnpStatus.localIp = localIp;
  serverUpnpStatus.gateway = gateway;
  serverUpnpStatus.internalPort = targetPort;
  serverUpnpStatus.lastAttemptAt = Date.now();

  let primaryRes = null;
  let natPmpErr = null;
  if (mapTcp) {
    primaryRes = await tryServerNatUpnpMapping(targetPort, { protocol: 'TCP', ttlSec, description });
    if (!primaryRes.mapped) {
      const pmpRes = await tryServerNatPmpMapping(targetPort, gateway, ttlSec, 'TCP');
      if (pmpRes && pmpRes.mapped) {
        primaryRes = pmpRes;
      } else {
        natPmpErr = pmpRes?.error || 'NAT-PMP недоступен';
      }
    }
  }

  let udpMapped = false;
  if (mapUdp) {
    const udpRes = await tryServerNatUpnpMapping(targetPort, { protocol: 'UDP', ttlSec, description: `${description}-UDP` });
    udpMapped = Boolean(udpRes && udpRes.mapped);
  }

  // Also forward any optional extra ports configured by Master Admin
  const extraPorts = Array.isArray(serverRuntimeConfig.upnpAdditionalPorts) ? serverRuntimeConfig.upnpAdditionalPorts : [];
  for (const extraPort of extraPorts) {
    if (extraPort && extraPort !== targetPort) {
      await tryServerNatUpnpMapping(extraPort, { protocol: 'TCP', ttlSec, description: `${description}-${extraPort}` }).catch(() => {});
      if (mapUdp) {
        await tryServerNatUpnpMapping(extraPort, { protocol: 'UDP', ttlSec, description: `${description}-UDP-${extraPort}` }).catch(() => {});
      }
    }
  }

  const publicIpFallback = (primaryRes && primaryRes.externalIp) || (await resolvePublicIpv4Fallback()) || '';
  const isMapped = Boolean(primaryRes && primaryRes.mapped);

  serverUpnpStatus = {
    enabled: serverRuntimeConfig.upnpEnabled !== false,
    mapped: isMapped,
    protocol: isMapped ? primaryRes.protocol || 'UPnP' : 'NONE',
    internalPort: (primaryRes && primaryRes.internalPort) || targetPort,
    externalPort: (primaryRes && primaryRes.externalPort) || targetPort,
    externalIp: publicIpFallback,
    localIp,
    gateway,
    udpMapped,
    description,
    leaseTtlSec: ttlSec,
    activeMappings: Array.isArray(primaryRes?.activeMappings) ? primaryRes.activeMappings : [],
    inFlight: false,
    lastAttemptAt: Date.now(),
    lastSuccessAt: isMapped ? Date.now() : serverUpnpStatus.lastSuccessAt,
    error: isMapped ? null : (primaryRes?.error || 'Роутер не отвечает на UPnP (проверьте NAT/UPnP или пробросьте порт вручную)'),
    natPmpError: isMapped ? null : natPmpErr,
  };

  scheduleUpnpAutoRenew();
  if (!options.silent) {
    broadcastRealtimeRconEvent('server:upnp_updated', { upnp: getServerUpnpStatus() }, { source: 'server-upnp' });
  }
  return getServerUpnpStatus();
}

async function performServerUpnpUnmap(options = {}) {
  const targetPort = Number(options.port) || activeServerListeningPort || getConfiguredServerPort() || 3000;
  await tryServerNatUpnpUnmap(targetPort, 'TCP').catch(() => {});
  await tryServerNatUpnpUnmap(targetPort, 'UDP').catch(() => {});
  for (const extraPort of serverRuntimeConfig.upnpAdditionalPorts || []) {
    if (extraPort) {
      await tryServerNatUpnpUnmap(extraPort, 'TCP').catch(() => {});
      await tryServerNatUpnpUnmap(extraPort, 'UDP').catch(() => {});
    }
  }
  if (upnpRenewTimer) {
    clearInterval(upnpRenewTimer);
    upnpRenewTimer = null;
  }
  serverUpnpStatus = {
    ...serverUpnpStatus,
    mapped: false,
    protocol: 'NONE',
    udpMapped: false,
    activeMappings: [],
    inFlight: false,
    error: 'Порт закрыт вручную администратором (UPnP unmap)',
  };
  broadcastRealtimeRconEvent('server:upnp_updated', { upnp: getServerUpnpStatus() }, { source: 'server-upnp' });
  return getServerUpnpStatus();
}

function getServerUpnpStatus() {
  const localIp = serverUpnpStatus.localIp || detectLocalIpv4Address();
  return {
    ...serverUpnpStatus,
    localIp,
    gateway: serverUpnpStatus.gateway || deriveDefaultGatewayIp(localIp),
    internalPort: serverUpnpStatus.internalPort || activeServerListeningPort,
    externalPort: serverUpnpStatus.externalPort || activeServerListeningPort,
    connectUrlExternal: serverUpnpStatus.externalIp
      ? `http://${serverUpnpStatus.externalIp}:${serverUpnpStatus.externalPort || activeServerListeningPort}`
      : '',
    connectUrlLocal: `http://${localIp}:${activeServerListeningPort}`,
  };
}

const connectedBridgeNodes = new Map();
const pendingBridgeNodeCommands = new Map();
const queuedBridgeNodeHttpCommands = new Map();
const bridgeNodeSteamCredentials = new Map();
const bridgeNodeSteamLogs = new Map();

function enqueueBridgeNodeHttpCommand(nodeId, cmdObj) {
  const queue = queuedBridgeNodeHttpCommands.get(nodeId) || [];
  if (queue.length >= 50) {
    queue.shift();
  }
  queue.push(cmdObj);
  queuedBridgeNodeHttpCommands.set(nodeId, queue);
}

const BRIDGE_MODERATION_CONFIG_FILE = path.join(SERVER_DATA_DIR, '.server-moderation-config.json');
const BRIDGE_MODERATION_AUDIT_FILE = path.join(SERVER_DATA_DIR, '.server-moderation-audit.json');
let bridgeModerationConfigCache = null;
let bridgeModerationAuditCache = null;

function createDefaultBridgeBecProfile(overrides = {}) {
  const base = {
    enabled: true,
    nickValidation: {
      enabled: true,
      minLength: 2,
      maxLength: 28,
      asciiOnly: false,
      disallowChars: '{}[]%$<>`~',
      customLengthKickReason: 'Длина никнейма должна быть от {min} до {max} символов. Измените ник в профиле Arma.',
      customCharsKickReason: 'Никнейм содержит запрещённые спецсимволы ({chars}). Уберите их в профиле игры.',
      protectAdmins: true,
      announceInGlobalChat: true,
    },
    badWords: {
      enabled: false,
      asciiChatOnly: false,
      ignoreChatChars: 'абвгдеёжзийклмнопрстуфхцчшщъыьэюяАБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ!@#$%^&*()_+-=[]{}|;:\'",.<>/?\\`~№ ',
      maxWarnings: 3,
      warningExpiryMinutes: 30,
      warningMessageTemplate: '[Предупреждение {warn}/{max}] {player}, соблюдайте культуру общения в чате!',
      kickReasonTemplate: 'Превышен лимит предупреждений ({max}/{max}) за ненормативную лексику / нарушения в чате',
      autoBanOnMaxWarnings: false,
      banMinutes: 60,
      protectAdmins: true,
      announceInGlobalChat: true,
      rules: [],
    },
    floodControl: {
      enabled: false,
      maxMessages: 5,
      windowSeconds: 10,
      maxDuplicates: 3,
      action: 'warn',
      warningMessage: '[Антифлуд] {player}, не спамьте в игровой чат!',
      kickReason: '[Антифлуд] Кик за флуд / повторяющиеся сообщения в чате',
      protectAdmins: true,
    },
    whitelist: {
      enabled: false,
      autoAllowAdmins: true,
      kickMessage: 'Доступ на сервер ограничен белым списком (Whitelist).',
      entries: [],
    },
    reservedSlots: {
      enabled: false,
      reservedCount: 2,
      kickMessage: 'Последние слоты зарезервированы для VIP и администрации сервера.',
      autoExemptAdmins: true,
      vipEntries: [],
    },
    lobbyIdle: {
      enabled: false,
      maxIdleSeconds: 300,
      kickMessage: 'Вы были отключены за длительное бездействие в лобби (>{seconds} сек).',
      exemptAdmins: true,
      exemptVip: true,
    },
    commands: [
      { id: 'cmd-help', command: '!help', aliases: ['!помощь', '!commands'], description: 'Показать список доступных чат-команд', actionType: 'builtin_help', minLevel: 4, enabled: true, announceGlobal: false },
      { id: 'cmd-admins', command: '!admins', aliases: ['!админы'], description: 'Показать количество администраторов онлайн', actionType: 'builtin_admins', minLevel: 4, enabled: true, announceGlobal: false },
      { id: 'cmd-info', command: '!info', aliases: ['!инфо', '!server'], description: 'Информация о сервере, карте и онлайне', actionType: 'builtin_info', minLevel: 4, enabled: true, announceGlobal: false },
      { id: 'cmd-say', command: '!say', aliases: ['!глобал'], description: 'Отправить глобальное объявление от имени сервера', actionType: 'builtin_say', minLevel: 3, enabled: true, announceGlobal: true },
      { id: 'cmd-kick', command: '!kick', aliases: ['!кик'], description: 'Кикнуть игрока: !kick <имя/ID> [причина]', actionType: 'builtin_kick', minLevel: 2, enabled: true, announceGlobal: true },
      { id: 'cmd-ban', command: '!ban', aliases: ['!бан'], description: 'Забанить игрока: !ban <имя/ID> [минуты] [причина]', actionType: 'builtin_ban', minLevel: 1, enabled: true, announceGlobal: true },
      { id: 'cmd-lock', command: '!lock', aliases: ['!закрыть'], description: 'Заблокировать вход на сервер (#lock)', actionType: 'builtin_lock', minLevel: 1, enabled: true, announceGlobal: true },
      { id: 'cmd-unlock', command: '!unlock', aliases: ['!открыть'], description: 'Разблокировать вход на сервер (#unlock)', actionType: 'builtin_unlock', minLevel: 1, enabled: true, announceGlobal: true },
      { id: 'cmd-restart', command: '!restart', aliases: ['!рестарт'], description: 'Перезапустить миссию/сервер (#restart)', actionType: 'builtin_restart', minLevel: 0, enabled: true, announceGlobal: true },
    ],
    adminOverrides: [],
    ts3: {
      enabled: false,
      host: '127.0.0.1',
      queryPort: 10011,
      virtualServerId: 1,
      username: 'serveradmin',
      password: '',
      nickname: 'ArmaCommander-TS3',
      channelId: '1',
      notifyStartStop: true,
      notifyRestart: true,
      notifyCrash: true,
      notifyBans: true,
      notifyModeration: false,
    },
    rss: {
      enabled: false,
      feedUrl: '',
      intervalMinutes: 30,
      prefix: '[НОВОСТИ]',
      maxItemsPerCycle: 1,
    },
    logging: {
      chatChannelFiles: false,
      beFilterFileNames: ['scripts.log', 'publicvariable.log', 'remoteexec.log', 'createvehicle.log', 'setpos.log', 'addmagazinecargo.log', 'addweaponcargo.log'],
    },
  };
  if (!overrides || typeof overrides !== 'object') return base;
  return {
    ...base,
    ...overrides,
    enabled: typeof overrides.enabled === 'boolean' ? overrides.enabled : base.enabled,
    nickValidation: { ...base.nickValidation, ...(overrides.nickValidation && typeof overrides.nickValidation === 'object' ? overrides.nickValidation : {}) },
    badWords: { ...base.badWords, ...(overrides.badWords && typeof overrides.badWords === 'object' ? overrides.badWords : {}), rules: Array.isArray(overrides.badWords?.rules) ? overrides.badWords.rules : base.badWords.rules },
    floodControl: { ...base.floodControl, ...(overrides.floodControl && typeof overrides.floodControl === 'object' ? overrides.floodControl : {}) },
    whitelist: { ...base.whitelist, ...(overrides.whitelist && typeof overrides.whitelist === 'object' ? overrides.whitelist : {}), entries: Array.isArray(overrides.whitelist?.entries) ? overrides.whitelist.entries : base.whitelist.entries },
    reservedSlots: { ...base.reservedSlots, ...(overrides.reservedSlots && typeof overrides.reservedSlots === 'object' ? overrides.reservedSlots : {}), vipEntries: Array.isArray(overrides.reservedSlots?.vipEntries) ? overrides.reservedSlots.vipEntries : base.reservedSlots.vipEntries },
    lobbyIdle: { ...base.lobbyIdle, ...(overrides.lobbyIdle && typeof overrides.lobbyIdle === 'object' ? overrides.lobbyIdle : {}) },
    commands: Array.isArray(overrides.commands) ? overrides.commands : base.commands,
    adminOverrides: Array.isArray(overrides.adminOverrides) ? overrides.adminOverrides : base.adminOverrides,
    ts3: { ...base.ts3, ...(overrides.ts3 && typeof overrides.ts3 === 'object' ? overrides.ts3 : {}) },
    rss: { ...base.rss, ...(overrides.rss && typeof overrides.rss === 'object' ? overrides.rss : {}) },
    logging: { ...base.logging, ...(overrides.logging && typeof overrides.logging === 'object' ? overrides.logging : {}), beFilterFileNames: Array.isArray(overrides.logging?.beFilterFileNames) ? overrides.logging.beFilterFileNames : base.logging.beFilterFileNames },
  };
}

function createDefaultBridgeBecConfig(overrides = {}) {
  const perServerOverrides = {};
  if (overrides?.perServerOverrides && typeof overrides.perServerOverrides === 'object') {
    for (const [k, v] of Object.entries(overrides.perServerOverrides)) {
      if (v && typeof v === 'object') {
        perServerOverrides[k] = createDefaultBridgeBecProfile(v);
      }
    }
  }
  return {
    global: createDefaultBridgeBecProfile(overrides?.global),
    perServerOverrides,
    updatedAt: overrides?.updatedAt || new Date().toISOString(),
    updatedBy: overrides?.updatedBy || 'System',
  };
}

async function loadBridgeModerationConfig() {
  if (bridgeModerationConfigCache) return bridgeModerationConfigCache;
  let loaded = null;
  // 1. Пробуем загрузить из MariaDB (ai_bot_state_store)
  try {
    if (activeMariaConfig && activeMariaConfig.host && !isMysqlFailoverActive) {
      const pool = await getMariaPool(activeMariaConfig, 2500);
      if (pool) {
        const [rows] = await pool.query(
          "SELECT `payload_json` FROM `ai_bot_state_store` WHERE `store_key` = 'server_moderation_config' LIMIT 1"
        );
        if (Array.isArray(rows) && rows[0] && rows[0].payload_json) {
          loaded = typeof rows[0].payload_json === 'string' ? JSON.parse(rows[0].payload_json) : rows[0].payload_json;
        }
      }
    }
  } catch {}
  // 2. Резервное чтение с диска
  if (!loaded) {
    try {
      if (fs.existsSync(BRIDGE_MODERATION_CONFIG_FILE)) {
        loaded = JSON.parse(fs.readFileSync(BRIDGE_MODERATION_CONFIG_FILE, 'utf8'));
      }
    } catch {}
  }
  bridgeModerationConfigCache = createDefaultBridgeBecConfig(loaded || {});
  return bridgeModerationConfigCache;
}

const discoveredBridgeServerSecretsCache = new Map();

async function saveBridgeModerationConfig(nextConfig, updatedBy = 'Admin') {
  const prev = await loadBridgeModerationConfig();
  const patchGlobal = nextConfig && typeof nextConfig.global === 'object' ? nextConfig.global : {};
  const incomingGlobalTs3 = patchGlobal.ts3 && typeof patchGlobal.ts3 === 'object' ? patchGlobal.ts3 : {};
  const mergedGlobalTs3 = {
    ...(prev.global.ts3 || {}),
    ...incomingGlobalTs3,
    username: !isMaskedSecretPlaceholder(incomingGlobalTs3.username)
      ? String(incomingGlobalTs3.username)
      : prev.global.ts3?.username || '',
    password: !isMaskedSecretPlaceholder(incomingGlobalTs3.password)
      ? String(incomingGlobalTs3.password)
      : prev.global.ts3?.password || '',
  };
  const mergedGlobal = createDefaultBridgeBecProfile({
    ...prev.global,
    ...patchGlobal,
    enabled: typeof patchGlobal.enabled === 'boolean' ? patchGlobal.enabled : prev.global.enabled,
    nickValidation: { ...prev.global.nickValidation, ...(patchGlobal.nickValidation || {}) },
    badWords: { ...prev.global.badWords, ...(patchGlobal.badWords || {}) },
    floodControl: { ...prev.global.floodControl, ...(patchGlobal.floodControl || {}) },
    whitelist: { ...prev.global.whitelist, ...(patchGlobal.whitelist || {}) },
    reservedSlots: { ...prev.global.reservedSlots, ...(patchGlobal.reservedSlots || {}) },
    lobbyIdle: { ...prev.global.lobbyIdle, ...(patchGlobal.lobbyIdle || {}) },
    ts3: mergedGlobalTs3,
    rss: { ...prev.global.rss, ...(patchGlobal.rss || {}) },
    logging: { ...prev.global.logging, ...(patchGlobal.logging || {}) },
    commands: Array.isArray(patchGlobal.commands) ? patchGlobal.commands : prev.global.commands,
    adminOverrides: Array.isArray(patchGlobal.adminOverrides) ? patchGlobal.adminOverrides : prev.global.adminOverrides,
  });
  let mergedOverrides = prev.perServerOverrides;
  if (nextConfig && nextConfig.perServerOverrides !== undefined && typeof nextConfig.perServerOverrides === 'object') {
    mergedOverrides = {};
    for (const sid of Object.keys(nextConfig.perServerOverrides || {})) {
      const ov = nextConfig.perServerOverrides[sid];
      const prevOv = prev.perServerOverrides?.[sid];
      if (ov && typeof ov === 'object' && ov.ts3 && typeof ov.ts3 === 'object') {
        mergedOverrides[sid] = {
          ...ov,
          ts3: {
            ...(prevOv?.ts3 || {}),
            ...ov.ts3,
            username: !isMaskedSecretPlaceholder(ov.ts3.username)
              ? String(ov.ts3.username)
              : prevOv?.ts3?.username || '',
            password: !isMaskedSecretPlaceholder(ov.ts3.password)
              ? String(ov.ts3.password)
              : prevOv?.ts3?.password || '',
          },
        };
      } else {
        mergedOverrides[sid] = ov;
      }
    }
  }
  const normalized = createDefaultBridgeBecConfig({
    global: mergedGlobal,
    perServerOverrides: mergedOverrides,
    updatedAt: new Date().toISOString(),
    updatedBy,
  });
  bridgeModerationConfigCache = normalized;
  try {
    atomicWriteFileSync(BRIDGE_MODERATION_CONFIG_FILE, JSON.stringify(normalized, null, 2));
  } catch {}
  try {
    if (activeMariaConfig && activeMariaConfig.host && !isMysqlFailoverActive) {
      const pool = await getMariaPool(activeMariaConfig, 3000);
      if (pool) {
        const serialized = JSON.stringify(normalized);
        await pool.execute(
          `INSERT INTO \`ai_bot_state_store\` (\`store_key\`, \`payload_json\`) VALUES ('server_moderation_config', ?)
           ON DUPLICATE KEY UPDATE \`payload_json\` = VALUES(\`payload_json\`), \`updated_at\` = CURRENT_TIMESTAMP`,
          [serialized]
        );
        await pool
          .execute(
            `CREATE TABLE IF NOT EXISTS \`arma_kv_settings\` (
              \`setting_key\` VARCHAR(128) NOT NULL PRIMARY KEY,
              \`setting_value\` LONGTEXT NOT NULL,
              \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
          )
          .catch(() => {});
        await pool
          .execute(
            `INSERT INTO \`arma_kv_settings\` (\`setting_key\`, \`setting_value\`) VALUES ('bec_config', ?)
             ON DUPLICATE KEY UPDATE \`setting_value\` = VALUES(\`setting_value\`), \`updated_at\` = CURRENT_TIMESTAMP`,
            [serialized]
          )
          .catch(() => {});
      }
    }
  } catch {}
  broadcastRealtimeRconEvent('bec:config_updated', { config: sanitizeModerationConfigForClient(normalized) });
  return normalized;
}

const ADMIN_PERSONAL_PREFS_FILE = path.join(SERVER_DATA_DIR, '.admin-personal-prefs.json');
let adminPersonalPrefsCache = null;

function readLocalAdminPrefsMap() {
  if (adminPersonalPrefsCache && typeof adminPersonalPrefsCache === 'object') {
    return adminPersonalPrefsCache;
  }
  try {
    if (fs.existsSync(ADMIN_PERSONAL_PREFS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ADMIN_PERSONAL_PREFS_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        adminPersonalPrefsCache = parsed;
        return adminPersonalPrefsCache;
      }
    }
  } catch {}
  adminPersonalPrefsCache = {};
  return adminPersonalPrefsCache;
}

async function loadAdminPersonalUiPrefs(adminId) {
  const cleanId = String(adminId || '').trim();
  if (!cleanId) return null;
  const storeKey = `admin_ui_prefs:${cleanId.slice(0, 48)}`;
  try {
    if (activeMariaConfig && activeMariaConfig.host && !isMysqlFailoverActive) {
      const pool = await getMariaPool(activeMariaConfig, 2500);
      if (pool) {
        const [rows] = await pool.query(
          'SELECT `payload_json` FROM `ai_bot_state_store` WHERE `store_key` = ? LIMIT 1',
          [storeKey]
        );
        if (Array.isArray(rows) && rows[0] && rows[0].payload_json) {
          const parsed = JSON.parse(rows[0].payload_json);
          if (parsed && typeof parsed === 'object') {
            const map = readLocalAdminPrefsMap();
            map[cleanId] = parsed;
            return parsed;
          }
        }
      }
    }
  } catch {}
  const map = readLocalAdminPrefsMap();
  return map[cleanId] || null;
}

async function saveAdminPersonalUiPrefs(adminId, prefs) {
  const cleanId = String(adminId || '').trim();
  if (!cleanId || !prefs || typeof prefs !== 'object') return null;
  const normalized = {
    ...prefs,
    updatedAt: prefs.updatedAt || new Date().toISOString(),
  };
  const map = readLocalAdminPrefsMap();
  map[cleanId] = normalized;
  try {
    atomicWriteFileSync(ADMIN_PERSONAL_PREFS_FILE, JSON.stringify(map, null, 2));
  } catch {}
  const storeKey = `admin_ui_prefs:${cleanId.slice(0, 48)}`;
  try {
    if (activeMariaConfig && activeMariaConfig.host && !isMysqlFailoverActive) {
      const pool = await getMariaPool(activeMariaConfig, 2500);
      if (pool) {
        await pool.execute(
          `INSERT INTO \`ai_bot_state_store\` (\`store_key\`, \`payload_json\`) VALUES (?, ?)
           ON DUPLICATE KEY UPDATE \`payload_json\` = VALUES(\`payload_json\`), \`updated_at\` = CURRENT_TIMESTAMP`,
          [storeKey, JSON.stringify(normalized)]
        );
      }
    }
  } catch {}
  return normalized;
}

function appendBridgeModerationAuditEntry(entry) {
  if (!entry || typeof entry !== 'object') return;
  const logs = loadBridgeModerationAuditLogs();
  logs.unshift(entry);
  if (logs.length > 500) logs.length = 500;
  try {
    atomicWriteFileSync(BRIDGE_MODERATION_AUDIT_FILE, JSON.stringify(logs, null, 2));
  } catch {}
  try {
    broadcastRealtimeRconEvent('bec:audit_entry', entry, { serverId: entry.serverId || '' });
  } catch {}
}

let defaultBridgeBecRuntime = null;
function ensureDefaultBridgeBecRuntime() {
  if (becRuntimeHooks) return;
  if (!defaultBridgeBecRuntime) {
    defaultBridgeBecRuntime = new BridgeBecModerationRuntime({
      getConfig: () => bridgeModerationConfigCache || createDefaultBridgeBecConfig({}),
      sendRcon: async (server, command) => {
        if (!server || !command) return { success: false };
        const ip = decryptServerSecret(server.ip || server.host || '');
        const rconPort = Number(server.rconPort || server.rcon_port || server.port || 2306);
        const rconPassword = decryptServerSecret(server.rconPassword || server.rcon_password || '');
        if (!ip || !rconPassword) return { success: false };
        return executeDirectRconCommand({
          serverId: server.id,
          serverName: server.name,
          ip,
          port: Number(server.port) || 2302,
          rconPort,
          rconPassword,
          gameType: server.gameType || 'Arma 3',
          command,
        }).catch(() => ({ success: false }));
      },
      getAdminIdentities: () => {
        const guids = new Set();
        const ips = new Set();
        const nicks = new Set();
        const admins = Array.isArray(cloudFailoverState?.adminAccounts) ? cloudFailoverState.adminAccounts : [];
        for (const a of admins) {
          if (!a || a.isActive === false) continue;
          if (a.trustedIp) ips.add(String(a.trustedIp).trim());
          if (a.lastLoginIp) ips.add(String(a.lastLoginIp).trim());
          if (a.nickname) nicks.add(String(a.nickname).trim().toLowerCase());
          if (a.steamGuid) guids.add(String(a.steamGuid).trim().toLowerCase());
        }
        return { guids, ips, nicks };
      },
      getActiveServers: () => (Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : []),
      recordAudit: (entry) => appendBridgeModerationAuditEntry(entry),
      onWarningBan: async (server, player, reason, durationMin) => {
        const guid = String(player?.guid || '').trim();
        const target = guid && !guid.startsWith('a2s-') ? guid : String(player?.ip || '').trim();
        if (!target) return;
        const mins = Math.max(0, Number(durationMin) || 60);
        const ip = decryptServerSecret(server.ip || server.host || '');
        const rconPort = Number(server.rconPort || server.rcon_port || server.port || 2306);
        const rconPassword = decryptServerSecret(server.rconPassword || server.rcon_password || '');
        if (ip && rconPassword) {
          await executeDirectRconCommand({
            serverId: server.id,
            serverName: server.name,
            ip,
            port: Number(server.port) || 2302,
            rconPort,
            rconPassword,
            gameType: server.gameType || 'Arma 3',
            command: `addBan ${target} ${mins} [BattlEye] ${reason}`,
          }).catch(() => {});
        }
        await mutateMariaDB({
          config: activeMariaConfig,
          action: 'addBan',
          payload: {
            id: `ban-bec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            playerName: player?.name || 'Unknown',
            playerGuid: guid,
            targetGuid: guid,
            targetIp: player?.ip || '',
            banType: guid ? 'guid' : 'ip',
            reason: `[Авто-модерация] ${reason}`,
            duration: mins === 0 ? 'Перманентно' : `${mins} мин.`,
            bannedBy: 'BattlEye',
            bannedAt: new Date().toISOString(),
            expiresAt: mins === 0 ? 'PERMANENT' : new Date(Date.now() + mins * 60000).toISOString(),
            serverId: server.id,
            active: true,
          },
        }).catch(() => {});
      },
    });
    defaultBridgeBecRuntime.startRssScheduler();
  }
  becRuntimeHooks = {
    onChatMessage: async ({ server, session, chat }) => {
      if (!chat) return;
      const livePlayers = session && session.livePlayersBySlot ? Array.from(session.livePlayersBySlot.values()) : [];
      await defaultBridgeBecRuntime.onChatMessage({
        server,
        message: chat.message,
        senderName: chat.senderName,
        senderGuid: chat.senderGuid,
        players: livePlayers,
      });
    },
    onPlayersPoll: async ({ server, players }) => {
      await defaultBridgeBecRuntime.onPlayersPoll({ server, players });
    },
  };
}

function loadBridgeModerationAuditLogs() {
  if (Array.isArray(bridgeModerationAuditCache)) return bridgeModerationAuditCache;
  try {
    if (fs.existsSync(BRIDGE_MODERATION_AUDIT_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(BRIDGE_MODERATION_AUDIT_FILE, 'utf8'));
      if (Array.isArray(parsed)) {
        bridgeModerationAuditCache = parsed;
        return bridgeModerationAuditCache;
      }
    }
  } catch {}
  bridgeModerationAuditCache = [];
  return bridgeModerationAuditCache;
}

function clearBridgeModerationAuditLogs() {
  bridgeModerationAuditCache = [];
  try {
    fs.writeFileSync(BRIDGE_MODERATION_AUDIT_FILE, '[]', 'utf8');
  } catch {}
}

function testBridgeTs3Query(ts3Cfg = {}) {
  return new Promise((resolve) => {
    const host = String(ts3Cfg.host || '127.0.0.1').trim();
    const port = Number(ts3Cfg.queryPort) || 10011;
    const sock = net.createConnection({ host, port, timeout: 4500 });
    let banner = '';
    let settled = false;
    const done = (ok, message) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve({ success: ok, message });
    };
    sock.on('data', (chunk) => {
      banner += chunk.toString('utf8');
      if (banner.includes('TS3')) {
        done(true, `TeamSpeak 3 ServerQuery доступен (${host}:${port}).`);
      }
    });
    sock.on('timeout', () => done(false, `Таймаут подключения к TS3 ServerQuery (${host}:${port}).`));
    sock.on('error', (err) => done(false, `Ошибка подключения к TS3 (${host}:${port}): ${err.message}`));
  });
}

async function testBridgeRssFeed(feedUrl) {
  const urlStr = String(feedUrl || '').trim();
  if (!/^https?:\/\//i.test(urlStr)) {
    return { success: false, message: 'Укажите корректный HTTP/HTTPS URL RSS-ленты.' };
  }
  try {
    const resp = await fetch(urlStr, { signal: AbortSignal.timeout(7000) });
    if (!resp.ok) {
      return { success: false, message: `RSS-сервер вернул HTTP ${resp.status}.` };
    }
    const xml = await resp.text();
    const titles = [];
    const re = /<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/gi;
    let m;
    while ((m = re.exec(xml)) !== null && titles.length < 6) {
      const t = String(m[1] || '').replace(/<[^>]+>/g, '').trim();
      if (t) titles.push(t);
    }
    return {
      success: true,
      message: `RSS-лента прочитана успешно (найдено заголовков: ${titles.length}).`,
      items: titles.slice(0, 5),
    };
  } catch (err) {
    return { success: false, message: `Ошибка загрузки RSS: ${err?.message || String(err)}` };
  }
}

function buildBridgeNativeBecExport(cfg, serverId) {
  const profile = (serverId && cfg.perServerOverrides?.[serverId]) || cfg.global;
  const configCfg = [
    '[Bec]',
    `AsciiNickOnly = ${profile.nickValidation.asciiOnly ? 'True' : 'False'}`,
    `AsciiChatOnly = ${profile.badWords.asciiChatOnly ? 'True' : 'False'}`,
    `MaxPlayerNameLength = ${profile.nickValidation.maxLength}`,
    `MinPlayerNameLength = ${profile.nickValidation.minLength}`,
    `DisallowPlayerNameChars = ${profile.nickValidation.disallowChars}`,
    `Warnings = ${profile.badWords.maxWarnings}`,
    `FloodControl = ${profile.floodControl.enabled ? profile.floodControl.maxMessages : 0}`,
    `FloodTime = ${profile.floodControl.windowSeconds}`,
    `SlotLimit = ${profile.reservedSlots.enabled ? profile.reservedSlots.reservedCount : -1}`,
    `Timeout = ${profile.lobbyIdle.enabled ? profile.lobbyIdle.maxIdleSeconds : 0}`,
  ].join('\n');
  const badWordsTxt = (profile.badWords.rules || [])
    .filter((r) => r.enabled)
    .map((r) => r.pattern)
    .join('\n');
  const whitelistTxt = (profile.whitelist.entries || [])
    .map((e) => `${e.guid} // ${e.label || ''}`.trim())
    .join('\n');
  return {
    'Config.cfg': configCfg,
    'BadWords.txt': badWordsTxt,
    'WhiteList.txt': whitelistTxt,
  };
}

function recordBridgeNodeEvent(nodeId, ev) {
  if (!ev || typeof ev !== 'object') return;
  if (ev.event === 'steamcmd_log' || ev.event === 'steam_guard_required') {
    const prev = bridgeNodeSteamLogs.get(nodeId) || {
      lines: [],
      percent: 0,
      guardRequired: false,
      guardType: 'unknown',
      updatedAt: '',
    };
    const nextLines = prev.lines.slice(-199);
    if (ev.line) nextLines.push(String(ev.line));
    bridgeNodeSteamLogs.set(nodeId, {
      lines: nextLines,
      percent: typeof ev.percent === 'number' ? ev.percent : prev.percent,
      guardRequired:
        ev.event === 'steam_guard_required'
          ? true
          : typeof ev.percent === 'number' && ev.percent >= 100
          ? false
          : prev.guardRequired,
      guardType: ev.guardType || prev.guardType,
      updatedAt: ev.timestamp || new Date().toISOString(),
    });
  }
  try {
    broadcastRealtimeRconEvent('node:live_event', { nodeId, ...ev }, { serverId: ev.serverId || '' });
  } catch {}
}

async function verifyBridgeNodeToken(nodeId, token) {
  const cleanId = String(nodeId || '').trim();
  const cleanToken = String(token || '').trim();
  if (!cleanId) return false;
  const providedHash = cleanToken
    ? crypto.createHash('sha256').update(cleanToken).digest('hex')
    : '';
  try {
    const regPath = path.resolve(process.cwd(), '.node-tokens.json');
    if (fs.existsSync(regPath)) {
      const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      if (Array.isArray(parsed)) {
        const match = parsed.find((x) => x && String(x.nodeId) === cleanId);
        if (match && match.tokenHash) {
          return Boolean(providedHash) && providedHash === String(match.tokenHash);
        }
      }
    }
  } catch {}
  try {
    const pool = await getMariaConnection().catch(() => null);
    if (pool) {
      const [rows] = await pool
        .execute('SELECT `token_hash` FROM `node_tokens` WHERE `node_id` = ? LIMIT 1', [cleanId])
        .catch(() => [[]]);
      if (Array.isArray(rows) && rows.length > 0 && rows[0] && rows[0].token_hash) {
        return Boolean(providedHash) && providedHash === String(rows[0].token_hash);
      }
    }
  } catch {}
  return true;
}

function dispatchBridgeNodeCommand(nodeId, action, payload, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const node = connectedBridgeNodes.get(nodeId);
    const wsOpen = Boolean(node && node.ws && node.ws.readyState === 1);
    const httpAlive = Boolean(node && node.lastSeen && Date.now() - Number(node.lastSeen) <= 35000);
    if (!wsOpen && !httpAlive) {
      resolve({ success: false, message: `Нода "${nodeId}" не подключена к серверу.`, data: null });
      return;
    }
    const commandId = `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const cmdEnvelope = { type: 'command', commandId, action, payload };
    const timer = setTimeout(() => {
      pendingBridgeNodeCommands.delete(commandId);
      resolve({ success: false, message: `Таймаут ответа от ноды "${nodeId}".`, data: null });
    }, timeoutMs);
    pendingBridgeNodeCommands.set(commandId, { resolve, timer });

    if (wsOpen) {
      try {
        node.ws.send(JSON.stringify(cmdEnvelope));
        return;
      } catch {}
    }

    if (httpAlive) {
      enqueueBridgeNodeHttpCommand(nodeId, cmdEnvelope);
      return;
    }

    clearTimeout(timer);
    pendingBridgeNodeCommands.delete(commandId);
    resolve({ success: false, message: 'Ошибка отправки команды ноде', data: null });
  });
}

function attachServerWebSocket(httpServer) {
  try {
    const { WebSocketServer } = require('ws');
    const wss = new WebSocketServer({ noServer: true });
    const nodeWss = new WebSocketServer({ noServer: true });

    httpServer.on('upgrade', (request, socket, head) => {
      const reqUrl = String(request.url || '');
      if (reqUrl.startsWith('/ws/node')) {
        nodeWss.handleUpgrade(request, socket, head, (ws) => {
          nodeWss.emit('connection', ws, request);
        });
      } else if (
        reqUrl.startsWith('/ws/events') ||
        reqUrl.startsWith('/ws/rcon') ||
        reqUrl.startsWith('/ws/live')
      ) {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      }
    });

    nodeWss.on('connection', (ws) => {
      let registeredNodeId = '';
      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'register' && msg.nodeId) {
            const ok = await verifyBridgeNodeToken(msg.nodeId, msg.token);
            if (!ok) {
              try { ws.close(4003, 'Invalid node token'); } catch {}
              return;
            }
            registeredNodeId = String(msg.nodeId).trim();
            connectedBridgeNodes.set(registeredNodeId, {
              ws,
              cpuLoad: 0,
              ramUsage: 0,
              uptime: 0,
              activeServers: [],
              lastSeen: Date.now(),
            });
            try {
              if (typeof serverCluster?.getNodeFailoverEndpoints === 'function') {
                const endpoints = serverCluster.getNodeFailoverEndpoints();
                ws.send(
                  JSON.stringify({
                    type: 'cluster_sync',
                    primaryUrl: endpoints.primaryUrl,
                    failoverUrls: endpoints.failoverUrls,
                    revision: endpoints.revision,
                  })
                );
              }
            } catch {}
          } else if (msg.type === 'status' && msg.nodeId) {
            const nid = String(msg.nodeId).trim();
            const cur = connectedBridgeNodes.get(nid) || { ws };
            connectedBridgeNodes.set(nid, {
              ...cur,
              ws,
              cpuLoad: Number(msg.cpuLoad) || 0,
              ramUsage: Number(msg.ramUsage) || 0,
              uptime: Number(msg.uptime) || 0,
              activeServers: Array.isArray(msg.activeServers) ? msg.activeServers : [],
              lastSeen: Date.now(),
            });
          } else if (msg.type === 'node_event' && msg.nodeId) {
            recordBridgeNodeEvent(String(msg.nodeId).trim(), msg);
          } else if (msg.type === 'result' && msg.commandId) {
            const pending = pendingBridgeNodeCommands.get(msg.commandId);
            if (pending) {
              clearTimeout(pending.timer);
              pendingBridgeNodeCommands.delete(msg.commandId);
              pending.resolve({
                success: Boolean(msg.success),
                message: msg.message || '',
                data: msg.data ?? null,
              });
            }
          }
        } catch {}
      });
      ws.on('close', () => {
        if (registeredNodeId) {
          const cur = connectedBridgeNodes.get(registeredNodeId);
          if (cur && cur.ws === ws) {
            connectedBridgeNodes.delete(registeredNodeId);
          }
        }
      });
    });

    wss.on('connection', (ws, request) => {
      ws._armaViewerRole = resolveViewerRoleFromRequest(request);
      connectedLiveEventWsClients.add(ws);
      try {
        ws.send(
          JSON.stringify({
            type: 'system:ready',
            timestamp: Date.now(),
            source: 'arma-commander-server-ws',
            version: APP_SERVER_VERSION,
            viewerRole: ws._armaViewerRole,
          })
        );
      } catch {}

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (msg && msg.type === 'PING') {
            ws.send(JSON.stringify({ type: 'PONG', timestamp: Date.now() }));
          } else if (msg && msg.type === 'AUTH') {
            ws._armaViewerRole = resolveViewerRoleFromToken(msg.token || '');
            ws.send(
              JSON.stringify({
                type: 'AUTH_ACK',
                viewerRole: ws._armaViewerRole,
                timestamp: Date.now(),
              })
            );
          }
        } catch {}
      });

      ws.on('close', () => {
        connectedLiveEventWsClients.delete(ws);
      });
      ws.on('error', () => {
        connectedLiveEventWsClients.delete(ws);
      });
    });

    return wss;
  } catch (err) {
    console.error('Failed to attach Direct Server WebSocket:', err.message);
    return null;
  }
}

// ============================================================================
// SERVER-SIDE PRIORITY TRANSACTION QUEUE (Priorities 1..5, Coalescing, Serial)
// ============================================================================
function normalizeExecutionPriority(val, fallback = 3) {
  const num = Number(val);
  if (Number.isFinite(num) && num >= 1 && num <= 5) {
    return Math.round(num);
  }
  return fallback;
}

class ServerPriorityTransactionQueue {
  constructor() {
    this.queue = [];
    this.inFlight = null;
    this.history = [];
    this.seq = 0;
  }

  getSnapshot() {
    const hasP5 =
      (this.inFlight !== null && this.inFlight.trace.priority === 5) ||
      this.queue.some((q) => q.trace.priority === 5);
    return {
      inFlight: this.inFlight ? { ...this.inFlight.trace } : null,
      queuedCount: this.queue.length,
      hasPriority5PendingOrRunning: hasP5,
      queued: this.queue.slice(0, 15).map((q) => ({ ...q.trace })),
      recentHistory: this.history.slice(0, 15),
    };
  }

  _sortQueue() {
    this.queue.sort((a, b) => {
      if (b.trace.priority !== a.trace.priority) {
        return b.trace.priority - a.trace.priority;
      }
      return a.trace.createdAt - b.trace.createdAt;
    });
  }

  enqueue(options) {
    const priority = normalizeExecutionPriority(options.priority, 3);
    const dedupeKey = String(options.dedupeKey || `${options.operationKey || 'op'}::${options.command || ''}`).trim();

    const existingIdx = this.queue.findIndex((item) => item.trace.dedupeKey === dedupeKey);
    if (existingIdx >= 0) {
      const existing = this.queue[existingIdx];
      const prevPriority = existing.trace.priority;
      const mergedPriority = Math.max(prevPriority, priority);
      existing.trace.priority = mergedPriority;
      existing.trace.mergedCount += 1;
      if (priority >= prevPriority) {
        existing.execute = options.execute;
        existing.rollback = options.rollback;
        existing.trace.label = options.label || existing.trace.label;
        existing.trace.command = options.command || existing.trace.command;
      }
      existing.trace.steps.push({
        stage: 'coalesced',
        timestamp: Date.now(),
        detail: `Объединено (${prevPriority} -> ${mergedPriority})`,
      });
      this._sortQueue();
      const promise = new Promise((resolve, reject) => {
        existing.waiters.push({ resolve, reject });
      });
      return { txId: existing.trace.txId, promise };
    }

    this.seq += 1;
    const txId = `srvtx-${Date.now().toString(36)}-${this.seq}`;
    const trace = {
      txId,
      operationKey: String(options.operationKey || 'server:op'),
      dedupeKey,
      label: String(options.label || options.operationKey || 'Транзакция сервера'),
      command: String(options.command || ''),
      priority,
      status: 'queued',
      mergedCount: 1,
      createdAt: Date.now(),
      steps: [{ stage: 'queued', timestamp: Date.now(), detail: `Приоритет ${priority}` }],
    };

    let resolveOuter;
    let rejectOuter;
    const promise = new Promise((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });

    this.queue.push({
      trace,
      execute: options.execute,
      rollback: options.rollback,
      cancelledByReason: null,
      waiters: [{ resolve: resolveOuter, reject: rejectOuter }],
    });

    this._sortQueue();
    this._pump();
    return { txId, promise };
  }

  async cancelTransaction(txId, reason = 'Отменено по ошибке') {
    const qIdx = this.queue.findIndex((q) => q.trace.txId === txId);
    if (qIdx >= 0) {
      const [removed] = this.queue.splice(qIdx, 1);
      removed.trace.status = 'cancelled';
      removed.trace.finishedAt = Date.now();
      removed.trace.error = reason;
      removed.trace.steps.push({ stage: 'cancelled', timestamp: Date.now(), detail: reason });
      const err = new Error(reason);
      if (typeof removed.rollback === 'function') {
        try {
          await removed.rollback(err, removed.trace);
          removed.trace.rolledBack = true;
        } catch {}
      }
      this.history.unshift(removed.trace);
      if (this.history.length > 40) this.history.length = 40;
      removed.waiters.forEach((w) => w.reject(err));
      return true;
    }

    if (this.inFlight && this.inFlight.trace.txId === txId) {
      this.inFlight.cancelledByReason = reason;
      this.inFlight.trace.steps.push({ stage: 'cancelling', timestamp: Date.now(), detail: reason });
      return true;
    }
    return false;
  }

  async _pump() {
    if (this.inFlight !== null || this.queue.length === 0) return;
    this._sortQueue();
    const hasP5 = this.queue.some((q) => q.trace.priority === 5);
    const nextIdx = hasP5 ? this.queue.findIndex((q) => q.trace.priority === 5) : 0;
    if (nextIdx < 0) return;

    const [current] = this.queue.splice(nextIdx, 1);
    this.inFlight = current;
    current.trace.status = 'running';
    current.trace.startedAt = Date.now();
    current.trace.steps.push({
      stage: 'running',
      timestamp: Date.now(),
      detail: `Выполнение транзакции (Приоритет ${current.trace.priority})`,
    });

    try {
      const result = await current.execute({
        txId: current.trace.txId,
        addStep: (stage, detail) => {
          current.trace.steps.push({ stage, timestamp: Date.now(), detail });
        },
      });
      if (current.cancelledByReason) {
        throw new Error(current.cancelledByReason);
      }
      current.trace.status = 'committed';
      current.trace.finishedAt = Date.now();
      current.trace.steps.push({ stage: 'committed', timestamp: Date.now(), detail: 'Успешно' });
      this.history.unshift(current.trace);
      if (this.history.length > 40) this.history.length = 40;
      this.inFlight = null;
      current.waiters.forEach((w) => w.resolve(result));
    } catch (err) {
      const errObj = err instanceof Error ? err : new Error(String(err || 'Ошибка транзакции сервера'));
      current.trace.status = current.cancelledByReason ? 'cancelled' : 'failed';
      current.trace.error = errObj.message;
      current.trace.finishedAt = Date.now();
      current.trace.steps.push({ stage: 'failed', timestamp: Date.now(), detail: errObj.message });
      if (typeof current.rollback === 'function') {
        try {
          await current.rollback(errObj, current.trace);
          current.trace.rolledBack = true;
          current.trace.status = 'rolled_back';
          current.trace.steps.push({ stage: 'rolled_back', timestamp: Date.now(), detail: 'Откат выполнен' });
        } catch (rbErr) {
          current.trace.steps.push({ stage: 'rollback_failed', timestamp: Date.now(), detail: rbErr?.message || '' });
        }
      }
      this.history.unshift(current.trace);
      if (this.history.length > 40) this.history.length = 40;
      this.inFlight = null;
      current.waiters.forEach((w) => w.reject(errObj));
    } finally {
      if (this.queue.length > 0 && this.inFlight === null) {
        setImmediate(() => this._pump());
      }
    }
  }
}

const serverTransactionQueue = new ServerPriorityTransactionQueue();

function computeAuthoritativeServerRecord(srv) {
  if (!srv) return srv;
  const enabled = srv.enabled === undefined || srv.enabled === null ? true : Boolean(srv.enabled);
  const conn = resolveProtectedServerConnection({
    serverId: srv.id,
    ip: srv.ip,
    port: srv.port,
    rconPort: srv.rconPort,
    rconPassword: srv.rconPassword,
    encryptedIp: srv.encryptedIp,
    encryptedPort: srv.encryptedPort,
    encryptedRconPort: srv.encryptedRconPort,
    encryptedRconPassword: srv.encryptedRconPassword,
  });
  const sessKey = conn.cleanIp && conn.cleanRconPort ? `${conn.cleanIp}:${conn.cleanRconPort}` : '';
  const sess = sessKey ? persistentRconSessions.get(sessKey) : null;

  let isOnline = enabled ? Boolean(srv.isOnline) : false;
  let playersOnline = enabled ? (Number(srv.playersOnline) || 0) : 0;
  let latencyMs = enabled ? (Number(srv.queryLatencyMs) || 0) : 0;

  if (enabled && sess && sess.authenticated) {
    isOnline = true;
    if (Array.isArray(sess.knownPlayers)) {
      playersOnline = sess.knownPlayers.length;
    }
    if (sess.lastLatencyMs) {
      latencyMs = Number(sess.lastLatencyMs) || latencyMs;
    }
  }

  const status = !enabled ? 'disabled' : isOnline ? 'online' : 'offline';
  return {
    ...srv,
    enabled,
    isOnline,
    status,
    playersOnline,
    queryLatencyMs: latencyMs,
    uptime: !enabled ? 'Выключен' : srv.uptime || (isOnline ? 'Онлайн' : 'Офлайн'),
  };
}

let serverSqlBootstrapInFlight = null;
let lastServerSqlRefreshAt = 0;

async function bootstrapServerFromSql(force = false) {
  if (!force && serverSqlBootstrapInFlight) return serverSqlBootstrapInFlight;
  if (!force && Date.now() - lastServerSqlRefreshAt < 4000 && Array.isArray(cloudFailoverState?.servers) && cloudFailoverState.servers.length > 0) {
    return { success: true, servers: cloudFailoverState.servers };
  }
  serverSqlBootstrapInFlight = (async () => {
    try {
      const res = await syncMariaDB({ config: activeMariaConfig });
      lastServerSqlRefreshAt = Date.now();
      return res;
    } catch (err) {
      return { success: false, error: err?.message || 'Ошибка загрузки списка серверов из SQL' };
    } finally {
      serverSqlBootstrapInFlight = null;
    }
  })();
  return serverSqlBootstrapInFlight;
}

function getServerHealthStatus() {
  const servers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
  let activeSessions = 0;
  for (const sess of persistentRconSessions.values()) {
    if (sess && sess.authenticated) activeSessions += 1;
  }
  const upnp = getServerUpnpStatus();
  const mem = process.memoryUsage ? process.memoryUsage() : { rss: 0, heapUsed: 0 };
  return {
    ok: true,
    mode: 'server',
    listeningPort: activeServerListeningPort,
    configuredPort: getConfiguredServerPort(),
    localIp: upnp.localIp || detectLocalIpv4Address(),
    externalIp: upnp.externalIp || '',
    sqlConnected: !isMysqlFailoverActive,
    sqlNodeLabel: `${activeMariaConfig.host}:${activeMariaConfig.port}/${activeMariaConfig.database}`,
    serverCount: servers.length,
    rconActiveSessions: activeSessions,
    activeWsClients: connectedLiveEventWsClients.size,
    activeSseClients: connectedLiveEventSseClients.size,
    upnp,
    cluster: serverCluster.getClusterPublicSummary(),
    uptimeSec: Math.round(process.uptime()),
    memoryRssMb: Math.round((mem.rss || 0) / 1048576),
    queue: serverTransactionQueue.getSnapshot(),
    timestamp: Date.now(),
  };
}

function evaluateAdminPermission(admin, permissionKey, serverId = '') {
  if (!admin || admin.isActive === false) return false;
  if (admin.role === 'master') return true;

  if (serverId) {
    const allowed = Array.isArray(admin.allowedServerIds) ? admin.allowedServerIds : [];
    if (allowed.includes('__none__')) return false;
    if (allowed.length > 0 && !allowed.includes('all') && !allowed.includes(serverId)) {
      return false;
    }
  }

  const checkSingle = (key) => {
    if (!key) return true;
    if (key === 'master_only') return false;
    if (key === 'master_or_senior') return admin.role === 'senior';

    if (serverId && admin.serverPermissions && admin.serverPermissions[serverId]) {
      const ov = admin.serverPermissions[serverId][key];
      if (typeof ov === 'boolean') return ov;
    }

    if (typeof admin[key] === 'boolean') {
      return admin[key];
    }

    if (admin.role === 'senior') {
      return key !== 'canManageServers';
    }
    if (admin.role === 'admin') {
      return (
        key !== 'canManageServers' &&
        key !== 'canManageNodeConfig' &&
        key !== 'canManageBackups' &&
        key !== 'canResetBanCounter'
      );
    }
    if (admin.role === 'moderator') {
      return (
        key === 'canQueryServer' ||
        key === 'canKickPlayers' ||
        key === 'canSendDirectMessages' ||
        key === 'canManageNotes' ||
        key === 'canViewChat' ||
        key === 'canSendChatMessages' ||
        key === 'canViewStats' ||
        key === 'canViewPlayers' ||
        key === 'canViewDossiers' ||
        key === 'canViewNotes' ||
        key === 'canViewBans'
      );
    }
    if (admin.role === 'server') {
      return (
        key === 'canQueryServer' ||
        key === 'canViewChat' ||
        key === 'canViewStats' ||
        key === 'canViewPlayers' ||
        key === 'canViewDossiers' ||
        key === 'canViewSchedule' ||
        key === 'canViewNotes' ||
        key === 'canViewBans'
      );
    }
    return false;
  };

  if (Array.isArray(permissionKey)) {
    return permissionKey.some((k) => checkSingle(k));
  }
  return checkSingle(permissionKey);
}

const SESSION_SECRET_FILE_PATH = path.join(SERVER_DATA_DIR, '.session-secret');
let cachedServerSessionSecret = '';
// Map<jti, expiresAtMs> so expired revocations can be pruned cleanly without clearing active ones
const revokedSessionJtis = new Map();
const adminSessionInvalidBeforeMs = new Map();
let persistedRevocationsLoaded = false;

async function loadPersistedSessionRevocations(pool) {
  if (!pool) return;
  try {
    const nowMs = Date.now();
    const [rows] = await pool.query(
      `SELECT \`token_jti\`, \`admin_id\`, \`invalid_before_ms\`, \`expires_at_ms\` FROM \`admin_revoked_sessions\` WHERE \`expires_at_ms\` > ? OR \`invalid_before_ms\` > 0`,
      [nowMs]
    );
    if (Array.isArray(rows)) {
      for (const r of rows) {
        const jti = String(r.token_jti || '').trim();
        const adminId = String(r.admin_id || '').trim();
        const invBefore = Number(r.invalid_before_ms) || 0;
        const expMs = Number(r.expires_at_ms) || 0;
        if (jti.startsWith('admin:') && adminId && invBefore > 0) {
          const prev = adminSessionInvalidBeforeMs.get(adminId) || 0;
          if (invBefore > prev) adminSessionInvalidBeforeMs.set(adminId, invBefore);
        } else if (jti && expMs > nowMs) {
          revokedSessionJtis.set(jti, expMs);
        }
      }
    }
    persistedRevocationsLoaded = true;
  } catch {}
}

function pruneExpiredRevokedSessionsInMemory(nowMs = Date.now()) {
  for (const [jti, expMs] of revokedSessionJtis.entries()) {
    if (!expMs || expMs <= nowMs) {
      revokedSessionJtis.delete(jti);
    }
  }
}

function getServerSessionSecret() {
  if (cachedServerSessionSecret) return cachedServerSessionSecret;
  const envSec = String(process.env.ARMA_SESSION_SECRET || '').trim();
  if (envSec && envSec.length >= 16) {
    cachedServerSessionSecret = envSec;
    return cachedServerSessionSecret;
  }
  try {
    if (fs.existsSync(SESSION_SECRET_FILE_PATH)) {
      const onDisk = fs.readFileSync(SESSION_SECRET_FILE_PATH, 'utf8').trim();
      if (onDisk && onDisk.length >= 32) {
        cachedServerSessionSecret = onDisk;
        return cachedServerSessionSecret;
      }
    }
    const generated = crypto.randomBytes(32).toString('hex');
    atomicWriteFileSync(SESSION_SECRET_FILE_PATH, generated, { encoding: 'utf8', mode: 0o600 });
    cachedServerSessionSecret = generated;
    return cachedServerSessionSecret;
  } catch {
    cachedServerSessionSecret = crypto
      .createHash('sha256')
      .update(`${SERVER_DATA_DIR}|${os.hostname ? os.hostname() : 'arma-hub'}|fallback-secret`)
      .digest('hex');
    return cachedServerSessionSecret;
  }
}

function issueAdminSessionToken(admin) {
  if (!admin || !admin.id) return '';
  const iat = Date.now();
  const exp = iat + 7 * 24 * 60 * 60 * 1000;
  const jti = crypto.randomBytes(12).toString('hex');
  const payloadObj = {
    aid: String(admin.id),
    login: String(admin.login || ''),
    iat,
    exp,
    jti,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', getServerSessionSecret())
    .update(payloadB64)
    .digest('base64url');
  return `st_${payloadB64}.${sig}`;
}

function verifyAdminSessionToken(rawToken) {
  const clean = String(rawToken || '').trim();
  if (!clean || !clean.startsWith('st_')) return { valid: false };
  const bodyPart = clean.slice(3);
  const dotIdx = bodyPart.indexOf('.');
  if (dotIdx <= 0) return { valid: false };
  const payloadB64 = bodyPart.slice(0, dotIdx);
  const sigB64 = bodyPart.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64) return { valid: false };
  try {
    const expectedSig = crypto
      .createHmac('sha256', getServerSessionSecret())
      .update(payloadB64)
      .digest('base64url');
    const a = Buffer.from(sigB64, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false };
    }
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed || !parsed.aid || !parsed.exp || Number(parsed.exp) <= Date.now()) {
      return { valid: false };
    }
    if (parsed.jti && revokedSessionJtis.has(String(parsed.jti))) {
      return { valid: false };
    }
    const invalidBefore = adminSessionInvalidBeforeMs.get(String(parsed.aid)) || 0;
    if (invalidBefore > 0 && Number(parsed.iat || 0) <= invalidBefore) {
      return { valid: false };
    }
    return {
      valid: true,
      aid: String(parsed.aid),
      login: String(parsed.login || ''),
      iat: Number(parsed.iat || 0),
      exp: Number(parsed.exp),
      jti: String(parsed.jti || ''),
    };
  } catch {
    return { valid: false };
  }
}

function revokeAdminSessions(adminId, rawToken) {
  const nowMs = Date.now();
  const rowsToPersist = [];
  if (rawToken) {
    const verified = verifyAdminSessionToken(rawToken);
    if (verified.valid && verified.jti) {
      if (revokedSessionJtis.size > 4000) {
        pruneExpiredRevokedSessionsInMemory(nowMs);
      }
      const expMs = Number(verified.exp) || (nowMs + 7 * 24 * 60 * 60 * 1000);
      revokedSessionJtis.set(verified.jti, expMs);
      rowsToPersist.push({
        tokenJti: verified.jti,
        adminId: String(adminId || verified.aid || ''),
        invalidBeforeMs: 0,
        expiresAtMs: expMs,
      });
    }
  }
  if (adminId) {
    const aid = String(adminId);
    adminSessionInvalidBeforeMs.set(aid, nowMs);
    rowsToPersist.push({
      tokenJti: `admin:${aid}`,
      adminId: aid,
      invalidBeforeMs: nowMs,
      expiresAtMs: nowMs + 8 * 24 * 60 * 60 * 1000,
    });
  }
  if (rowsToPersist.length > 0) {
    setImmediate(async () => {
      try {
        const pool = await getMariaConnection(activeMariaConfig);
        if (!pool) return;
        for (const row of rowsToPersist) {
          await pool.execute(
            `INSERT INTO \`admin_revoked_sessions\` (\`token_jti\`, \`admin_id\`, \`invalid_before_ms\`, \`expires_at_ms\`)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE \`invalid_before_ms\` = GREATEST(\`invalid_before_ms\`, VALUES(\`invalid_before_ms\`)), \`expires_at_ms\` = GREATEST(\`expires_at_ms\`, VALUES(\`expires_at_ms\`))`,
            [row.tokenJti, row.adminId, row.invalidBeforeMs, row.expiresAtMs]
          );
        }
      } catch {}
    });
  }
}

function extractSessionTokenFromRequest(req, body = {}) {
  const hdrs = (req && req.headers) || {};
  const authHdr = typeof hdrs['authorization'] === 'string'
    ? hdrs['authorization'].replace(/^Bearer\s+/i, '').trim()
    : '';
  let candidate = String(
    hdrs['x-admin-token'] ||
      authHdr ||
      (body && body.sessionToken) ||
      ''
  ).trim();
  if (!candidate && req && req.url && String(req.url).includes('token=')) {
    try {
      const u = new URL(req.url, 'http://localhost');
      candidate = String(u.searchParams.get('token') || '').trim();
    } catch {}
  }
  try {
    candidate = decodeURIComponent(candidate);
  } catch {}
  return candidate;
}

function resolveRconCommandPermission(cmdInput) {
  const raw = Array.isArray(cmdInput) ? cmdInput.join(' ; ') : String(cmdInput || '');
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return 'canSendRconCommands';
  if (/^(kick)\b/.test(trimmed)) return 'canKickPlayers';
  if (/^(ban|addban|banid)\b/.test(trimmed)) return 'canBanPlayers';
  if (/^(removeban|unban)\b/.test(trimmed)) return 'canUnbanPlayers';
  if (/^#missions?\b/.test(trimmed)) return 'canChangeMission';
  if (/^say\s+-?\d+/.test(trimmed)) return ['canSendChatMessages', 'canSendDirectMessages', 'canSendRconCommands'];
  if (/^(players|missions|bans)$/.test(trimmed)) return ['canQueryServer', 'canSendRconCommands'];
  return 'canSendRconCommands';
}

function resolveMysqlMutatePermission(action) {
  const act = String(action || '').trim();
  switch (act) {
    case 'heartbeatAdmin':
    case 'recordTelemetry':
    case 'fetchChatsByCursor':
    case 'searchDossiersSql':
    case 'fetchBansByCursor':
    case 'fetchCommentsByCursor':
    case 'getNetworkNodes':
    case 'scanDatabaseDuplicatesAndInvalidIps':
      return null;
    case 'saveServer':
    case 'deleteServer':
    case 'saveServerOrder':
      return 'canManageServers';
    case 'addBan':
      return 'canBanPlayers';
    case 'removeBan':
      return 'canUnbanPlayers';
    case 'resetBanCounter':
      return 'canResetBanCounter';
    case 'addComment':
    case 'deleteComment':
      return 'canManageNotes';
    case 'saveTask':
    case 'deleteTask':
    case 'toggleTask':
    case 'claimTaskExecution':
      return 'canManageTasks';
    case 'saveAutomatedTasksConfig':
      return ['master_or_senior', 'canManageTasks'];
    case 'saveChatVisibilityFilterConfig':
      return 'master_only';
    case 'saveForbiddenNicknamesConfig':
      return ['master_or_senior', 'canManageServers', 'canManageTasks', 'canKickPlayers', 'canBanPlayers'];
    case 'saveAdmin':
    case 'deleteAdmin':
    case 'updateAdminPermissions':
      return 'master_or_senior';
    case 'clearChatLogs':
    case 'deleteChatLog':
      return ['master_or_senior', 'canManageServers'];
    case 'logChat':
      return ['canSendChatMessages', 'canSendDirectMessages', 'canManageTasks'];
    case 'saveDossier':
    case 'batchImportDossiers':
    case 'deleteDossier':
      return ['canManageNotes', 'master_or_senior', 'canManageServers'];
    case 'exportDatabaseSqlDump':
    case 'cleanDatabaseDuplicatesAndInvalidIps':
    case 'optimizeDatabaseTables':
    case 'saveBackupNode':
    case 'deleteBackupNode':
      return ['canManageBackups', 'master_or_senior'];
    default:
      return 'master_or_senior';
  }
}

/**
 * @param {any} req
 * @param {Record<string, any>} [body]
 * @param {string | string[] | null} [permissionKey]
 * @param {string | null} [serverId]
 * @returns {Promise<{ authorized: boolean; statusCode?: number; admin?: any; error?: string }>}
 */
async function verifyAdminPermission(req, body = {}, permissionKey = null, serverId = '') {
  const token = extractSessionTokenFromRequest(req, body);
  if (!token) {
    return {
      authorized: false,
      statusCode: 401,
      error: 'Требуется авторизация: отсутствует токен сессии администратора',
    };
  }

  const tokenCheck = verifyAdminSessionToken(token);
  if (!tokenCheck.valid || !tokenCheck.aid) {
    return {
      authorized: false,
      statusCode: 401,
      error: 'Сессия недействительна или истекла. Выполните вход повторно.',
    };
  }

  const admins = await ensureServerAdminsFreshFromSql(1500);
  const found = (admins || []).find((a) => a && String(a.id) === tokenCheck.aid);
  if (!found || found.isActive === false) {
    return {
      authorized: false,
      statusCode: 401,
      error: 'Учётная запись администратора не найдена или отключена',
    };
  }

  if (permissionKey && !evaluateAdminPermission(found, permissionKey, serverId)) {
    return {
      authorized: false,
      statusCode: 403,
      error: 'Недостаточно прав доступа для выполнения этой операции',
    };
  }

  return { authorized: true, statusCode: 200, admin: found };
}

async function verifyMasterAdminRequest(req, body = {}) {
  return verifyAdminPermission(req, body, 'master_or_senior');
}

function getFullServerConfigForMaster() {
  const mem = process.memoryUsage ? process.memoryUsage() : { rss: 0, heapUsed: 0 };
  const upnp = getServerUpnpStatus();
  let activeSessions = 0;
  for (const sess of persistentRconSessions.values()) {
    if (sess && sess.authenticated) activeSessions += 1;
  }
  return {
    success: true,
    runtime: { ...serverRuntimeConfig },
    sql: {
      host: activeMariaConfig.host,
      port: Number(activeMariaConfig.port) || 3306,
      database: activeMariaConfig.database,
      user: '',
      hasUser: Boolean(activeMariaConfig.user),
      hasPassword: Boolean(activeMariaConfig.password),
      yandexDiskUrl: activeMariaConfig.yandexDiskUrl || YANDEX_DISK_PUBLIC_URL,
      allowLocalOfflineMode: activeMariaConfig.allowLocalOfflineMode !== false,
      forceLocalOfflineMode: Boolean(activeMariaConfig.forceLocalOfflineMode),
      backupDatabases: (activeMariaConfig.backupDatabases || []).map((b) =>
        sanitizeBackupDbForClient({
          id: b.id,
          name: b.name,
          host: b.host,
          port: b.port,
          database: b.database,
          user: b.user,
          password: b.password,
          ssl: Boolean(b.ssl),
          enabled: b.enabled !== false,
          priority: b.priority,
          isConnected: Boolean(b.isConnected),
          lastError: b.lastError || '',
          latencyMs: Number(b.latencyMs) || 0,
        })
      ),
    },
    upnp,
    metrics: {
      version: APP_SERVER_VERSION,
      pid: process.pid,
      hostname: os.hostname ? os.hostname() : '',
      platform: os.platform ? os.platform() : '',
      nodeVersion: process.version,
      uptimeSec: Math.round(process.uptime()),
      memoryRssMb: Math.round((mem.rss || 0) / 1048576),
      memoryHeapMb: Math.round((mem.heapUsed || 0) / 1048576),
      listeningPort: activeServerListeningPort,
      localIp: upnp.localIp || detectLocalIpv4Address(),
      externalIp: upnp.externalIp || '',
      activeWsClients: connectedLiveEventWsClients.size,
      activeSseClients: connectedLiveEventSseClients.size,
      rconActiveSessions: activeSessions,
      sqlConnected: !isMysqlFailoverActive,
      adminsCount: Array.isArray(cloudFailoverState?.adminAccounts) ? cloudFailoverState.adminAccounts.length : 0,
      serversCount: Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers.length : 0,
      queue: serverTransactionQueue.getSnapshot(),
    },
    timestamp: Date.now(),
  };
}

async function updateFullServerConfigByMaster(body = {}, actorAdmin = null) {
  const { promise } = serverTransactionQueue.enqueue({
    operationKey: 'server:config:update',
    label: `Обновление конфигурации Сервера (${actorAdmin?.nickname || actorAdmin?.login || 'Master'}) — Приоритет 5`,
    command: 'SERVER_CONFIG_UPDATE',
    dedupeKey: 'server:config:update',
    priority: 5,
    execute: async ({ addStep }) => {
      const prevRuntime = { ...serverRuntimeConfig };
      const runtimePatch = body.runtime && typeof body.runtime === 'object' ? body.runtime : body;
      const nextRuntime = saveServerRuntimeConfig(runtimePatch);
      addStep('runtime_saved', 'Системные параметры сервера сохранены в зашифрованном файле');

      const sqlPatch = body.sql && typeof body.sql === 'object' ? body.sql : null;
      let sqlTestResult = null;
      if (sqlPatch && sqlPatch.host) {
        addStep('sql_update', `Применение конфигурации SQL (${sqlPatch.host}:${sqlPatch.port || 3306})`);
        updateActiveMariaConfig({
          host: sqlPatch.host,
          port: sqlPatch.port,
          ...(!isMaskedSecretPlaceholder(sqlPatch.user) ? { user: sqlPatch.user } : {}),
          ...(!isMaskedSecretPlaceholder(sqlPatch.password) ? { password: sqlPatch.password } : {}),
          database: sqlPatch.database,
          yandexDiskUrl: sqlPatch.yandexDiskUrl,
          allowLocalOfflineMode: sqlPatch.allowLocalOfflineMode,
          forceLocalOfflineMode: sqlPatch.forceLocalOfflineMode,
        });
        if (body.testSqlAfterSave) {
          sqlTestResult = await testAndInitMySQL({ config: activeMariaConfig }).catch((err) => ({
            success: false,
            error: err?.message || 'Ошибка подключения SQL',
          }));
        }
      }

      if (
        prevRuntime.rconMaintainerIntervalMs !== nextRuntime.rconMaintainerIntervalMs ||
        prevRuntime.sqlRefreshIntervalMs !== nextRuntime.sqlRefreshIntervalMs
      ) {
        addStep('loops_restart', 'Перезапуск интервалов опроса RCON и SQL на сервере');
        restartServerLoopsFromConfig();
      }
      if (
        prevRuntime.autoCloudBackupEnabled !== nextRuntime.autoCloudBackupEnabled ||
        prevRuntime.autoCloudBackupIntervalMs !== nextRuntime.autoCloudBackupIntervalMs
      ) {
        startAutoCloudBackupAndFailoverLoop();
      }

      let upnpStatus = getServerUpnpStatus();
      const upnpChanged =
        prevRuntime.upnpEnabled !== nextRuntime.upnpEnabled ||
        prevRuntime.upnpTcpEnabled !== nextRuntime.upnpTcpEnabled ||
        prevRuntime.upnpUdpEnabled !== nextRuntime.upnpUdpEnabled ||
        prevRuntime.upnpLeaseTtlSec !== nextRuntime.upnpLeaseTtlSec ||
        prevRuntime.upnpAutoRenew !== nextRuntime.upnpAutoRenew ||
        JSON.stringify(prevRuntime.upnpAdditionalPorts) !== JSON.stringify(nextRuntime.upnpAdditionalPorts);

      if (body.applyUpnpNow || upnpChanged) {
        addStep('upnp_apply', nextRuntime.upnpEnabled ? 'Применение UPnP-правил проброса портов' : 'Отключение UPnP-проброса портов');
        upnpStatus = nextRuntime.upnpEnabled
          ? await performServerUpnpMapping({ force: true })
          : await performServerUpnpUnmap();
      }

      const fullConfig = getFullServerConfigForMaster();
      broadcastRealtimeRconEvent('server:config_updated', { config: fullConfig }, { source: 'master-admin' });

      return {
        ...fullConfig,
        sqlTestResult,
        upnpStatus,
        restartRequiredForPort: Number(nextRuntime.listenPort) !== Number(activeServerListeningPort),
      };
    },
  });
  return await promise;
}

async function restartServerSubsystems() {
  restartServerLoopsFromConfig();
  startAutoCloudBackupAndFailoverLoop();
  await bootstrapServerFromSql(true).catch(() => {});
  ensureAllConfiguredServersRconConnected();
  const upnp = serverRuntimeConfig.upnpEnabled ? await performServerUpnpMapping({ silent: true }) : getServerUpnpStatus();
  return {
    success: true,
    status: getServerHealthStatus(),
    upnp,
    timestamp: Date.now(),
  };
}

async function getAuthoritativeServersList(options = {}) {
  if (options.refreshFromSql !== false) {
    await bootstrapServerFromSql(Boolean(options.forceSqlRefresh));
  }
  const rawList = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
  const enriched = rawList
    .filter((s) => s && s.id && !globalDeletedTombstones.servers.has(String(s.id).trim()))
    .map(computeAuthoritativeServerRecord)
    .sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0));
  return enriched;
}

async function manageServerOnServer(operation, payload = {}) {
  const op = String(operation || '').toLowerCase();
  const srvId = String(payload?.id || (op === 'add' ? `server-${Date.now()}` : '')).trim();
  const dedupeKey = `server:manage:${op}:${srvId || 'reorder'}`;

  const { txId, promise } = serverTransactionQueue.enqueue({
    operationKey: `server:${op}`,
    label: `Управление серверами (${op}) — Приоритет 5`,
    command: `SERVER_${op.toUpperCase()} ${srvId || ''}`,
    dedupeKey,
    priority: 5,
    execute: async ({ addStep }) => {
      if (op === 'reorder') {
        const orderedIds = Array.isArray(payload?.orderedIds) ? payload.orderedIds : [];
        addStep('sql_reorder', `Обновление порядка ${orderedIds.length} серверов в SQL`);
        const res = await mutateMariaDB({
          config: activeMariaConfig,
          action: 'saveServerOrder',
          payload: { orderedIds },
        });
        if (!res || !res.success) {
          throw new Error(res?.error || 'Не удалось сохранить порядок серверов в SQL');
        }
        return {
          success: true,
          servers: (await getAuthoritativeServersList({ refreshFromSql: false })).map(sanitizeServerForClient),
          txId,
        };
      }

      if (op === 'delete') {
        if (!srvId) throw new Error('Не указан ID сервера для удаления');
        addStep('sql_delete', `Удаление сервера ${srvId} из SQL`);
        const res = await mutateMariaDB({
          config: activeMariaConfig,
          action: 'deleteServer',
          payload: { id: srvId },
        });
        if (!res || !res.success) {
          throw new Error(res?.error || 'Ошибка удаления сервера в SQL');
        }
        return {
          success: true,
          deletedId: srvId,
          servers: (await getAuthoritativeServersList({ refreshFromSql: false })).map(sanitizeServerForClient),
          txId,
        };
      }

      if (op === 'add' || op === 'update') {
        const prevIdx = (cloudFailoverState.servers || []).findIndex((s) => s.id === srvId);
        const prevSnapshot = prevIdx >= 0 ? { ...cloudFailoverState.servers[prevIdx] } : null;
        const prevVault = serverCredentialsVaultById.get(srvId) || null;
        const enabled =
          payload.enabled !== undefined
            ? Boolean(payload.enabled)
            : prevSnapshot
            ? prevSnapshot.enabled !== false
            : true;

        const incomingRconPort = Number(payload.rconPort || payload.rcon_port || 0);
        const resolvedRconPort =
          incomingRconPort > 0
            ? incomingRconPort
            : Number(prevVault?.rconPort || prevSnapshot?.rconPort || prevSnapshot?.nodeConfig?.rconPort || 0) || 2306;
        const resolvedRconPassword =
          !isMaskedSecretPlaceholder(payload.rconPassword)
            ? String(payload.rconPassword)
            : !isMaskedSecretPlaceholder(prevVault?.rconPassword)
            ? String(prevVault.rconPassword)
            : !isMaskedSecretPlaceholder(prevSnapshot?.rconPassword)
            ? String(prevSnapshot.rconPassword)
            : '';
        const mergedNodeCfg =
          payload.nodeConfig && typeof payload.nodeConfig === 'object'
            ? mergePreservingNodeConfigSecrets(prevSnapshot?.nodeConfig, payload.nodeConfig)
            : prevSnapshot?.nodeConfig;

        const baseRecord = {
          ...(prevSnapshot || {}),
          ...payload,
          id: srvId,
          rconPort: resolvedRconPort,
          rconPassword: resolvedRconPassword,
          ...(mergedNodeCfg ? { nodeConfig: mergedNodeCfg } : {}),
          enabled,
          allowNew: op === 'add',
          isExplicitAdminSave: true,
        };

        let inspectRes = null;
        if (enabled && !payload.skipRconProbe && (baseRecord.ip || prevSnapshot?.ip)) {
          addStep('rcon_probe', `Проверка подключения к RCON/A2S для ${baseRecord.name || baseRecord.ip}`);
          try {
            inspectRes = await connectAndInspectArmaServer({
              ...baseRecord,
              serverId: srvId,
              forceTestEnabled: true,
            });
          } catch {
            inspectRes = null;
          }
        } else if (!enabled) {
          addStep('rcon_stop', 'Сервер выключен — отключение активных RCON-сессий');
          for (const [sessKey, sessObj] of persistentRconSessions.entries()) {
            if (sessObj && (String(sessObj.serverId || '') === srvId || sessKey.startsWith(`${srvId}:`))) {
              destroyPersistentRconSession(sessKey);
            }
          }
        }

        const mergedRecord = {
          ...baseRecord,
          currentMap:
            payload.currentMap ||
            (inspectRes && inspectRes.currentMap && !inspectRes.currentMap.includes('Не определена')
              ? inspectRes.currentMap
              : prevSnapshot?.currentMap || ''),
          mission:
            payload.mission ||
            (inspectRes && inspectRes.mission && !inspectRes.mission.includes('Не выбрана')
              ? inspectRes.mission
              : prevSnapshot?.mission || ''),
          playersOnline: enabled ? (inspectRes ? inspectRes.playersOnline || 0 : prevSnapshot?.playersOnline || 0) : 0,
          maxPlayers: inspectRes?.maxPlayers || baseRecord.maxPlayers || 64,
          isOnline: enabled ? Boolean(inspectRes?.success) : false,
          queryLatencyMs: enabled ? (inspectRes?.latencyMs || prevSnapshot?.queryLatencyMs || 0) : 0,
          uptime: enabled ? (inspectRes?.success ? 'Онлайн' : 'Офлайн') : 'Выключен',
          lastQueryTime: new Date().toISOString(),
        };

        addStep('sql_save', `Сохранение сервера ${mergedRecord.name || srvId} в SQL`);
        const mutRes = await mutateMariaDB({
          config: activeMariaConfig,
          action: 'saveServer',
          payload: mergedRecord,
        });
        if (!mutRes || !mutRes.success) {
          throw new Error(mutRes?.error || 'Не удалось сохранить сервер в SQL');
        }

        const authServer = sanitizeServerForClient(computeAuthoritativeServerRecord(mergedRecord));
        if (enabled) {
          setTimeout(() => ensureAllConfiguredServersRconConnected(), 100);
        }
        return {
          success: true,
          server: authServer,
          inspect: inspectRes,
          servers: (await getAuthoritativeServersList({ refreshFromSql: false })).map(sanitizeServerForClient),
          txId,
        };
      }

      throw new Error(`Неизвестная операция управления серверами: ${op}`);
    },
  });

  try {
    return await promise;
  } catch (err) {
    return {
      success: false,
      error: err?.message || 'Ошибка управления серверами',
      txId,
    };
  }
}

async function executeServerTransaction(body = {}) {
  const op = String(body.operationKey || body.type || 'tx:generic');
  const priority = normalizeExecutionPriority(body.priority, 3);
  const command = String(body.command || op);
  const dedupeKey = body.dedupeKey ? String(body.dedupeKey) : `${op}::${JSON.stringify(body.payload || {})}`;

  const { txId, promise } = serverTransactionQueue.enqueue({
    operationKey: op,
    label: String(body.label || op),
    command,
    dedupeKey,
    priority,
    execute: async ({ addStep }) => {
      addStep('dispatch', `Сервер принял транзакцию (${op}, приоритет ${priority})`);
      if (op === 'rcon:command') {
        const res = await executeDirectRconCommand(body.payload || {});
        addStep('rcon_response', res?.authenticated ? 'Ответ RCON получен' : `RCON ошибка: ${res?.error || 'нет ответа'}`);
        return res;
      }
      if (op === 'rcon:inspect') {
        const res = await connectAndInspectArmaServer(body.payload || {});
        addStep('inspect_response', res?.success ? 'Опрос завершён' : `Ошибка опроса: ${res?.rconError || ''}`);
        return res;
      }
      if (op === 'sql:mutate') {
        const res = await mutateMariaDB({ ...(body.payload || {}), _viewerAdmin: body._viewerAdmin || null });
        addStep('sql_response', res?.success ? 'Запись SQL выполнена' : `SQL ошибка: ${res?.error || ''}`);
        return res;
      }
      if (op === 'sql:sync') {
        const res = await syncMariaDB({ ...(body.payload || {}), _viewerAdmin: body._viewerAdmin || null });
        addStep('sql_sync_response', res?.success ? 'Синхронизация SQL выполнена' : `SQL ошибка: ${res?.error || ''}`);
        return res;
      }
      throw new Error(`Неподдерживаемая серверная транзакция: ${op}`);
    },
  });

  try {
    const data = await promise;
    const snap = serverTransactionQueue.getSnapshot();
    const trace = snap.recentHistory.find((h) => h.txId === txId) || null;
    return { success: true, txId, data, tx: trace };
  } catch (err) {
    const snap = serverTransactionQueue.getSnapshot();
    const trace = snap.recentHistory.find((h) => h.txId === txId) || null;
    return { success: false, txId, error: err?.message || 'Ошибка транзакции', tx: trace };
  }
}

// ============================================================================
// SERVER-SIDE ADMIN CREDENTIALS & AUTHORITATIVE AUTHENTICATION ENGINE
// Logins & passwords are configured and verified strictly on the Server.
// ============================================================================
const SERVER_ADMINS_FILE_PATH = path.join(SERVER_DATA_DIR, 'server-admins.json');

function sanitizeAdminForClient(admin, viewerAdmin = null) {
  if (!admin || typeof admin !== 'object') return admin;
  const copy = { ...admin };
  delete copy.encryptedLogin;
  delete copy.encryptedPasswordHash;
  delete copy.rememberToken;
  copy.passwordHash = '';
  const viewerIsMaster = Boolean(viewerAdmin && viewerAdmin.role === 'master');
  const isSelf = Boolean(viewerAdmin && viewerAdmin.id && String(viewerAdmin.id) === String(copy.id));
  if (viewerAdmin && !viewerIsMaster && !isSelf) {
    copy.login = '';
  }
  return copy;
}

function cleanAuthIpAddress(ipStr) {
  const s = String(ipStr || '').trim().replace(/^::ffff:/i, '');
  if (!s) return '';
  if (s.includes(':') && !s.includes('[')) {
    return s.split(':')[0].trim();
  }
  return s;
}

function loadServerAdminsConfigFile() {
  try {
    let entries = [];
    if (fs.existsSync(SERVER_ADMINS_FILE_PATH)) {
      const rawText = fs.readFileSync(SERVER_ADMINS_FILE_PATH, 'utf8').trim();
      if (rawText) {
        const parsed = JSON.parse(rawText);
        if (Array.isArray(parsed)) entries = parsed;
        else if (parsed && Array.isArray(parsed.admins)) entries = parsed.admins;
      }
    } else {
      // Create initial server-admins.json from default failover list so operator can configure admins on the Server
      saveServerAdminsFile();
    }

    if (Array.isArray(entries) && entries.length > 0) {
      const byLogin = new Map(
        (cloudFailoverState.adminAccounts || []).map((a) => [String(a.login || '').toLowerCase(), a])
      );
      for (const rawEntry of entries) {
        if (!rawEntry || !rawEntry.login) continue;
        const login = String(decryptServerSecret(rawEntry.login)).trim();
        const plainPass = String(
          decryptServerSecret(rawEntry.password || rawEntry.passwordHash || '')
        ).trim();
        if (!login) continue;
        const existing = byLogin.get(login.toLowerCase());
        const id = String(rawEntry.id || existing?.id || `admin-srv-${login.toLowerCase().replace(/[^a-z0-9_-]/g, '')}`);
        if (globalDeletedTombstones.admins.has(id)) continue;
        const role = rawEntry.role || existing?.role || 'admin';
        const isMaster = role === 'master';
        const merged = {
          ...(existing || {}),
          ...rawEntry,
          id,
          login,
          passwordHash: plainPass ? ensurePasswordHashedScrypt(plainPass) : (existing?.passwordHash || ''),
          nickname: String(rawEntry.nickname || existing?.nickname || login).trim(),
          role,
          isActive: rawEntry.isActive !== false,
          canManageServers: isMaster || Boolean(rawEntry.canManageServers ?? existing?.canManageServers),
          canKickPlayers: isMaster || (rawEntry.canKickPlayers ?? existing?.canKickPlayers ?? true),
          canBanPlayers: isMaster || (rawEntry.canBanPlayers ?? existing?.canBanPlayers ?? role !== 'moderator'),
          canUnbanPlayers: isMaster || (rawEntry.canUnbanPlayers ?? existing?.canUnbanPlayers ?? role !== 'moderator'),
          canResetBanCounter: isMaster || (rawEntry.canResetBanCounter ?? existing?.canResetBanCounter ?? role !== 'moderator'),
          canChangeMission: isMaster || (rawEntry.canChangeMission ?? existing?.canChangeMission ?? role !== 'moderator'),
          canManageTasks: isMaster || (rawEntry.canManageTasks ?? existing?.canManageTasks ?? role !== 'moderator'),
          canSendRconCommands: isMaster || (rawEntry.canSendRconCommands ?? existing?.canSendRconCommands ?? role !== 'moderator'),
          canSendDirectMessages: isMaster || (rawEntry.canSendDirectMessages ?? existing?.canSendDirectMessages ?? true),
          canManageNotes: isMaster || (rawEntry.canManageNotes ?? existing?.canManageNotes ?? true),
          canViewChat: isMaster || (rawEntry.canViewChat ?? existing?.canViewChat ?? true),
          canSendChatMessages: isMaster || (rawEntry.canSendChatMessages ?? existing?.canSendChatMessages ?? true),
          canExportChatHistory: isMaster || (rawEntry.canExportChatHistory ?? existing?.canExportChatHistory ?? true),
          canViewStats: isMaster || (rawEntry.canViewStats ?? existing?.canViewStats ?? true),
          canManageBackups: isMaster || Boolean(rawEntry.canManageBackups ?? existing?.canManageBackups),
          createdAt: rawEntry.createdAt || existing?.createdAt || new Date().toISOString(),
          mustChangeCredentials: Boolean(rawEntry.mustChangeCredentials),
        };
        delete merged.password;
        byLogin.set(login.toLowerCase(), merged);
      }
      cloudFailoverState.adminAccounts = Array.from(byLogin.values());
    }

    // Optional CLI/Env server admin override: ARMA_ADMIN_LOGIN + ARMA_ADMIN_PASSWORD or --admin-login= --admin-password=
    const cliLoginArg = process.argv.find((a) => a.startsWith('--admin-login='));
    const cliPassArg = process.argv.find((a) => a.startsWith('--admin-password='));
    const cliRoleArg = process.argv.find((a) => a.startsWith('--admin-role='));
    const cliNickArg = process.argv.find((a) => a.startsWith('--admin-nickname='));
    const envLogin = String((cliLoginArg ? cliLoginArg.split('=')[1] : process.env.ARMA_ADMIN_LOGIN) || '').trim();
    const envPass = String((cliPassArg ? cliPassArg.split('=')[1] : process.env.ARMA_ADMIN_PASSWORD) || '').trim();
    const envRole = String((cliRoleArg ? cliRoleArg.split('=')[1] : process.env.ARMA_ADMIN_ROLE) || 'master').trim();
    const envNick = String((cliNickArg ? cliNickArg.split('=')[1] : process.env.ARMA_ADMIN_NICKNAME) || envLogin).trim();
    if (envLogin && envPass) {
      const hashedEnvPass = ensurePasswordHashedScrypt(envPass);
      const idx = cloudFailoverState.adminAccounts.findIndex(
        (a) => String(a.login || '').toLowerCase() === envLogin.toLowerCase()
      );
      if (idx >= 0) {
        cloudFailoverState.adminAccounts[idx] = {
          ...cloudFailoverState.adminAccounts[idx],
          passwordHash: hashedEnvPass,
          role: envRole || cloudFailoverState.adminAccounts[idx].role,
          isActive: true,
        };
      } else {
        cloudFailoverState.adminAccounts.push({
          id: `admin-env-${envLogin.toLowerCase().replace(/[^a-z0-9_-]/g, '')}`,
          login: envLogin,
          passwordHash: hashedEnvPass,
          nickname: envNick || envLogin,
          role: envRole || 'master',
          isActive: true,
          canManageServers: envRole === 'master',
          createdAt: new Date().toISOString(),
          mustChangeCredentials: false,
        });
      }
      saveServerAdminsFile();
    }
  } catch {
    // ignore server-admins load errors
  }
}

function saveServerAdminsFile() {
  try {
    const list = (cloudFailoverState.adminAccounts || []).map((a) => ({
      id: a.id,
      login: a.login,
      passwordHash: ensurePasswordHashedScrypt(decryptServerSecret(a.passwordHash || '')),
      nickname: a.nickname,
      role: a.role || 'admin',
      isActive: a.isActive !== false,
      mustChangeCredentials: Boolean(a.mustChangeCredentials),
      createdAt: a.createdAt || new Date().toISOString(),
      lastLogin: a.lastLogin || undefined,
      canManageServers: Boolean(a.canManageServers),
      allowedServerIds: a.allowedServerIds,
    }));
    atomicWriteFileSync(
      SERVER_ADMINS_FILE_PATH,
      JSON.stringify(
        {
          _comment:
            'Учётные записи администраторов на Сервере Arma Commander (пароли хранятся в виде стойких хэшей scrypt$v1$).',
          updatedAt: new Date().toISOString(),
          admins: list,
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {
    // ignore read-only disk
  }
}

loadServerAdminsConfigFile();

async function ensureServerAdminsFreshFromSql(timeoutMs = 2500) {
  loadServerAdminsConfigFile();
  try {
    await Promise.race([
      bootstrapServerFromSql(false),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  } catch {
    // fallback to server memory / server-admins.json
  }
  loadServerAdminsConfigFile();
  return Array.isArray(cloudFailoverState.adminAccounts) ? cloudFailoverState.adminAccounts : [];
}

function resolveRequestClientIp(req, clientIdentity) {
  // Always prioritize server-observed TCP socket / trusted reverse-proxy IP to prevent rate-limit spoofing
  const trustedIp = cleanAuthIpAddress(resolveTrustedClientIp(req));
  if (trustedIp && trustedIp !== '127.0.0.1' && trustedIp !== '::1') {
    return trustedIp;
  }
  const identityIp = cleanAuthIpAddress(clientIdentity?.ip || '');
  if (identityIp && identityIp !== '127.0.0.1' && identityIp !== '::1' && !identityIp.includes('Определение')) {
    return identityIp;
  }
  return trustedIp || identityIp || '127.0.0.1';
}

async function authenticateAdminOnServer(body = {}, req = null) {
  const login = String(body?.login || '').trim();
  const password = String(body?.password || '');
  const rememberMe = body?.rememberMe !== false;
  const clientIdentity = body?.clientIdentity || {};
  const clientIp = resolveRequestClientIp(req, clientIdentity);

  if (!login || !password) {
    return {
      success: false,
      statusCode: 400,
      error: 'Укажите логин и пароль администратора.',
    };
  }

  const rateCheck = serverLoginRateLimiter.check(clientIp, login);
  if (!rateCheck.allowed) {
    return {
      success: false,
      statusCode: 429,
      retryAfterSec: rateCheck.retryAfterSec,
      error: `Слишком много неудачных попыток входа. Повторите попытку через ${rateCheck.retryAfterSec} сек.`,
    };
  }

  const admins = await ensureServerAdminsFreshFromSql(2500);

  // If server has 0 admins registered (e.g. after reset or when MySQL is unconfigured), auto-bootstrap the first login as Master Admin
  if (admins.length === 0) {
    if (login.length < 3 || password.length < 4) {
      return {
        success: false,
        statusCode: 400,
        error: 'На сервере ещё нет администраторов. Для создания первого Старшего Администратора укажите логин (от 3 символов) и пароль (от 4 символов).',
      };
    }
    const nowIso = new Date().toISOString();
    const deviceLabel = String(clientIdentity?.deviceLabel || 'Клиент Arma Commander').trim();
    const newRememberToken = rememberMe
      ? `rt_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`
      : undefined;
    const bootstrappedMaster = {
      id: `admin-master-${Date.now()}`,
      login,
      passwordHash: hashPasswordScrypt(password),
      nickname: login,
      role: 'master',
      isActive: true,
      canManageServers: true,
      canKickPlayers: true,
      canBanPlayers: true,
      canUnbanPlayers: true,
      canResetBanCounter: true,
      canChangeMission: true,
      canManageTasks: true,
      canSendRconCommands: true,
      canSendDirectMessages: true,
      canManageNotes: true,
      canViewChat: true,
      canSendChatMessages: true,
      canExportChatHistory: true,
      canViewStats: true,
      canManageBackups: true,
      createdAt: nowIso,
      lastLogin: nowIso,
      lastActiveAt: nowIso,
      lastLoginIp: clientIp,
      lastLoginDevice: deviceLabel,
      trustedDeviceId: rememberMe ? clientIdentity?.deviceId : undefined,
      trustedHardwareSig: rememberMe ? clientIdentity?.hardwareSig : undefined,
      trustedDeviceLabel: rememberMe ? deviceLabel : undefined,
      trustedIp: rememberMe ? clientIp : undefined,
      rememberToken: rememberMe ? newRememberToken : undefined,
      mustChangeCredentials: false,
    };
    cloudFailoverState.adminAccounts = [bootstrappedMaster];
    saveServerAdminsFile();
    await mutateMariaDB({
      config: activeMariaConfig,
      action: 'saveAdmin',
      payload: bootstrappedMaster,
    }).catch(() => {});

    serverLoginRateLimiter.recordSuccess(clientIp, login);
    const sessionToken = issueAdminSessionToken(bootstrappedMaster);
    return {
      success: true,
      account: sanitizeAdminForClient(bootstrappedMaster),
      rememberToken: newRememberToken || null,
      sessionToken,
      mustChangeCredentials: false,
      serverTime: nowIso,
    };
  }

  const found = admins.find((a) => String(a?.login || '').trim().toLowerCase() === login.toLowerCase());

  if (!found) {
    serverLoginRateLimiter.recordFailure(clientIp, login);
    return {
      success: false,
      statusCode: 401,
      error: 'Администратор с таким логином не зарегистрирован на сервере. Используйте кнопку «Восстановление доступа / Настройка MySQL» ниже, чтобы сбросить пароль или настроить БД.',
    };
  }

  if (found.isActive === false) {
    return {
      success: false,
      statusCode: 403,
      error: 'Учётная запись деактивирована Мастер-Администратором.',
    };
  }

  const rawStored = String(found.passwordHash || found.encryptedPasswordHash || '').trim();
  const storedPassword = decryptServerSecret(rawStored);
  const verifyRes = verifyPasswordAgainstStored(password, rawStored, storedPassword);

  if (!verifyRes.matched) {
    serverLoginRateLimiter.recordFailure(clientIp, login);
    return {
      success: false,
      statusCode: 401,
      error: 'Неверный пароль администратора.',
    };
  }

  serverLoginRateLimiter.recordSuccess(clientIp, login);
  const nowIso = new Date().toISOString();
  const deviceLabel = String(clientIdentity?.deviceLabel || 'Клиент Arma Commander').trim();
  const newRememberToken = rememberMe
    ? `rt_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`
    : undefined;
  const upgradedPasswordHash =
    verifyRes.needsUpgrade || !isScryptHash(rawStored) ? hashPasswordScrypt(password) : rawStored;

  const updatedAdmin = {
    ...found,
    passwordHash: upgradedPasswordHash,
    lastLogin: nowIso,
    lastActiveAt: nowIso,
    lastLoginIp: clientIp,
    lastLoginDevice: deviceLabel,
    trustedDeviceId: rememberMe ? (clientIdentity?.deviceId || found.trustedDeviceId) : undefined,
    trustedHardwareSig: rememberMe ? (clientIdentity?.hardwareSig || found.trustedHardwareSig) : undefined,
    trustedDeviceLabel: rememberMe ? deviceLabel : undefined,
    trustedIp: rememberMe ? clientIp : undefined,
    rememberToken: rememberMe ? newRememberToken : undefined,
  };

  await mutateMariaDB({
    config: activeMariaConfig,
    action: 'saveAdmin',
    payload: updatedAdmin,
  }).catch(() => {});
  saveServerAdminsFile();

  const sessionToken = issueAdminSessionToken(updatedAdmin);
  return {
    success: true,
    account: sanitizeAdminForClient(updatedAdmin),
    rememberToken: newRememberToken || null,
    sessionToken,
    mustChangeCredentials: Boolean(updatedAdmin.mustChangeCredentials),
    serverTime: nowIso,
  };
}

const MASTER_RECOVERY_KEY_FILE_PATH = path.join(SERVER_DATA_DIR, 'MASTER-RECOVERY-KEY.txt');
const activeMasterRecoveryGrants = new Map();

function generateFormattedMasterRecoveryKey() {
  const seg = () => crypto.randomBytes(2).toString('hex').toUpperCase();
  return `ARK-${seg()}-${seg()}-${seg()}-${seg()}`;
}

function ensureMasterRecoveryKeyFile(forceRegenerate = false) {
  try {
    if (!forceRegenerate && fs.existsSync(MASTER_RECOVERY_KEY_FILE_PATH)) {
      const content = fs.readFileSync(MASTER_RECOVERY_KEY_FILE_PATH, 'utf8');
      const match = content.match(/ARK-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}/i);
      if (match && match[0]) {
        return { key: match[0].toUpperCase(), filePath: MASTER_RECOVERY_KEY_FILE_PATH };
      }
    }
    const newKey = generateFormattedMasterRecoveryKey();
    const banner = [
      '========================================================================',
      ' ARMA COMMANDER SERVER — КЛЮЧ АВАРИЙНОГО ВОССТАНОВЛЕНИЯ (MASTER ADMIN)',
      '========================================================================',
      '',
      ` МАСТЕР-КЛЮЧ ВЛАДЕЛЬЦА ПРОЕКТА: ${newKey}`,
      '',
      ' Назначение:',
      ' Этот ключ доступен ТОЛЬКО владельцу сервера (Старшему Администратору).',
      ' Обычные администраторы не имеют к нему доступа и не видят меню сброса.',
      '',
      ' Как открыть окно аварийного восстановления и настройки MySQL:',
      ' 1. На экране входа нажмите комбинацию клавиш Ctrl + Shift + F12',
      '    (или кликните 5 раз подряд по логотипу ARMA COMMANDER).',
      ' 2. Введите данный Мастер-ключ (или текущий пароль от MySQL).',
      '========================================================================',
      '',
    ].join('\r\n');
    atomicWriteFileSync(MASTER_RECOVERY_KEY_FILE_PATH, banner, 'utf8');
    return { key: newKey, filePath: MASTER_RECOVERY_KEY_FILE_PATH };
  } catch {
    return { key: 'ARK-0000-MASTER-LOCAL', filePath: MASTER_RECOVERY_KEY_FILE_PATH };
  }
}

// Ensure key file is generated on server boot
ensureMasterRecoveryKeyFile(false);

function issueMasterRecoveryGrantToken() {
  const token = `mrg_${Date.now().toString(36)}_${crypto.randomBytes(16).toString('hex')}`;
  activeMasterRecoveryGrants.set(token, Date.now() + 15 * 60 * 1000);
  return token;
}

function isValidMasterRecoveryGrantToken(token) {
  const clean = String(token || '').trim();
  if (!clean || !activeMasterRecoveryGrants.has(clean)) return false;
  const exp = activeMasterRecoveryGrants.get(clean);
  if (Date.now() > exp) {
    activeMasterRecoveryGrants.delete(clean);
    return false;
  }
  return true;
}

async function verifyMasterRecoveryAuthorization(body = {}, req = null) {
  // 1. Check active Master Admin session header/body
  try {
    const perm = await verifyAdminPermission(req, body || {}, null);
    if (perm && perm.authorized && perm.admin && perm.admin.role === 'master') {
      return { authorized: true, method: 'master_session' };
    }
  } catch {}

  // 2. Check previously issued recoveryGrantToken (from /api/auth/verify-master-recovery)
  const headerGrant = req && req.headers ? String(req.headers['x-master-recovery-token'] || '').trim() : '';
  const bodyGrant = String(body?.recoveryGrantToken || body?.verifyDbPassword || '').trim();
  if (isValidMasterRecoveryGrantToken(headerGrant) || isValidMasterRecoveryGrantToken(bodyGrant)) {
    return { authorized: true, method: 'grant_token' };
  }

  // 3. Check if direct socket comes strictly from local loopback host (127.0.0.1 / ::1)
  const rawRemote = cleanAuthIpAddress(req?.socket?.remoteAddress || '');
  if (rawRemote === '127.0.0.1' || rawRemote === '::1') {
    return { authorized: true, method: 'local_host_loopback' };
  }

  // 4. Check if 0 admins exist at all or MySQL has no password (initial unconfigured bootstrap state)
  const admins = await ensureServerAdminsFreshFromSql(1000).catch(() => []);
  const masterAdmins = Array.isArray(admins)
    ? admins.filter((a) => a && (a.role === 'master' || a.is_master))
    : [];

  const currentDbPass = String(activeMariaConfig.password || '').trim();
  if (!currentDbPass || currentDbPass === '' || masterAdmins.length === 0) {
    return { authorized: true, method: 'unconfigured_bootstrap' };
  }

  // 5. Check explicit secret key provided by the user (Master Recovery Key, MySQL password from form, Vault Key, or Master Admin password)
  const recoveryClientIp = resolveRequestClientIp(req, body?.clientIdentity);
  const recoveryRate = serverLoginRateLimiter.check(recoveryClientIp, '__master_recovery__');
  if (!recoveryRate.allowed) {
    return {
      authorized: false,
      statusCode: 429,
      retryAfterSec: recoveryRate.retryAfterSec,
      error: `Слишком много неудачных попыток восстановления. Повторите через ${recoveryRate.retryAfterSec} сек.`,
    };
  }

  const candidateSecret = String(
    body?.recoveryKey || body?.verifyDbPassword || body?.mysql?.password || headerGrant || ''
  ).trim();

  if (candidateSecret) {
    const { key: diskMasterKey } = ensureMasterRecoveryKeyFile(false);
    if (
      diskMasterKey &&
      candidateSecret.toUpperCase() === diskMasterKey.toUpperCase()
    ) {
      serverLoginRateLimiter.recordSuccess(recoveryClientIp, '__master_recovery__');
      return { authorized: true, method: 'master_recovery_key_file' };
    }

    const envVaultKey = String(process.env.ARMA_VAULT_SECRET_KEY || '').trim();
    if (envVaultKey && envVaultKey !== 'CHANGE_ME_AES256_VAULT_KEY' && candidateSecret === envVaultKey) {
      serverLoginRateLimiter.recordSuccess(recoveryClientIp, '__master_recovery__');
      return { authorized: true, method: 'env_vault_key' };
    }

    if (currentDbPass && candidateSecret === currentDbPass) {
      serverLoginRateLimiter.recordSuccess(recoveryClientIp, '__master_recovery__');
      return { authorized: true, method: 'mysql_password' };
    }

    // Also allow current Master Admin password (scrypt + legacy compatible) if they know their admin password
    for (const mAdmin of masterAdmins) {
      const storedRaw = String(mAdmin.passwordHash || '').trim();
      const storedDec = decryptServerSecret(storedRaw);
      const checkRes = verifyPasswordAgainstStored(candidateSecret, storedRaw, storedDec);
      if (checkRes.matched) {
        serverLoginRateLimiter.recordSuccess(recoveryClientIp, '__master_recovery__');
        return { authorized: true, method: 'master_admin_password' };
      }
    }
    serverLoginRateLimiter.recordFailure(recoveryClientIp, '__master_recovery__');
  }

  // 6. Check if request comes from a remembered Master Admin hardware device token
  const deviceId = String(body?.deviceId || (req?.headers && req.headers['x-master-device-id']) || '').trim();
  const hardwareSig = String(body?.hardwareSig || (req?.headers && req.headers['x-master-hardware-sig']) || '').trim();
  const rememberToken = String(body?.rememberToken || (req?.headers && req.headers['x-master-remember-token']) || '').trim();
  if (deviceId && rememberToken && masterAdmins.length > 0) {
    const matchedMasterDevice = masterAdmins.find(
      (m) =>
        m.rememberToken &&
        m.rememberToken === rememberToken &&
        m.trustedDeviceId === deviceId &&
        (!m.trustedHardwareSig || !hardwareSig || m.trustedHardwareSig === hardwareSig)
    );
    if (matchedMasterDevice) {
      return { authorized: true, method: 'trusted_master_device' };
    }
  }

  return {
    authorized: false,
    error:
      'Доступ разрешён только Старшему Администратору проекта. Введите Мастер-ключ из файла MASTER-RECOVERY-KEY.txt на сервере, текущий пароль от MySQL или пароль Старшего Администратора.',
  };
}

async function handleEmergencyServerRecovery(body = {}, req = null) {
  const authCheck = await verifyMasterRecoveryAuthorization(body, req);
  if (!authCheck.authorized) {
    return {
      success: false,
      statusCode: authCheck.statusCode || 403,
      retryAfterSec: authCheck.retryAfterSec,
      error: authCheck.error,
    };
  }

  const action = String(body?.action || '').trim();

  if (action === 'reconfigure_mysql') {
    const mysqlCfg = body?.mysql || {};
    const host = String(mysqlCfg.host || '127.0.0.1').trim() || '127.0.0.1';
    const port = Number(mysqlCfg.port) || 3306;
    const user = String(mysqlCfg.user || 'root').trim() || 'root';
    const password = mysqlCfg.password !== undefined ? String(mysqlCfg.password) : activeMariaConfig.password || '';
    const database = String(mysqlCfg.database || 'arma_commander').trim() || 'arma_commander';

    // Close and clear any broken cached MySQL pools
    for (const pool of mariaPoolsByKey.values()) {
      try {
        await pool.end();
      } catch {}
    }
    mariaPoolsByKey.clear();
    mariaPoolInitPromisesByKey.clear();
    mariaSchemaInitByKey.clear();

    updateActiveMariaConfig({
      host,
      port,
      user,
      password,
      database,
      allowEmptyPassword: password === '',
      allowLocalOfflineMode: true,
      forceLocalOfflineMode: false,
    });
    writeEncryptedDiskJson(CONFIG_FILE_PATH, activeMariaConfig);

    // Also remove stale db-config.vault if present so it doesn't conflict
    try {
      const vaultFile = path.join(SERVER_DATA_DIR, 'db-config.vault');
      if (fs.existsSync(vaultFile)) fs.unlinkSync(vaultFile);
    } catch {}

    const testRes = await testAndInitMySQL({
      host,
      port,
      user,
      password,
      database,
    });

    if (!testRes || !testRes.success) {
      return {
        success: false,
        statusCode: 400,
        sqlConnected: false,
        error: testRes?.error || 'Не удалось подключиться к MySQL с указанными параметрами. Проверьте адрес, порт, логин и пароль СУБД.',
      };
    }

    await bootstrapServerFromSql(true).catch(() => {});
    return {
      success: true,
      sqlConnected: true,
      message: `Подключение к MySQL (${host}:${port}/${database}) успешно восстановлено и сохранено!`,
    };
  }

  if (action === 'reset_master_password') {
    const adminLogin = String(body?.adminLogin || '').trim();
    const adminNickname = String(body?.adminNickname || adminLogin).trim() || adminLogin;
    const newPassword = String(body?.newPassword || '').trim();

    if (adminLogin.length < 3) {
      return { success: false, statusCode: 400, error: 'Логин Старшего Администратора должен содержать минимум 3 символа.' };
    }
    if (newPassword.length < 4) {
      return { success: false, statusCode: 400, error: 'Новый пароль должен содержать минимум 4 символа.' };
    }

    await ensureServerAdminsFreshFromSql(1500).catch(() => {});
    const nowIso = new Date().toISOString();
    const list = Array.isArray(cloudFailoverState.adminAccounts) ? [...cloudFailoverState.adminAccounts] : [];
    let idx = list.findIndex((a) => String(a?.login || '').trim().toLowerCase() === adminLogin.toLowerCase());
    if (idx < 0) {
      idx = list.findIndex((a) => a && a.role === 'master');
    }

    const baseRecord = idx >= 0 ? list[idx] : {};
    const targetId = String(baseRecord.id || `admin-master-${Date.now()}`);
    globalDeletedTombstones.admins.delete(targetId);

    const updatedMaster = {
      ...baseRecord,
      id: targetId,
      login: adminLogin,
      nickname: adminNickname || baseRecord.nickname || adminLogin,
      passwordHash: hashPasswordScrypt(newPassword),
      role: 'master',
      isActive: true,
      mustChangeCredentials: false,
      canManageServers: true,
      canKickPlayers: true,
      canBanPlayers: true,
      canUnbanPlayers: true,
      canResetBanCounter: true,
      canChangeMission: true,
      canManageTasks: true,
      canSendRconCommands: true,
      canSendDirectMessages: true,
      canManageNotes: true,
      canViewChat: true,
      canSendChatMessages: true,
      canExportChatHistory: true,
      canViewStats: true,
      canManageBackups: true,
      createdAt: baseRecord.createdAt || nowIso,
      lastLogin: nowIso,
      lastActiveAt: nowIso,
    };

    if (idx >= 0) {
      list[idx] = updatedMaster;
    } else {
      list.unshift(updatedMaster);
    }
    cloudFailoverState.adminAccounts = list;
    saveServerAdminsFile();

    await mutateMariaDB({
      config: activeMariaConfig,
      action: 'saveAdmin',
      payload: updatedMaster,
    }).catch(() => {});

    return {
      success: true,
      account: sanitizeAdminForClient(updatedMaster),
      message: `Учётная запись Старшего Администратора «${adminLogin}» успешно обновлена! Теперь вы можете войти с новым паролем.`,
    };
  }

  if (action === 'factory_reset_settings') {
    const adminLogin = String(body?.adminLogin || 'admin').trim() || 'admin';
    const newPassword = String(body?.newPassword || '').trim();

    for (const pool of mariaPoolsByKey.values()) {
      try {
        await pool.end();
      } catch {}
    }
    mariaPoolsByKey.clear();
    mariaPoolInitPromisesByKey.clear();
    mariaSchemaInitByKey.clear();

    const filesToRemove = [
      CONFIG_FILE_PATH,
      SERVER_SETTINGS_FILE_PATH,
      SERVER_ADMINS_FILE_PATH,
      LOCAL_CLOUD_BACKUP_PATH,
      path.join(SERVER_DATA_DIR, 'db-config.vault'),
      path.join(SERVER_DATA_DIR, 'server-cluster.json'),
      path.join(SERVER_DATA_DIR, '.server-cluster-peers.json'),
    ];
    for (const fPath of filesToRemove) {
      try {
        if (fs.existsSync(fPath)) fs.unlinkSync(fPath);
      } catch {}
    }

    activeMariaConfig = {
      host: '127.0.0.1',
      port: 3306,
      user: 'root',
      password: '',
      database: 'arma_commander',
      yandexDiskUrl: YANDEX_DISK_PUBLIC_URL,
      yandexOAuthToken: '',
      backupDatabases: [],
      allowLocalOfflineMode: true,
      forceLocalOfflineMode: false,
    };

    const nowIso = new Date().toISOString();
    const effectivePass = newPassword.length >= 4 ? newPassword : crypto.randomBytes(6).toString('hex');
    const freshMaster = {
      id: 'admin-master-1',
      login: adminLogin,
      passwordHash: hashPasswordScrypt(effectivePass),
      nickname: adminLogin,
      role: 'master',
      isActive: true,
      mustChangeCredentials: false,
      canManageServers: true,
      canKickPlayers: true,
      canBanPlayers: true,
      canUnbanPlayers: true,
      canResetBanCounter: true,
      canChangeMission: true,
      canManageTasks: true,
      canSendRconCommands: true,
      canSendDirectMessages: true,
      canManageNotes: true,
      canViewChat: true,
      canSendChatMessages: true,
      canExportChatHistory: true,
      canViewStats: true,
      canManageBackups: true,
      createdAt: nowIso,
    };

    cloudFailoverState.adminAccounts = [freshMaster];
    saveServerAdminsFile();

    return {
      success: true,
      account: sanitizeAdminForClient(freshMaster),
      message: `Все настройки сброшены к исходному состоянию. Создан Старший Администратор: логин «${adminLogin}», пароль «${effectivePass}».`,
    };
  }

  return {
    success: false,
    statusCode: 400,
    error: 'Неизвестное действие восстановления.',
  };
}

async function verifyAdminSessionOnServer(body = {}, req = null) {
  const adminId = String(body?.adminId || '').trim();
  const login = String(body?.login || '').trim();
  const rememberToken = String(body?.rememberToken || '').trim();
  const clientIdentity = body?.clientIdentity || {};

  if (!adminId && !login) {
    return { success: false, statusCode: 401, challengeRequired: true, reason: 'Отсутствуют данные сохранённой сессии.' };
  }

  const admins = await ensureServerAdminsFreshFromSql(2500);
  const found = admins.find(
    (a) =>
      (adminId && String(a.id) === adminId) ||
      (login && String(a.login || '').trim().toLowerCase() === login.toLowerCase())
  );

  if (!found) {
    return {
      success: false,
      statusCode: 401,
      challengeRequired: true,
      reason: 'Учётная запись не найдена на сервере. Введите логин и пароль.',
    };
  }

  if (found.isActive === false) {
    return {
      success: false,
      statusCode: 403,
      challengeRequired: true,
      reason: 'Учётная запись деактивирована Мастер-Администратором.',
    };
  }

  if (found.mustChangeCredentials) {
    return {
      success: false,
      statusCode: 401,
      challengeRequired: true,
      reason: 'Требуется вход с подтверждением смены временных учётных данных.',
    };
  }

  const clientIp = resolveRequestClientIp(req, clientIdentity);
  const storedIp = cleanAuthIpAddress(found.trustedIp || '');
  const storedToken = String(found.rememberToken || '').trim();

  if (!rememberToken || !storedToken || storedToken !== rememberToken) {
    return {
      success: false,
      statusCode: 401,
      challengeRequired: true,
      reason: 'Сессия устарела или выполнен выход на другом устройстве. Введите логин и пароль.',
    };
  }

  if (found.trustedDeviceId && clientIdentity?.deviceId && found.trustedDeviceId !== clientIdentity.deviceId) {
    return {
      success: false,
      statusCode: 401,
      challengeRequired: true,
      reason: `Обнаружена смена устройства (привязано: ${found.trustedDeviceLabel || 'другой ПК'}). Введите логин и пароль.`,
    };
  }

  if (storedIp && clientIp && storedIp !== '127.0.0.1' && clientIp !== '127.0.0.1' && storedIp !== clientIp) {
    return {
      success: false,
      statusCode: 401,
      challengeRequired: true,
      reason: `Изменился IP-адрес клиента (привязан: ${storedIp}, текущий: ${clientIp}). Подтвердите пароль.`,
    };
  }

  const nowIso = new Date().toISOString();
  const deviceLabel = String(clientIdentity?.deviceLabel || found.trustedDeviceLabel || 'Клиент Arma Commander').trim();
  const updatedAdmin = {
    ...found,
    passwordHash: found.passwordHash || '',
    lastLogin: nowIso,
    lastActiveAt: nowIso,
    lastLoginIp: clientIp,
    lastLoginDevice: deviceLabel,
  };

  await mutateMariaDB({
    config: activeMariaConfig,
    action: 'saveAdmin',
    payload: updatedAdmin,
  }).catch(() => {});

  const sessionToken = issueAdminSessionToken(updatedAdmin);
  return {
    success: true,
    account: sanitizeAdminForClient(updatedAdmin),
    sessionToken,
    serverTime: nowIso,
  };
}

async function completeFirstLoginOnServer(body = {}, req = null) {
  const adminId = String(body?.adminId || '').trim();
  const newLogin = String(body?.newLogin || '').trim();
  const newNickname = String(body?.newNickname || '').trim();
  const newPassword = String(body?.newPassword || '').trim();
  const rememberMe = body?.rememberMe !== false;
  const clientIdentity = body?.clientIdentity || {};

  if (!adminId) return { success: false, statusCode: 400, error: 'Не указан ID администратора' };
  if (newLogin.length < 3) return { success: false, statusCode: 400, error: 'Логин должен содержать минимум 3 символа' };
  if (newNickname.length < 2) return { success: false, statusCode: 400, error: 'Никнейм должен содержать минимум 2 символа' };
  if (newPassword.length < 4) return { success: false, statusCode: 400, error: 'Пароль должен содержать минимум 4 символа' };

  const admins = await ensureServerAdminsFreshFromSql(2500);
  const existing = admins.find((a) => String(a.id) === adminId);
  if (!existing) {
    return { success: false, statusCode: 404, error: 'Учётная запись не найдена на сервере' };
  }
  if (!existing.mustChangeCredentials) {
    const perm = await verifyAdminPermission(req, body || {}, null);
    if (!perm.authorized || String(perm.admin?.id) !== adminId) {
      return { success: false, statusCode: 403, error: 'Повторная смена учётных данных требует действующей сессии владельца аккаунта' };
    }
  }

  const duplicate = admins.find(
    (a) => String(a.id) !== adminId && String(a.login || '').trim().toLowerCase() === newLogin.toLowerCase()
  );
  if (duplicate) {
    return { success: false, statusCode: 409, error: 'Этот логин уже занят другим администратором на сервере' };
  }

  const nowIso = new Date().toISOString();
  const clientIp = resolveRequestClientIp(req, clientIdentity);
  const deviceLabel = String(clientIdentity?.deviceLabel || 'Клиент Arma Commander').trim();
  const newRememberToken = rememberMe
    ? `rt_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`
    : undefined;

  const updatedAdmin = {
    ...existing,
    previousNickname: existing.nickname,
    login: newLogin,
    nickname: newNickname,
    passwordHash: hashPasswordScrypt(newPassword),
    mustChangeCredentials: false,
    lastLogin: nowIso,
    lastActiveAt: nowIso,
    lastLoginIp: clientIp,
    lastLoginDevice: deviceLabel,
    trustedDeviceId: rememberMe ? clientIdentity?.deviceId : undefined,
    trustedHardwareSig: rememberMe ? clientIdentity?.hardwareSig : undefined,
    trustedDeviceLabel: rememberMe ? deviceLabel : undefined,
    trustedIp: rememberMe ? clientIp : undefined,
    rememberToken: rememberMe ? newRememberToken : undefined,
  };

  await mutateMariaDB({
    config: activeMariaConfig,
    action: 'saveAdmin',
    payload: updatedAdmin,
  });

  const sessionToken = issueAdminSessionToken(updatedAdmin);
  return {
    success: true,
    account: sanitizeAdminForClient(updatedAdmin),
    rememberToken: newRememberToken || null,
    sessionToken,
  };
}

async function logoutAdminOnServer(body = {}, req = null) {
  const rawToken = extractSessionTokenFromRequest(req, body);
  const tokenCheck = rawToken ? verifyAdminSessionToken(rawToken) : { valid: false };
  const adminId = String(body?.adminId || tokenCheck.aid || '').trim();
  revokeAdminSessions(adminId, rawToken);
  if (!adminId) return { success: true };
  const found = (cloudFailoverState.adminAccounts || []).find((a) => String(a.id) === adminId);
  if (found) {
    const updated = { ...found, rememberToken: undefined };
    await mutateMariaDB({
      config: activeMariaConfig,
      action: 'saveAdmin',
      payload: updated,
    }).catch(() => {});
  }
  return { success: true };
}

async function listServerAdmins() {
  const admins = await ensureServerAdminsFreshFromSql(2000);
  return admins.map(sanitizeAdminForClient);
}

async function saveServerAdminRecord(payload = {}, actorAdmin = null) {
  const login = String(payload?.login || '').trim();
  if (!login) return { success: false, statusCode: 400, error: 'Не указан логин администратора' };
  const id = String(payload?.id || `admin-${Date.now()}`).trim();
  const existing = (cloudFailoverState.adminAccounts || []).find((a) => String(a.id) === id);
  const incomingPass = String(payload?.password || payload?.passwordHash || '').trim();
  if (!existing && !incomingPass) {
    return { success: false, statusCode: 400, error: 'Для нового администратора необходимо задать пароль на сервере' };
  }
  const requestedRole = String(payload?.role || existing?.role || 'admin').trim();
  if (actorAdmin && actorAdmin.role !== 'master') {
    if (requestedRole === 'master' || existing?.role === 'master') {
      return {
        success: false,
        statusCode: 403,
        error: 'Только Мастер-Администратор может создавать или изменять учётные записи уровня Master',
      };
    }
  }
  const nextAdmin = {
    ...(existing || {}),
    ...payload,
    id,
    login,
    passwordHash: incomingPass ? ensurePasswordHashedScrypt(decryptServerSecret(incomingPass)) : (existing?.passwordHash || ''),
    nickname: String(payload?.nickname || existing?.nickname || login).trim(),
    role: requestedRole,
    isActive: payload?.isActive !== undefined ? Boolean(payload.isActive) : (existing ? existing.isActive !== false : true),
    createdAt: payload?.createdAt || existing?.createdAt || new Date().toISOString(),
  };
  delete nextAdmin.password;

  if (nextAdmin.isActive === false || incomingPass) {
    revokeAdminSessions(id);
  }

  const mutRes = await mutateMariaDB({
    config: activeMariaConfig,
    action: 'saveAdmin',
    payload: nextAdmin,
  });
  return {
    success: mutRes?.success !== false,
    admin: sanitizeAdminForClient(nextAdmin),
  };
}

async function deleteServerAdminRecord(adminId, actorAdmin = null) {
  const id = String(adminId || '').trim();
  if (!id) return { success: false, statusCode: 400, error: 'Не указан ID администратора' };
  const existing = (cloudFailoverState.adminAccounts || []).find((a) => String(a.id) === id);
  if (existing && existing.role === 'master') {
    if (actorAdmin && actorAdmin.role !== 'master') {
      return { success: false, statusCode: 403, error: 'Недостаточно прав для удаления Мастер-Администратора' };
    }
    const activeMasters = (cloudFailoverState.adminAccounts || []).filter(
      (a) => a && a.role === 'master' && a.isActive !== false && String(a.id) !== id
    );
    if (activeMasters.length === 0) {
      return { success: false, statusCode: 400, error: 'Нельзя удалить единственного Мастер-Администратора' };
    }
  }
  revokeAdminSessions(id);
  const mutRes = await mutateMariaDB({
    config: activeMariaConfig,
    action: 'deleteAdmin',
    payload: { id },
  });
  return { success: mutRes?.success !== false, id };
}

let autoPersistentRconMaintainerTimer = null;
let serverSqlRefreshTimer = null;
let serverEngineStarted = false;

function ensureAllConfiguredServersRconConnected() {
  if (!serverEngineStarted) return;
  try {
    const servers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
    const seenKeys = new Set();
    const disabledServerIds = new Set();
    for (const srv of servers) {
      if (srv && srv.id && srv.enabled === false) {
        disabledServerIds.add(String(srv.id).trim());
      }
    }

    // Tear down any active RCON sessions belonging to disabled servers
    for (const [sessKey, sessObj] of persistentRconSessions.entries()) {
      const sid = String(sessObj?.serverId || '').trim();
      if (sid && disabledServerIds.has(sid)) {
        destroyPersistentRconSession(sessKey);
      }
    }

    const candidates = [...servers];
    for (const [, vRec] of serverCredentialsVaultById.entries()) {
      if (vRec && vRec.ip) candidates.push(vRec);
    }

    for (const srv of candidates) {
      if (!srv) continue;
      if (srv.enabled === false) continue;
      if (srv.id && (globalDeletedTombstones.servers.has(String(srv.id).trim()) || disabledServerIds.has(String(srv.id).trim()))) continue;
      const conn = resolveProtectedServerConnection({
        serverId: srv.id,
        ip: srv.ip,
        port: srv.port,
        rconPort: srv.rconPort,
        rconPassword: srv.rconPassword,
        encryptedIp: srv.encryptedIp,
        encryptedPort: srv.encryptedPort,
        encryptedRconPort: srv.encryptedRconPort,
        encryptedRconPassword: srv.encryptedRconPassword,
      });
      if (!conn.cleanIp || !conn.cleanRconPort || !conn.cleanPass) continue;
      const key = `${conn.cleanIp}:${conn.cleanRconPort}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const existing = persistentRconSessions.get(key);
      if (existing && (existing.authenticated || existing.isConnecting)) {
        continue;
      }
      getOrCreatePersistentRconSession({
        ip: conn.cleanIp,
        rconPort: conn.cleanRconPort,
        rconPassword: conn.cleanPass,
        serverId: conn.resolvedServerId || srv.id,
        serverName: conn.resolvedServerName || srv.name,
        timeoutMs: 4500,
      })
        .then((res) => {
          if (res && res.authenticated && res.session) {
            scheduleAutoPlayersRefresh(res.session, 150);
          }
        })
        .catch(() => {});
    }
  } catch {}
}

let serverScheduledTasksTimer = null;
const serverTaskIntervalBaselineMap = new Map();
const serverTaskLastExactMinuteMap = new Map();
const serverTaskInFlightSet = new Set();

const inMemoryAdminAuditLogRing = [];
let lastTelemetryAndAuditPruneAtMs = 0;

function recordAdminAuditLog(entry = {}, req = null) {
  try {
    const nowMs = Date.now();
    const admin = entry.admin || {};
    const ipAddr =
      String(entry.ipAddress || (req ? resolveRequestClientIp(req, {}) : '') || '')
        .trim()
        .slice(0, 64);
    const record = {
      id: `audit-${nowMs.toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      timestampMs: nowMs,
      adminId: String(entry.adminId || admin.id || '').slice(0, 64),
      adminLogin: String(entry.adminLogin || admin.login || '').slice(0, 64),
      adminNickname: String(entry.adminNickname || admin.nickname || admin.login || 'System').slice(0, 128),
      adminRole: String(entry.adminRole || admin.role || '').slice(0, 32),
      action: String(entry.action || 'unknown').slice(0, 64),
      targetType: String(entry.targetType || '').slice(0, 64),
      targetId: String(entry.targetId || '').slice(0, 128),
      targetLabel: String(entry.targetLabel || '').slice(0, 255),
      details: String(entry.details || '').slice(0, 1000),
      ipAddress: ipAddr,
      createdAt: new Date(nowMs).toISOString(),
    };
    inMemoryAdminAuditLogRing.unshift(record);
    if (inMemoryAdminAuditLogRing.length > 500) {
      inMemoryAdminAuditLogRing.length = 500;
    }

    setImmediate(async () => {
      try {
        const pool = await getMariaConnection(activeMariaConfig);
        await pool.execute(
          `INSERT INTO \`admin_audit_log\` (
            \`id\`, \`timestamp_ms\`, \`admin_id\`, \`admin_login\`, \`admin_nickname\`, \`admin_role\`,
            \`action\`, \`target_type\`, \`target_id\`, \`target_label\`, \`details\`, \`ip_address\`, \`created_at\`
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            record.id,
            record.timestampMs,
            record.adminId,
            record.adminLogin,
            record.adminNickname,
            record.adminRole,
            record.action,
            record.targetType,
            record.targetId,
            record.targetLabel,
            record.details,
            record.ipAddress,
            toMariaDateTime(record.createdAt),
          ]
        );
      } catch {
        // Offline / fallback already captured in inMemoryAdminAuditLogRing
      }
    });
  } catch {}
}

async function queryAdminAuditLogs(options = {}) {
  const limit = Math.min(500, Math.max(10, Number(options.limit) || 100));
  const offset = Math.max(0, Number(options.offset) || 0);
  const cursorTs = Number(options.cursorTs) || 0;
  const cursorId = String(options.cursorId || '').trim();
  const search = String(options.search || '').trim();
  const action = String(options.action || '').trim();
  const adminId = String(options.adminId || '').trim();

  try {
    const pool = await getMariaConnection(activeMariaConfig);
    const baseWhereClauses = [];
    const baseParams = [];
    if (action) {
      baseWhereClauses.push(`\`action\` = ?`);
      baseParams.push(action);
    }
    if (adminId) {
      baseWhereClauses.push(`\`admin_id\` = ?`);
      baseParams.push(adminId);
    }
    if (search) {
      const like = `%${search}%`;
      baseWhereClauses.push(
        `(\`admin_nickname\` LIKE ? OR \`admin_login\` LIKE ? OR \`action\` LIKE ? OR \`target_label\` LIKE ? OR \`details\` LIKE ? OR \`ip_address\` LIKE ?)`
      );
      baseParams.push(like, like, like, like, like, like);
    }
    const countWhereSql = baseWhereClauses.length > 0 ? `WHERE ${baseWhereClauses.join(' AND ')}` : '';
    const pageWhereClauses = [...baseWhereClauses];
    const pageParams = [...baseParams];
    const useKeyset = cursorTs > 0;
    if (useKeyset) {
      if (cursorId) {
        pageWhereClauses.push(`(\`timestamp_ms\` < ? OR (\`timestamp_ms\` = ? AND \`id\` < ?))`);
        pageParams.push(cursorTs, cursorTs, cursorId);
      } else {
        pageWhereClauses.push(`\`timestamp_ms\` < ?`);
        pageParams.push(cursorTs);
      }
    }
    const pageWhereSql = pageWhereClauses.length > 0 ? `WHERE ${pageWhereClauses.join(' AND ')}` : '';
    const [rows] = useKeyset
      ? await pool.query(
          `SELECT * FROM \`admin_audit_log\` ${pageWhereSql} ORDER BY \`timestamp_ms\` DESC, \`id\` DESC LIMIT ?`,
          [...pageParams, limit + 1]
        )
      : await pool.query(
          `SELECT * FROM \`admin_audit_log\` ${pageWhereSql} ORDER BY \`timestamp_ms\` DESC, \`id\` DESC LIMIT ? OFFSET ?`,
          [...pageParams, limit + 1, offset]
        );
    const [[cntRow]] = await pool
      .query(`SELECT COUNT(*) AS cnt FROM \`admin_audit_log\` ${countWhereSql}`, baseParams)
      .catch(() => [[{ cnt: 0 }]]);
    const list = Array.isArray(rows) ? rows : [];
    const hasMore = list.length > limit;
    const pageRows = hasMore ? list.slice(0, limit) : list;
    const items = pageRows.map((r) => ({
      id: r.id,
      timestampMs: Number(r.timestamp_ms) || 0,
      adminId: r.admin_id || '',
      adminLogin: r.admin_login || '',
      adminNickname: r.admin_nickname || '',
      adminRole: r.admin_role || '',
      action: r.action || '',
      targetType: r.target_type || '',
      targetId: r.target_id || '',
      targetLabel: r.target_label || '',
      details: r.details || '',
      ipAddress: r.ip_address || '',
      createdAt: fromMariaDateTime(r.created_at),
    }));
    const lastItem = items.length > 0 ? items[items.length - 1] : null;
    return {
      success: true,
      items,
      totalCount: Math.max(items.length + offset, Number(cntRow?.cnt) || 0),
      hasMore,
      nextCursorTs: lastItem ? lastItem.timestampMs : null,
      nextCursorId: lastItem ? lastItem.id : null,
      source: 'mariadb',
    };
  } catch {
    const qLower = search.toLowerCase();
    const filtered = inMemoryAdminAuditLogRing.filter((item) => {
      if (action && item.action !== action) return false;
      if (adminId && item.adminId !== adminId) return false;
      if (qLower) {
        const hay = `${item.adminNickname} ${item.adminLogin} ${item.action} ${item.targetLabel} ${item.details} ${item.ipAddress}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });
    const items = filtered.slice(offset, offset + limit);
    const lastItem = items.length > 0 ? items[items.length - 1] : null;
    return {
      success: true,
      items,
      totalCount: filtered.length,
      hasMore: offset + items.length < filtered.length,
      nextCursorTs: lastItem ? lastItem.timestampMs : null,
      nextCursorId: lastItem ? lastItem.id : null,
      source: 'memory',
    };
  }
}

async function maybePruneExpiredTelemetryAndAuditLogs(pool) {
  const nowMs = Date.now();
  if (nowMs - lastTelemetryAndAuditPruneAtMs < 3600000) return;
  lastTelemetryAndAuditPruneAtMs = nowMs;
  pruneExpiredRevokedSessionsInMemory(nowMs);
  if (!pool) return;
  const telemetryCutoffMs = nowMs - 90 * 24 * 3600 * 1000;
  const auditCutoffMs = nowMs - 180 * 24 * 3600 * 1000;
  await pool
    .execute(`DELETE FROM \`arma_server_telemetry\` WHERE \`timestamp_ms\` < ? LIMIT 5000`, [telemetryCutoffMs])
    .catch(() => {});
  await pool
    .execute(`DELETE FROM \`admin_audit_log\` WHERE \`timestamp_ms\` < ? LIMIT 5000`, [auditCutoffMs])
    .catch(() => {});
  await pool
    .execute(`DELETE FROM \`admin_revoked_sessions\` WHERE \`expires_at_ms\` > 0 AND \`expires_at_ms\` < ? LIMIT 5000`, [nowMs])
    .catch(() => {});
}

function getMoscowPartsNode(ms) {
  const mskDate = new Date((Number(ms) || Date.now()) + 3 * 3600 * 1000);
  const year = mskDate.getUTCFullYear();
  const month = mskDate.getUTCMonth() + 1;
  const day = mskDate.getUTCDate();
  const hours = mskDate.getUTCHours();
  const minutes = mskDate.getUTCMinutes();
  const pad2 = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad2(hours)}:${pad2(minutes)}`;
  const dateKey = `${year}-${pad2(month)}-${pad2(day)}`;
  const jsDay = mskDate.getUTCDay();
  const becDay = jsDay === 0 ? 7 : jsDay; // 1=Mon .. 7=Sun
  return {
    year,
    month,
    day,
    hours,
    minutes,
    hhmm,
    dateKey,
    minuteKey: `${dateKey}_${hhmm}`,
    becDay,
  };
}

function parseTimestampMsNode(val) {
  if (!val) return 0;
  if (typeof val === 'number') return val;
  const str = String(val).trim();
  if (!str) return 0;
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}/.test(str)) {
    return new Date(str.replace(' ', 'T') + 'Z').getTime() || 0;
  }
  const t = new Date(str).getTime();
  return Number.isFinite(t) ? t : 0;
}

async function claimTaskExecutionInternal(task, slotKey, minCooldownMs, nowIso) {
  const taskId = String(task?.id || '');
  const nowMs = new Date(nowIso).getTime() || Date.now();
  if (!taskId) return { claimed: false };

  const prevSlotTs = claimedTaskExecutionSlots.get(slotKey) || 0;
  const prevTaskTs = claimedTaskExecutionSlots.get(`task:${taskId}`) || 0;
  if (
    (prevSlotTs > 0 && nowMs - prevSlotTs < Math.max(minCooldownMs, 60000)) ||
    (prevTaskTs > 0 && nowMs - prevTaskTs < minCooldownMs)
  ) {
    return { claimed: false };
  }

  try {
    const pool = await getMariaConnection(activeMariaConfig);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.execute(
        `SELECT \`last_executed\`, \`execution_count\` FROM \`scheduled_rcon_tasks\` WHERE \`id\` = ? FOR UPDATE`,
        [taskId]
      );
      const existingRow = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
      if (existingRow && existingRow.last_executed) {
        const dbLastMs = parseTimestampMsNode(existingRow.last_executed);
        if (dbLastMs > 0 && Math.abs(nowMs - dbLastMs) < minCooldownMs) {
          await conn.rollback();
          claimedTaskExecutionSlots.set(slotKey, dbLastMs);
          claimedTaskExecutionSlots.set(`task:${taskId}`, dbLastMs);
          return { claimed: false };
        }
      }
      const nextCount = (existingRow ? Number(existingRow.execution_count) || 0 : Number(task.executionCount) || 0) + 1;
      if (existingRow) {
        await conn.execute(
          `UPDATE \`scheduled_rcon_tasks\` SET \`last_executed\` = ?, \`execution_count\` = ? WHERE \`id\` = ?`,
          [nowIso, nextCount, taskId]
        );
      } else {
        await mariaUpsertTask(conn, { ...task, lastExecuted: nowIso, executionCount: nextCount });
      }
      await conn.commit();
      claimedTaskExecutionSlots.set(slotKey, nowMs);
      claimedTaskExecutionSlots.set(`task:${taskId}`, nowMs);
      return { claimed: true, lastExecuted: nowIso, executionCount: nextCount };
    } catch (txErr) {
      await conn.rollback().catch(() => {});
      throw txErr;
    } finally {
      conn.release();
    }
  } catch {
    claimedTaskExecutionSlots.set(slotKey, nowMs);
    claimedTaskExecutionSlots.set(`task:${taskId}`, nowMs);
    return {
      claimed: true,
      lastExecuted: nowIso,
      executionCount: (Number(task.executionCount) || 0) + 1,
    };
  }
}

async function processServerScheduledTasksLoop() {
  if (!serverEngineStarted) return;
  if (cloudFailoverState?.automatedTasksConfig?.enableAutomatedTasks === false) return;
  const tasks = Array.isArray(cloudFailoverState?.scheduledTasks) ? cloudFailoverState.scheduledTasks : [];
  if (tasks.length === 0) return;

  const servers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
  if (servers.length === 0) return;

  const nowMs = Date.now();
  const mskNow = getMoscowPartsNode(nowMs);
  const currentHHMM = mskNow.hhmm;
  const todayMinuteKey = mskNow.minuteKey;
  const pad2 = (n) => String(n).padStart(2, '0');

  for (const task of tasks) {
    if (!task || !task.id || !task.enabled) continue;
    if (serverTaskInFlightSet.has(task.id)) continue;
    if (Array.isArray(task.daysOfWeek) && task.daysOfWeek.length > 0 && !task.daysOfWeek.includes(mskNow.becDay)) {
      continue;
    }
    const maxLoops = Number(task.maxLoops) || 0;
    if (maxLoops > 0 && (Number(task.executionCount) || 0) >= maxLoops) {
      continue;
    }

    const intervalMinutes = Math.max(1, Math.min(1440, Number(task.intervalMinutes) || 15));
    const slotKey =
      task.mode === 'exact_time'
        ? `${task.id}_${todayMinuteKey}`
        : `${task.id}_${Math.floor(nowMs / (intervalMinutes * 60 * 1000))}`;

    let shouldExecute = false;
    if (task.mode === 'exact_time' && task.exactTime) {
      const rawParts = String(task.exactTime).trim().split(':');
      const normalizedTargetTime = `${pad2(Number(rawParts[0] || 0))}:${pad2(Number(rawParts[1] || 0))}`;
      if (normalizedTargetTime === currentHHMM) {
        let alreadyRanThisMinute = serverTaskLastExactMinuteMap.get(task.id) === todayMinuteKey;
        if (!alreadyRanThisMinute && task.lastExecuted) {
          const lastMs = parseTimestampMsNode(task.lastExecuted);
          if (lastMs > 0 && getMoscowPartsNode(lastMs).minuteKey === todayMinuteKey) {
            alreadyRanThisMinute = true;
          }
        }
        if (!alreadyRanThisMinute) {
          serverTaskLastExactMinuteMap.set(task.id, todayMinuteKey);
          shouldExecute = true;
        }
      }
    } else if (task.mode === 'interval') {
      const intervalMs = intervalMinutes * 60 * 1000;
      const lastMs = task.lastExecuted ? parseTimestampMsNode(task.lastExecuted) : 0;
      let baselineMs = serverTaskIntervalBaselineMap.get(task.id);
      if (!baselineMs) {
        baselineMs = nowMs;
        serverTaskIntervalBaselineMap.set(task.id, baselineMs);
      }
      if (lastMs > 0) {
        serverTaskIntervalBaselineMap.set(task.id, lastMs);
        if (nowMs - lastMs >= intervalMs) {
          shouldExecute = true;
        }
      } else {
        const delayMs =
          Number(task.delayFromStartMinutes) > 0
            ? Number(task.delayFromStartMinutes) * 60 * 1000
            : intervalMs;
        if (nowMs - baselineMs >= delayMs) {
          shouldExecute = true;
        }
      }
    }

    if (!shouldExecute) continue;

    serverTaskInFlightSet.add(task.id);
    serverTaskIntervalBaselineMap.set(task.id, nowMs);

    const minCooldownMs =
      task.mode === 'exact_time' ? 55000 : Math.max(45000, intervalMinutes * 60 * 1000 - 5000);
    const nowIso = new Date(nowMs).toISOString();

    (async () => {
      try {
        const claimRes = await claimTaskExecutionInternal(task, slotKey, minCooldownMs, nowIso);
        if (!claimRes.claimed) return;

        const updatedTask = {
          ...task,
          lastExecuted: claimRes.lastExecuted || nowIso,
          executionCount: claimRes.executionCount,
        };
        if (Array.isArray(cloudFailoverState?.scheduledTasks)) {
          cloudFailoverState.scheduledTasks = cloudFailoverState.scheduledTasks.map((t) =>
            t && t.id === task.id ? updatedTask : t
          );
        }
        broadcastRealtimeRconEvent('task:mutation', { action: 'save', task: updatedTask }, { taskId: task.id });

        const isCommand = task.type === 'command';
        const targetServers =
          task.serverId === 'all'
            ? servers.filter((s) => s && s.enabled !== false && (isCommand || !isReforgerServerDescriptor(s)))
            : servers.filter((s) => s && s.enabled !== false && (String(s.id) === String(task.serverId) || (task.serverName && s.name === task.serverName)));

        const rconCmd = isCommand ? String(task.content || '').trim() : `say -1 ${String(task.content || '').trim()}`;
        const senderNameTag = isCommand ? '[RCON SCHEDULER]' : '[AUTO-DISPATCH]';

        for (const srv of targetServers) {
          let rconStatusNote = '';
          try {
            const rconRes = await executeDirectRconCommand({
              serverId: srv.id,
              command: rconCmd,
              isAutomated: true,
              isScheduled: true,
            });
            if (rconRes && rconRes.authenticated) {
              rconStatusNote = rconRes.response ? ` | Ответ RCON: ${rconRes.response}` : ' | Доставлено по RCON';
            } else {
              rconStatusNote = ` | Ошибка RCON: ${(rconRes && rconRes.error) || 'нет связи'}`;
            }
          } catch (err) {
            rconStatusNote = ` | Ошибка RCON: ${(err && err.message) || 'нет связи'}`;
          }

          const logTs = Date.now();
          const chatEntry = {
            id: buildDeterministicChatId(srv.id, isCommand ? 'admin' : task.channel || 'global', senderNameTag, `${task.content}${rconStatusNote}`, logTs),
            serverId: srv.id,
            serverName: srv.name,
            channel: isCommand ? 'admin' : task.channel || 'global',
            senderName: senderNameTag,
            senderGuid: 'system-timer',
            message: `${task.content}${rconStatusNote}`,
            timestamp: logTs,
            createdAt: nowIso,
          };
          mutateMariaDB({ config: activeMariaConfig, action: 'logChat', payload: chatEntry }).catch(() => {});
        }
      } catch {}
      finally {
        serverTaskInFlightSet.delete(task.id);
      }
    })();
  }
}

let serverTelemetryCollectorTimer = null;
let serverTelemetryTickInFlight = false;

/**
 * Fetches time-bucketed downsampled telemetry for a specific server & interval (<= 240 points)
 * so thin admin clients never download raw multi-thousand-row telemetry tables.
 */
async function fetchServerTelemetryDownsampled({ serverId = '', interval = '24h', maxPoints = 240 } = {}) {
  const startTime = Date.now();
  const cleanServerId = String(serverId || '').trim();
  const durationMs = parseTelemetryIntervalMs(interval);
  const sinceMs = durationMs ? Date.now() - durationMs : 0;

  try {
    const pool = await getMariaConnection(activeMariaConfig);
    const whereClauses = [];
    const params = [];
    if (cleanServerId && cleanServerId !== 'all') {
      whereClauses.push('`server_id` = ?');
      params.push(cleanServerId);
    }
    if (sinceMs > 0) {
      whereClauses.push('`timestamp_ms` >= ?');
      params.push(sinceMs);
    }
    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT \`id\`, \`server_id\`, \`timestamp_ms\`, \`players_online\`, \`max_players\`, \`server_fps\`, \`latency_ms\`, \`is_online\`, \`current_map\`
       FROM \`arma_server_telemetry\`
       ${whereSql}
       ORDER BY \`timestamp_ms\` ASC
       LIMIT 20000`,
      params
    );
    const rawPoints = (Array.isArray(rows) ? rows : []).map((r) => ({
      id: r.id,
      serverId: r.server_id,
      timestamp: Number(r.timestamp_ms) || 0,
      playersOnline: Number(r.players_online) || 0,
      maxPlayers: Number(r.max_players) || 64,
      serverFps: Number(r.server_fps) || 0,
      latencyMs: Number(r.latency_ms) || 0,
      isOnline: Boolean(r.is_online),
      currentMap: r.current_map || '',
    }));
    const downsampled = downsampleTelemetryPoints(rawPoints, maxPoints);
    return {
      success: true,
      serverId: cleanServerId || 'all',
      interval,
      rawCount: rawPoints.length,
      points: downsampled,
      source: 'mariadb',
      latencyMs: Date.now() - startTime,
    };
  } catch {
    const localList = Array.isArray(cloudFailoverState?.telemetryHistory)
      ? cloudFailoverState.telemetryHistory
      : [];
    const filtered = localList.filter((pt) => {
      if (!pt) return false;
      if (cleanServerId && cleanServerId !== 'all' && String(pt.serverId) !== cleanServerId) return false;
      if (sinceMs > 0 && Number(pt.timestamp || 0) < sinceMs) return false;
      return true;
    });
    const downsampled = downsampleTelemetryPoints(filtered, maxPoints);
    return {
      success: true,
      serverId: cleanServerId || 'all',
      interval,
      rawCount: filtered.length,
      points: downsampled,
      source: 'memory',
      latencyMs: Date.now() - startTime,
    };
  }
}

/**
 * Autonomous 24/7 Server Telemetry Collector — runs every 60s even when 0 admin clients are connected.
 * Eliminates N× duplicate telemetry writes from connected admin workstations.
 */
async function recordAutonomousServerTelemetryTick() {
  if (serverTelemetryTickInFlight) return;
  if (serverCluster && typeof serverCluster.shouldRunBackgroundPolling === 'function' && !serverCluster.shouldRunBackgroundPolling()) {
    return;
  }
  const activeServers = Array.isArray(cloudFailoverState?.servers) ? cloudFailoverState.servers : [];
  if (activeServers.length === 0) return;

  serverTelemetryTickInFlight = true;
  try {
    const now = Date.now();
    const batchPoints = [];
    for (const srv of activeServers) {
      if (!srv || !srv.id || srv.enabled === false) continue;
      batchPoints.push({
        id: `tel-${srv.id}-${now}`,
        timestamp: now,
        serverId: String(srv.id),
        playersOnline: Number(srv.playersOnline) || 0,
        maxPlayers: Number(srv.maxPlayers) || 64,
        serverFps: Number(srv.serverFps) || 0,
        latencyMs: Number(srv.queryLatencyMs) || 0,
        isOnline: Boolean(srv.isOnline),
        currentMap: String(srv.currentMap || '—'),
      });
    }
    if (batchPoints.length === 0) return;
    await mutateMariaDB({
      config: activeMariaConfig,
      action: 'recordTelemetry',
      payload: batchPoints,
    }).catch(() => {});
  } finally {
    serverTelemetryTickInFlight = false;
  }
}

function restartServerLoopsFromConfig() {
  if (autoPersistentRconMaintainerTimer) {
    clearInterval(autoPersistentRconMaintainerTimer);
    autoPersistentRconMaintainerTimer = null;
  }
  if (serverSqlRefreshTimer) {
    clearInterval(serverSqlRefreshTimer);
    serverSqlRefreshTimer = null;
  }
  if (serverScheduledTasksTimer) {
    clearInterval(serverScheduledTasksTimer);
    serverScheduledTasksTimer = null;
  }
  if (serverTelemetryCollectorTimer) {
    clearInterval(serverTelemetryCollectorTimer);
    serverTelemetryCollectorTimer = null;
  }
  const rconIntMs = Math.max(3000, Number(serverRuntimeConfig.rconMaintainerIntervalMs) || 10000);
  const sqlIntMs = Math.max(5000, Number(serverRuntimeConfig.sqlRefreshIntervalMs) || 30000);
  autoPersistentRconMaintainerTimer = setInterval(ensureAllConfiguredServersRconConnected, rconIntMs);
  serverSqlRefreshTimer = setInterval(() => {
    bootstrapServerFromSql(false).catch(() => {});
  }, sqlIntMs);
  serverScheduledTasksTimer = setInterval(() => {
    processServerScheduledTasksLoop().catch(() => {});
  }, 5000);
  serverTelemetryCollectorTimer = setInterval(() => {
    recordAutonomousServerTelemetryTick().catch(() => {});
  }, 60000);
}

function startServerEngine() {
  if (serverEngineStarted) return;
  serverEngineStarted = true;
  loadServerRuntimeConfig();
  loadServerAdminsConfigFile();
  loadBridgeModerationConfig()
    .catch(() => {})
    .finally(() => {
      ensureDefaultBridgeBecRuntime();
    });
  bootstrapServerFromSql(true).finally(() => {
    setTimeout(ensureAllConfiguredServersRconConnected, 500);
  });
  restartServerLoopsFromConfig();
  serverCluster.initServerCluster({
    getMariaConnection,
    getHealthStatus: getServerHealthStatus,
    onPrimaryLost: () => {
      console.warn('[ServerCluster] Primary server unreachable — activating Hot-Standby mode (SQL + RCON)');
      bootstrapServerFromSql(true)
        .catch(() => {})
        .finally(() => {
          ensureAllConfiguredServersRconConnected();
        });
    },
    onPrimaryRestored: () => {
      console.log('[ServerCluster] Primary server reachable again — standby synchronized');
    },
    onClusterChanged: (summary) => {
      broadcastRealtimeRconEvent('server:cluster_updated', { cluster: summary }, { source: 'cluster' });
    },
  });
}

function attachServerAdminConsoleCommands() {
  try {
    if (!process.stdin || !process.stdin.isTTY) return;
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'arma-server> ' });
    console.log('[Server Console] Команды управления администраторами: admins | add-admin <login> <password> [role] [nickname] | passwd <login> <newPassword> | del-admin <login>');
    rl.prompt();
    rl.on('line', async (line) => {
      const parts = String(line || '').trim().match(/(?:[^\s"]+|"[^"]*")+/g) || [];
      const cleanParts = parts.map((p) => p.replace(/^"|"$/g, ''));
      const cmd = (cleanParts[0] || '').toLowerCase();
      try {
        if (cmd === 'admins') {
          const admins = await listServerAdmins();
          console.table(admins.map((a) => ({ id: a.id, login: a.login, nickname: a.nickname, role: a.role, active: a.isActive })));
        } else if (cmd === 'add-admin' && cleanParts[1] && cleanParts[2]) {
          const [, login, password, role = 'admin', ...nickParts] = cleanParts;
          const nickname = nickParts.join(' ') || login;
          const res = await saveServerAdminRecord({ login, password, role, nickname, isActive: true, mustChangeCredentials: false });
          console.log(res.success ? `[OK] Администратор ${login} (${role}) сохранён на сервере.` : `[ERR] ${res.error}`);
        } else if (cmd === 'passwd' && cleanParts[1] && cleanParts[2]) {
          const [, login, newPass] = cleanParts;
          const target = (cloudFailoverState.adminAccounts || []).find((a) => String(a.login || '').toLowerCase() === login.toLowerCase());
          if (!target) {
            console.log(`[ERR] Администратор ${login} не найден`);
          } else {
            await saveServerAdminRecord({ ...target, password: newPass, mustChangeCredentials: false });
            console.log(`[OK] Пароль для ${login} обновлён на сервере.`);
          }
        } else if (cmd === 'del-admin' && cleanParts[1]) {
          const login = cleanParts[1];
          const target = (cloudFailoverState.adminAccounts || []).find((a) => String(a.login || '').toLowerCase() === login.toLowerCase());
          if (!target) console.log(`[ERR] Администратор ${login} не найден`);
          else if (target.role === 'master') console.log('[ERR] Нельзя удалить master-аккаунт через консоль');
          else {
            await deleteServerAdminRecord(target.id);
            console.log(`[OK] Администратор ${login} удалён.`);
          }
        } else if (cmd === 'help' || cmd === '?') {
          console.log('admins | add-admin <login> <password> [master|admin|moderator] [nickname] | passwd <login> <newPassword> | del-admin <login>');
        }
      } catch (e) {
        console.error('[Server Console Error]', e?.message || e);
      }
      rl.prompt();
    });
  } catch {
    // ignore non-interactive console
  }
}

let lastServerBindError = '';

function getLastServerBindError() {
  return lastServerBindError;
}

function startLocalBridgeServer(port) {
  startServerEngine();
  const effectivePort = Number(port) || getConfiguredServerPort() || 3000;
  const bindHost = serverRuntimeConfig.bindHost || '0.0.0.0';
  lastServerBindError = '';
  setServerListeningPort(effectivePort);

  const server = http.createServer(async (req, res) => {
    try {
      const handled = await handleApiRequest(req, res);
      if (!handled && !res.headersSent && !res.writableEnded) {
        sendJson(res, 404, { error: 'Endpoint not found' });
      }
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        sendJson(res, 500, { success: false, error: err?.message || 'Internal Server Error' });
      }
    }
  });

  server.on('error', (err) => {
    lastServerBindError = err && err.code === 'EADDRINUSE'
      ? `Порт ${effectivePort} уже занят другим приложением (EADDRINUSE)`
      : (err && err.message) || 'Ошибка запуска HTTP-сервера';
    console.error('Server HTTP bridge error:', lastServerBindError);
  });

  // Attach direct Client <-> Server WebSocket event stream (/ws/events, /ws/rcon, /ws/live)
  attachServerWebSocket(server);

  const onListening = () => {
    lastServerBindError = '';
    console.log(`[Arma Commander Server] Listening on ${bindHost}:${effectivePort}`);
    // Automatically run UPnP/NAT-PMP port forwarding on the Server listening port
    performServerUpnpMapping({ port: effectivePort, silent: true }).catch(() => {});
  };

  try {
    server.listen(effectivePort, bindHost, onListening);
  } catch {
    server.listen(effectivePort, '127.0.0.1', onListening);
  }

  return server;
}

if (typeof require !== 'undefined' && require.main === module) {
  const portArg = process.argv.find((a) => a.startsWith('--port='));
  const port = Number(portArg ? portArg.split('=')[1] : process.env.PORT || getConfiguredServerPort() || 3000) || 3000;
  startLocalBridgeServer(port);
  attachServerAdminConsoleCommands();
}

module.exports = {
  executeBattlEyeSession,
  executeDirectRconCommand,
  connectAndInspectArmaServer,
  peekRconLiveEvents,
  buildDeterministicChatId,
  parseBattlEyePlayers,
  parseBattlEyeMissions,
  querySteamA2SInfo,
  testAndInitMySQL,
  syncMariaDB,
  mutateMariaDB,
  resolveSteamProfile,
  openExternalUrlOnHost,
  getClientConnectionInfo,
  authenticateAdminOnServer,
  verifyAdminSessionOnServer,
  completeFirstLoginOnServer,
  logoutAdminOnServer,
  listServerAdmins,
  saveServerAdminRecord,
  deleteServerAdminRecord,
  steamId64ToBattlEyeGuid,
  handleApiRequest,
  startLocalBridgeServer,
  getLastServerBindError,
  startServerEngine,
  bootstrapServerFromSql,
  getServerHealthStatus,
  getAuthoritativeServersList,
  manageServerOnServer,
  executeServerTransaction,
  serverTransactionQueue,
  compactLocalDiskStorage,
  setServerListeningPort,
  getConfiguredServerPort,
  getServerUpnpStatus,
  performServerUpnpMapping,
  performServerUpnpUnmap,
  verifyMasterAdminRequest,
  evaluateAdminPermission,
  verifyAdminPermission,
  getFullServerConfigForMaster,
  updateFullServerConfigByMaster,
  restartServerSubsystems,
  attachServerWebSocket,
  setRealtimeEventSink,
  broadcastRealtimeRconEvent,
  handleRconEventStreamSse,
  connectedLiveEventWsClients,
  connectedLiveEventSseClients,
  getMariaConnection,
  setBecRuntimeHooks,
  getCloudFailoverStateSnapshot,
  serverCluster,
  fetchServerTelemetryDownsampled,
  resolveRequestPublicBaseUrl,
};

