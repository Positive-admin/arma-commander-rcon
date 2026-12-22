'use strict';

/**
 * CHUNKED DATABASE MAINTENANCE MODULE
 * Scans and cleans duplicate records & corrupted IPs in bounded batches (LIMIT 1000)
 * using explicit column lists to prevent RAM spikes on 24/7 servers.
 */

const DEFAULT_CHUNK_SIZE = 1000;

async function fetchTableInChunks(pool, { columnsSql, table, orderBySql = '', chunkSize = DEFAULT_CHUNK_SIZE }, onChunk) {
  let offset = 0;
  let totalScanned = 0;
  const orderClause = orderBySql ? `ORDER BY ${orderBySql}` : '';

  while (true) {
    let rows = [];
    try {
      const [result] = await pool.query(
        `SELECT ${columnsSql} FROM \`${table}\` ${orderClause} LIMIT ? OFFSET ?`,
        [chunkSize, offset]
      );
      rows = Array.isArray(result) ? result : [];
    } catch {
      if (orderClause) {
        const [fallback] = await pool
          .query(`SELECT ${columnsSql} FROM \`${table}\` LIMIT ? OFFSET ?`, [chunkSize, offset])
          .catch(() => [[]]);
        rows = Array.isArray(fallback) ? fallback : [];
      } else {
        rows = [];
      }
    }

    if (rows.length === 0) break;
    totalScanned += rows.length;
    await onChunk(rows);
    if (rows.length < chunkSize) break;
    offset += rows.length;
  }

  return totalScanned;
}

async function scanAndCleanDuplicatesChunked(pool, options = {}) {
  const {
    shouldClean = false,
    action = shouldClean ? 'cleanDatabaseDuplicatesAndInvalidIps' : 'scanDatabaseDuplicatesAndInvalidIps',
    startTime = Date.now(),
    chunkSize = DEFAULT_CHUNK_SIZE,
    fromMariaDateTime,
    decryptServerSecret,
    sanitizeDossierIpsNode,
    isValidPlayerIpv4Node,
    detectCountryHeuristicNode,
    unwrapAndCleanIpv4Node,
    invalidateMariaDossiersDeltaCache,
  } = options;

  const corruptedIpDossiers = [];
  const duplicateDossierGroups = [];
  const dossiersByLowerGuid = new Map();
  const realDossiersByNick = new Map();
  const realDossiersBySteam = new Map();
  const pseudoDossiersList = [];

  const isCleanPlainIpv4 = (s) =>
    Boolean(s && !s.startsWith('ENC') && !s.includes(':') && isValidPlayerIpv4Node(s));

  // 1. Chunked scan of arma_player_dossiers (explicit columns only — no SELECT *)
  const totalDossiersScanned = await fetchTableInChunks(
    pool,
    {
      table: 'arma_player_dossiers',
      columnsSql:
        '`player_guid`, `current_nickname`, `steam_id`, `last_ip`, `country`, `all_ips_json`, `last_seen`, `total_play_minutes`, `total_sessions`',
      orderBySql: '`last_seen` DESC, `player_guid` ASC',
      chunkSize,
    },
    (rows) => {
      for (const r of rows) {
        const guid = String(r.player_guid || '').trim();
        if (!guid) continue;
        const lowerGuid = guid.toLowerCase();
        const lastSeenIso = fromMariaDateTime(r.last_seen);

        let rawJsonArr = [];
        try {
          if (typeof r.all_ips_json === 'string' && r.all_ips_json.trim()) {
            rawJsonArr = JSON.parse(r.all_ips_json);
            if (!Array.isArray(rawJsonArr)) rawJsonArr = [];
          } else if (Array.isArray(r.all_ips_json)) {
            rawJsonArr = r.all_ips_json;
          }
        } catch {
          rawJsonArr = [];
        }
        const rawLastIp = String(r.last_ip || '').trim();

        const sanitized = sanitizeDossierIpsNode(
          rawJsonArr,
          rawLastIp,
          lastSeenIso,
          decryptServerSecret(r.country || '') || 'RU'
        );

        const rawIpStrings = rawJsonArr.map((item) =>
          typeof item === 'string' ? item.trim() : String((item && item.ip) || '').trim()
        );
        const invalidIpList = rawIpStrings.filter((ip) => !isCleanPlainIpv4(ip));
        if (rawLastIp && rawLastIp !== '0.0.0.0' && !isCleanPlainIpv4(rawLastIp)) {
          if (!invalidIpList.includes(rawLastIp)) invalidIpList.push(rawLastIp);
        }
        if (rawLastIp === '0.0.0.0' && sanitized.lastIp !== '0.0.0.0') {
          invalidIpList.push('0.0.0.0');
        }
        const validRawIpList = rawIpStrings.filter((ip) => isCleanPlainIpv4(ip));
        const hasDuplicateIpsInJson = new Set(validRawIpList).size < validRawIpList.length;

        if (invalidIpList.length > 0 || hasDuplicateIpsInJson) {
          corruptedIpDossiers.push({
            playerGuid: guid,
            nickname: decryptServerSecret(r.current_nickname || '') || 'Unknown',
            invalidIps: invalidIpList,
            hasDuplicateIpsInJson,
            rawLastIp: rawLastIp || '0.0.0.0',
            cleanLastIp: sanitized.lastIp,
            cleanAllIps: sanitized.allIps,
          });
        }

        // Compact projection to minimize server RAM footprint
        const compactRow = {
          player_guid: guid,
          current_nickname: r.current_nickname || '',
          steam_id: r.steam_id || '',
          last_seen: r.last_seen,
          total_play_minutes: Number(r.total_play_minutes) || 0,
          total_sessions: Number(r.total_sessions) || 1,
        };

        if (!dossiersByLowerGuid.has(lowerGuid)) {
          dossiersByLowerGuid.set(lowerGuid, []);
        }
        dossiersByLowerGuid.get(lowerGuid).push(compactRow);

        const isPseudo =
          lowerGuid.startsWith('a2s-') ||
          lowerGuid.startsWith('reforger-') ||
          lowerGuid.startsWith('pending');

        if (isPseudo) {
          if (lowerGuid.startsWith('a2s-') || lowerGuid.startsWith('reforger-')) {
            pseudoDossiersList.push(compactRow);
          }
        } else if (/^[a-f0-9]{16,64}$/i.test(guid)) {
          const nickLower = String(r.current_nickname || '').trim().toLowerCase();
          if (nickLower && nickLower !== 'unknown' && !realDossiersByNick.has(nickLower)) {
            realDossiersByNick.set(nickLower, compactRow);
          }
          const steamTrim = String(r.steam_id || '').trim();
          if (steamTrim && steamTrim.length >= 15 && !realDossiersBySteam.has(steamTrim)) {
            realDossiersBySteam.set(steamTrim, compactRow);
          }
        }
      }
    }
  );

  // 2. Detect case-insensitive GUID duplicates & pseudo-GUID duplicates
  const duplicateGuidsToDelete = new Set();
  const mergedDossiersToSave = [];

  for (const [, group] of dossiersByLowerGuid.entries()) {
    if (group.length > 1) {
      group.sort((a, b) => {
        const aLower = String(a.player_guid || '').toLowerCase();
        const bLower = String(b.player_guid || '').toLowerCase();
        const aPseudo = aLower.startsWith('a2s-') || aLower.startsWith('reforger-') || aLower.startsWith('pending');
        const bPseudo = bLower.startsWith('a2s-') || bLower.startsWith('reforger-') || bLower.startsWith('pending');
        if (aPseudo !== bPseudo) return aPseudo ? 1 : -1;
        const aSteam = String(a.steam_id || '').trim().length >= 15;
        const bSteam = String(b.steam_id || '').trim().length >= 15;
        if (aSteam !== bSteam) return bSteam ? 1 : -1;
        const minsDiff = (Number(b.total_play_minutes) || 0) - (Number(a.total_play_minutes) || 0);
        if (minsDiff !== 0) return minsDiff;
        const bTime = new Date(b.last_seen || 0).getTime() || 0;
        const aTime = new Date(a.last_seen || 0).getTime() || 0;
        return bTime - aTime;
      });

      const primary = group[0];
      const duplicates = group.slice(1);
      duplicateDossierGroups.push({
        reason: 'Дубликат GUID (разный регистр или повторные записи)',
        primaryGuid: primary.player_guid,
        primaryNickname: primary.current_nickname,
        duplicateGuids: duplicates.map((d) => d.player_guid),
      });
      for (const dup of duplicates) {
        duplicateGuidsToDelete.add(dup.player_guid);
        mergedDossiersToSave.push({ primary, duplicate: dup });
      }
    }
  }

  for (const r of pseudoDossiersList) {
    const guid = r.player_guid;
    if (!guid || duplicateGuidsToDelete.has(guid)) continue;
    const nickLower = String(r.current_nickname || '').trim().toLowerCase();
    const steamTrim = String(r.steam_id || '').trim();
    const matchedReal =
      (steamTrim && realDossiersBySteam.get(steamTrim)) ||
      (nickLower && realDossiersByNick.get(nickLower));
    if (matchedReal && matchedReal.player_guid !== guid) {
      duplicateDossierGroups.push({
        reason: 'Временный A2S/Reforger профиль дублирует реальный BattlEye GUID',
        primaryGuid: matchedReal.player_guid,
        primaryNickname: matchedReal.current_nickname,
        duplicateGuids: [guid],
      });
      duplicateGuidsToDelete.add(guid);
      mergedDossiersToSave.push({ primary: matchedReal, duplicate: r });
    }
  }

  // 3. Scan arma_player_ips for invalid/encrypted IPs
  const [invalidPlayerIpRows] = await pool
    .query(
      `SELECT \`player_guid\`, \`ip_address\` FROM \`arma_player_ips\` WHERE \`ip_address\` LIKE 'ENC%' OR \`ip_address\` LIKE '%RCON%' OR \`ip_address\` = '0.0.0.0' OR \`ip_address\` = '' LIMIT 5000`
    )
    .catch(() => [[]]);

  // 4. Chunked scan of duplicate bans (explicit columns only)
  const seenBanSignatures = new Set();
  const duplicateBanIds = [];
  await fetchTableInChunks(
    pool,
    {
      table: 'player_bans',
      columnsSql: '`id`, `player_guid`, `target_guid`, `target_ip`, `reason`, `active`, `banned_at`',
      orderBySql: '`banned_at` DESC, `id` DESC',
      chunkSize,
    },
    (rows) => {
      for (const b of rows) {
        const sig = `${String(b.player_guid || b.target_guid || '').toLowerCase()}|${String(b.target_ip || '')}|${String(b.reason || '').trim().toLowerCase()}|${Number(b.active) ? 1 : 0}`;
        if (seenBanSignatures.has(sig)) {
          if (b.id) duplicateBanIds.push(b.id);
        } else {
          seenBanSignatures.add(sig);
        }
      }
    }
  );

  // 5. Chunked scan of duplicate comments (explicit columns only)
  const seenCommentSignatures = new Set();
  const duplicateCommentIds = [];
  await fetchTableInChunks(
    pool,
    {
      table: 'player_comments',
      columnsSql: '`id`, `player_guid`, `admin_name`, `comment`, `created_at`',
      orderBySql: '`created_at` DESC, `id` DESC',
      chunkSize,
    },
    (rows) => {
      for (const c of rows) {
        const authorVal = String(c.admin_name || c.author || '').trim().toLowerCase();
        const sig = `${String(c.player_guid || '').toLowerCase()}|${authorVal}|${String(c.comment || '').trim().toLowerCase()}`;
        if (seenCommentSignatures.has(sig)) {
          if (c.id) duplicateCommentIds.push(c.id);
        } else {
          seenCommentSignatures.add(sig);
        }
      }
    }
  );

  // 6. Scan duplicate chat logs (grouped server-side in SQL, bounded LIMIT 1000)
  await pool.query(`SET SESSION group_concat_max_len = 1048576`).catch(() => {});
  const [dupChatRows] = await pool
    .query(
      `SELECT MIN(\`id\`) as keep_id, COUNT(*) as cnt, GROUP_CONCAT(\`id\`) as id_list
       FROM \`game_chat_logs\`
       GROUP BY \`server_id\`, \`sender_name\`, \`message\`, \`created_at\`
       HAVING COUNT(*) > 1 LIMIT 1000`
    )
    .catch(() => [[]]);

  const duplicateChatLogIds = [];
  for (const row of dupChatRows || []) {
    const allIds = String(row.id_list || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const keepId = String(row.keep_id || '').trim();
    for (const id of allIds) {
      if (id && id !== keepId) {
        duplicateChatLogIds.push(id);
      }
    }
  }

  if (shouldClean) {
    for (const item of corruptedIpDossiers) {
      const resolvedCountry = detectCountryHeuristicNode(item.cleanLastIp);
      await pool
        .execute(
          `UPDATE \`arma_player_dossiers\` SET \`last_ip\` = ?, \`country\` = ?, \`all_ips_json\` = ? WHERE \`player_guid\` = ?`,
          [item.cleanLastIp, resolvedCountry, JSON.stringify(item.cleanAllIps), item.playerGuid]
        )
        .catch(() => {});
    }

    for (const ipRow of invalidPlayerIpRows || []) {
      if (ipRow && ipRow.ip_address && String(ipRow.ip_address).startsWith('ENC')) {
        const decryptedIp = unwrapAndCleanIpv4Node(ipRow.ip_address);
        if (isValidPlayerIpv4Node(decryptedIp)) {
          await pool
            .execute(
              `UPDATE IGNORE \`arma_player_ips\` SET \`ip_address\` = ?, \`country\` = ? WHERE \`player_guid\` = ? AND \`ip_address\` = ?`,
              [decryptedIp, detectCountryHeuristicNode(decryptedIp), ipRow.player_guid, ipRow.ip_address]
            )
            .catch(() => {});
        }
      }
    }
    await pool
      .execute(
        `DELETE FROM \`arma_player_ips\` WHERE \`ip_address\` LIKE 'ENC%' OR \`ip_address\` LIKE '%RCON%' OR \`ip_address\` = '0.0.0.0' OR \`ip_address\` = ''`
      )
      .catch(() => {});

    if (typeof invalidateMariaDossiersDeltaCache === 'function') {
      invalidateMariaDossiersDeltaCache();
    }

    for (const pair of mergedDossiersToSave) {
      const addMinutes = Number(pair.duplicate.total_play_minutes) || 0;
      const addSessions = Math.max(0, (Number(pair.duplicate.total_sessions) || 1) - 1);
      const pGuid = pair.primary.player_guid;
      const dGuid = pair.duplicate.player_guid;

      if (addMinutes > 0 || addSessions > 0) {
        await pool
          .execute(
            `UPDATE \`arma_player_dossiers\` SET \`total_play_minutes\` = COALESCE(\`total_play_minutes\`, 0) + ?, \`total_sessions\` = COALESCE(\`total_sessions\`, 1) + ? WHERE \`player_guid\` = ?`,
            [addMinutes, addSessions, pGuid]
          )
          .catch(() => {});
      }

      await pool
        .execute(`UPDATE IGNORE \`player_comments\` SET \`player_guid\` = ? WHERE \`player_guid\` = ?`, [pGuid, dGuid])
        .catch(() => {});
      await pool
        .execute(`UPDATE IGNORE \`player_bans\` SET \`player_guid\` = ? WHERE \`player_guid\` = ?`, [pGuid, dGuid])
        .catch(() => {});
      await pool
        .execute(`UPDATE IGNORE \`player_bans\` SET \`target_guid\` = ? WHERE \`target_guid\` = ?`, [pGuid, dGuid])
        .catch(() => {});
    }

    const dupGuidsArr = Array.from(duplicateGuidsToDelete);
    for (let i = 0; i < dupGuidsArr.length; i += 200) {
      const chunk = dupGuidsArr.slice(i, i + 200);
      const placeholders = chunk.map(() => '?').join(',');
      await pool
        .execute(`DELETE FROM \`arma_player_aliases\` WHERE \`player_guid\` IN (${placeholders})`, chunk)
        .catch(() => {});
      await pool
        .execute(`DELETE FROM \`arma_player_ips\` WHERE \`player_guid\` IN (${placeholders})`, chunk)
        .catch(() => {});
      await pool
        .execute(`DELETE FROM \`arma_player_dossiers\` WHERE \`player_guid\` IN (${placeholders})`, chunk)
        .catch(() => {});
    }

    for (let i = 0; i < duplicateBanIds.length; i += 200) {
      const chunk = duplicateBanIds.slice(i, i + 200);
      const placeholders = chunk.map(() => '?').join(',');
      await pool.execute(`DELETE FROM \`player_bans\` WHERE \`id\` IN (${placeholders})`, chunk).catch(() => {});
    }

    for (let i = 0; i < duplicateCommentIds.length; i += 200) {
      const chunk = duplicateCommentIds.slice(i, i + 200);
      const placeholders = chunk.map(() => '?').join(',');
      await pool.execute(`DELETE FROM \`player_comments\` WHERE \`id\` IN (${placeholders})`, chunk).catch(() => {});
    }

    for (let i = 0; i < duplicateChatLogIds.length; i += 200) {
      const chunk = duplicateChatLogIds.slice(i, i + 200);
      const placeholders = chunk.map(() => '?').join(',');
      await pool.execute(`DELETE FROM \`game_chat_logs\` WHERE \`id\` IN (${placeholders})`, chunk).catch(() => {});
    }

    if (typeof invalidateMariaDossiersDeltaCache === 'function') {
      invalidateMariaDossiersDeltaCache();
    }
  }

  return {
    success: true,
    action,
    cleaned: shouldClean,
    summary: {
      totalDossiersScanned,
      corruptedIpDossiersCount: corruptedIpDossiers.length,
      invalidPlayerIpTableRowsCount: (invalidPlayerIpRows || []).length,
      duplicateDossiersCount: duplicateGuidsToDelete.size,
      duplicateBansCount: duplicateBanIds.length,
      duplicateCommentsCount: duplicateCommentIds.length,
      duplicateChatLogsCount: duplicateChatLogIds.length,
      corruptedIpSamples: corruptedIpDossiers.slice(0, 50),
      duplicateDossierSamples: duplicateDossierGroups.slice(0, 50),
    },
    latencyMs: Date.now() - startTime,
  };
}

module.exports = {
  fetchTableInChunks,
  scanAndCleanDuplicatesChunked,
};
