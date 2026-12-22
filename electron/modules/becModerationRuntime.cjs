'use strict';

/**
 * INTEGRATED SERVER-SIDE BEC MODERATION RUNTIME (CommonJS)
 *
 * Runs directly inside the standalone Windows Server 24/7 (`electron/rconEngine.cjs`)
 * without requiring tsx/server.ts. Enforces all moderation modules in real time:
 *   1. Nickname Validation (`nickValidation`: min/max length, asciiOnly, disallowChars, forbiddenNames)
 *   2. Chat Filter & Warnings (`badWords`: contains/exact/regex, asciiChatOnly, warnings counter -> kick/ban)
 *   3. Flood Control (`floodControl`: sliding window maxMessages / windowSeconds -> warn/kick)
 *   4. Whitelist (`whitelist`: GUID allowlist)
 *   5. Reserved Slots (`reservedSlots`: VIP GUID protection & kicking non-VIP overflow)
 *   6. Lobby Idle Timeout (`lobbyIdle`: tracks players in lobby -> warning + auto-kick)
 *   7. In-Game Chat Commands (`commands`: !help, !uptime, !players, !admins, custom reply/RCON)
 *   8. RSS Feed Broadcaster (`rss`: periodic RSS fetch -> say -1)
 */

const ASCII_PRINTABLE_REGEX = /^[\x20-\x7E]+$/;

function normalizeGuid(guid) {
  const g = String(guid || '').trim().toLowerCase();
  if (!g || g.startsWith('a2s-') || g.startsWith('connecting-') || g === 'unknown') return '';
  return g;
}

function escapeRegExp(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesRule(text, pattern, matchType = 'contains') {
  const raw = String(text || '');
  const pat = String(pattern || '').trim();
  if (!raw || !pat) return false;
  if (matchType === 'exact') {
    return raw.trim().toLowerCase() === pat.toLowerCase();
  }
  if (matchType === 'regex') {
    try {
      return new RegExp(pat, 'i').test(raw);
    } catch {
      return false;
    }
  }
  return raw.toLowerCase().includes(pat.toLowerCase());
}

function formatTemplate(tpl, vars = {}) {
  let out = String(tpl || '');
  for (const [k, v] of Object.entries(vars)) {
    out = out.replace(new RegExp(`\\{${escapeRegExp(k)}\\}`, 'gi'), String(v ?? ''));
  }
  return out;
}

class BridgeBecModerationRuntime {
  constructor(deps = {}) {
    this.getConfig = typeof deps.getConfig === 'function' ? deps.getConfig : () => null;
    this.sendRcon = typeof deps.sendRcon === 'function' ? deps.sendRcon : async () => ({ success: false });
    this.getAdminIdentities = typeof deps.getAdminIdentities === 'function' ? deps.getAdminIdentities : () => ({ guids: new Set(), ips: new Set(), nicks: new Set() });
    this.getActiveServers = typeof deps.getActiveServers === 'function' ? deps.getActiveServers : () => [];
    this.recordAudit = typeof deps.recordAudit === 'function' ? deps.recordAudit : () => {};
    this.onWarningBan = typeof deps.onWarningBan === 'function' ? deps.onWarningBan : null;

    // State maps
    this.warningsByKey = new Map(); // `${serverId}:${guidOrNick}` -> { count, lastTs }
    this.floodTimestampsByKey = new Map(); // `${serverId}:${guidOrNick}` -> number[]
    this.kickCooldownByKey = new Map(); // `${serverId}:${guidOrNick}:${reasonKey}` -> ts
    this.lobbyFirstSeenByKey = new Map(); // `${serverId}:${guidOrSlot}` -> { firstSeenMs, warned }
    this.playerFirstSeenByKey = new Map(); // `${serverId}:${guidOrSlot}` -> firstSeenMs
    this.rssLastStateByScope = new Map(); // scope -> { lastRunMs, seenTitles: Set<string> }
    this.rssTimer = null;
  }

  resolveEffectiveProfile(serverId) {
    const cfg = this.getConfig();
    if (!cfg || !cfg.global) return null;
    const g = cfg.global;
    const ov = serverId && cfg.perServerOverrides ? cfg.perServerOverrides[serverId] : null;
    if (!ov || typeof ov !== 'object') return g;
    return {
      ...g,
      ...ov,
      enabled: typeof ov.enabled === 'boolean' ? ov.enabled : g.enabled,
      nickValidation: { ...(g.nickValidation || {}), ...(ov.nickValidation || {}) },
      badWords: { ...(g.badWords || {}), ...(ov.badWords || {}) },
      floodControl: { ...(g.floodControl || {}), ...(ov.floodControl || {}) },
      whitelist: { ...(g.whitelist || {}), ...(ov.whitelist || {}) },
      reservedSlots: { ...(g.reservedSlots || {}), ...(ov.reservedSlots || {}) },
      lobbyIdle: { ...(g.lobbyIdle || {}), ...(ov.lobbyIdle || {}) },
      rss: { ...(g.rss || {}), ...(ov.rss || {}) },
      commands: Array.isArray(ov.commands) ? ov.commands : g.commands || [],
      adminOverrides: Array.isArray(ov.adminOverrides) ? ov.adminOverrides : g.adminOverrides || [],
    };
  }

  getPlayerAdminLevel(profile, player) {
    const guid = normalizeGuid(player?.guid);
    const overrides = Array.isArray(profile?.adminOverrides) ? profile.adminOverrides : [];
    if (guid) {
      const ov = overrides.find((o) => normalizeGuid(o?.guid) === guid);
      if (ov && typeof ov.level === 'number') return ov.level;
    }
    const identities = this.getAdminIdentities() || {};
    const ip = String(player?.ip || '').trim();
    const nick = String(player?.name || '').trim().toLowerCase();
    if ((guid && identities.guids?.has(guid)) || (ip && identities.ips?.has(ip)) || (nick && identities.nicks?.has(nick))) {
      return 1;
    }
    return 99;
  }

  isProtectedAdmin(profile, player, protectFlag) {
    if (!protectFlag) return false;
    return this.getPlayerAdminLevel(profile, player) <= 3;
  }

  canActWithCooldown(cooldownKey, cooldownMs = 15000) {
    const now = Date.now();
    const prev = this.kickCooldownByKey.get(cooldownKey) || 0;
    if (now - prev < cooldownMs) return false;
    this.kickCooldownByKey.set(cooldownKey, now);
    if (this.kickCooldownByKey.size > 2000) {
      for (const [k, ts] of this.kickCooldownByKey.entries()) {
        if (now - ts > 120000) this.kickCooldownByKey.delete(k);
      }
    }
    return true;
  }

  async kickPlayer(server, player, reason, category, details = '') {
    const slotNum = Number(player?.slotId ?? player?.id);
    if (!Number.isFinite(slotNum) || slotNum < 0) return false;
    const cleanReason = `[BattlEye] ${String(reason || 'Нарушение правил сервера').replace(/[\r\n]+/g, ' ').trim()}`;
    await this.sendRcon(server, `kick ${slotNum} ${cleanReason}`);
    this.recordAudit({
      id: `bec-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      serverId: String(server?.id || ''),
      serverName: String(server?.name || ''),
      category,
      action: 'kick',
      playerName: String(player?.name || ''),
      playerGuid: normalizeGuid(player?.guid),
      details: details || cleanReason,
    });
    return true;
  }

  async warnPlayer(server, player, message, category, details = '') {
    const slotNum = Number(player?.slotId ?? player?.id);
    const targetSlot = Number.isFinite(slotNum) && slotNum >= 0 ? slotNum : -1;
    const cleanMsg = String(message || '').replace(/[\r\n]+/g, ' ').trim();
    if (!cleanMsg) return false;
    await this.sendRcon(server, `say ${targetSlot} ${cleanMsg}`);
    this.recordAudit({
      id: `bec-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      serverId: String(server?.id || ''),
      serverName: String(server?.name || ''),
      category,
      action: 'warn',
      playerName: String(player?.name || ''),
      playerGuid: normalizeGuid(player?.guid),
      details: details || cleanMsg,
    });
    return true;
  }

  async evaluateNickname(server, profile, player) {
    const nv = profile?.nickValidation;
    if (!nv || !nv.enabled) return false;
    if (this.isProtectedAdmin(profile, player, nv.protectAdmins)) return false;

    const name = String(player?.name || '').trim();
    if (!name) return false;

    let violation = '';
    if (Number(nv.minLength) > 0 && name.length < Number(nv.minLength)) {
      violation = `Слишком короткий никнейм (минимум ${nv.minLength} симв.)`;
    } else if (Number(nv.maxLength) > 0 && name.length > Number(nv.maxLength)) {
      violation = `Слишком длинный никнейм (максимум ${nv.maxLength} симв.)`;
    } else if (nv.asciiOnly && !ASCII_PRINTABLE_REGEX.test(name)) {
      violation = 'В никнейме разрешены только ASCII-символы (латиница/цифры)';
    } else if (nv.disallowChars && typeof nv.disallowChars === 'string') {
      const badChar = Array.from(nv.disallowChars).find((ch) => ch && name.includes(ch));
      if (badChar) {
        violation = `Запрещённый символ "${badChar}" в никнейме`;
      }
    }

    if (!violation && Array.isArray(nv.forbiddenPatterns)) {
      for (const rule of nv.forbiddenPatterns) {
        if (!rule || rule.enabled === false) continue;
        const pat = typeof rule === 'string' ? rule : rule.pattern;
        const mType = typeof rule === 'string' ? 'contains' : rule.matchType || 'contains';
        if (matchesRule(name, pat, mType)) {
          violation = `Запрещённый никнейм (правило: ${pat})`;
          break;
        }
      }
    }

    if (!violation) return false;
    const key = `${server.id}:${normalizeGuid(player.guid) || name.toLowerCase()}:nick`;
    if (!this.canActWithCooldown(key, 20000)) return false;

    const kickMsg = nv.kickMessage
      ? formatTemplate(nv.kickMessage, { player: name, reason: violation })
      : violation;
    await this.kickPlayer(server, player, kickMsg, 'nick_validation', violation);
    return true;
  }

  async onPlayersPoll({ server, players = [] }) {
    if (!server || !Array.isArray(players)) return;
    const profile = this.resolveEffectiveProfile(server.id);
    if (!profile || !profile.enabled) return;

    const now = Date.now();
    const activeLobbyKeys = new Set();
    const activePlayerKeys = new Set();

    // 1. Track join times + evaluate Nickname Validation, Whitelist & Lobby Idle
    for (const p of players) {
      if (!p || typeof p !== 'object') continue;
      const guid = normalizeGuid(p.guid);
      const idKey = `${server.id}:${guid || `slot-${p.slotId ?? p.id}`}`;
      activePlayerKeys.add(idKey);
      if (!this.playerFirstSeenByKey.has(idKey)) {
        this.playerFirstSeenByKey.set(idKey, now);
      }

      // 1a. Nickname Validation
      const kickedNick = await this.evaluateNickname(server, profile, p);
      if (kickedNick) continue;

      // 1b. Whitelist check
      if (profile.whitelist && profile.whitelist.enabled && guid) {
        const isProtected = this.isProtectedAdmin(profile, p, profile.whitelist.protectAdmins !== false);
        const entries = Array.isArray(profile.whitelist.entries) ? profile.whitelist.entries : [];
        const allowed = isProtected || entries.some((e) => normalizeGuid(e?.guid) === guid);
        if (!allowed) {
          const wlKey = `${server.id}:${guid}:whitelist`;
          if (this.canActWithCooldown(wlKey, 20000)) {
            await this.kickPlayer(
              server,
              p,
              profile.whitelist.kickMessage || 'Вы не находитесь в белом списке (Whitelist) этого сервера.',
              'whitelist',
              `GUID ${guid} отсутствует в Whitelist`
            );
            continue;
          }
        }
      }

      // 1c. Lobby Idle timeout
      if (profile.lobbyIdle && profile.lobbyIdle.enabled) {
        const inLobby = Boolean(p.inLobby || /\(lobby\)/i.test(String(p.name || '')));
        if (inLobby && !this.isProtectedAdmin(profile, p, profile.lobbyIdle.protectAdmins !== false)) {
          activeLobbyKeys.add(idKey);
          const state = this.lobbyFirstSeenByKey.get(idKey) || { firstSeenMs: now, warned: false };
          this.lobbyFirstSeenByKey.set(idKey, state);
          const elapsedSec = Math.floor((now - state.firstSeenMs) / 1000);
          const maxSec = Math.max(30, Number(profile.lobbyIdle.maxIdleSeconds) || 180);
          const warnAtSec = Math.max(15, maxSec - Math.min(30, Math.floor(maxSec / 3)));

          if (elapsedSec >= maxSec) {
            const lkKey = `${server.id}:${idKey}:lobby`;
            if (this.canActWithCooldown(lkKey, 20000)) {
              const msg = formatTemplate(
                profile.lobbyIdle.kickMessage || 'Кик за длительный простой в лобби ({seconds} сек.)',
                { player: p.name, seconds: elapsedSec, max: maxSec }
              );
              await this.kickPlayer(server, p, msg, 'lobby_idle', `Простой в лобби ${elapsedSec}/${maxSec} сек.`);
              this.lobbyFirstSeenByKey.delete(idKey);
              continue;
            }
          } else if (!state.warned && elapsedSec >= warnAtSec) {
            state.warned = true;
            const warnMsg = formatTemplate(
              profile.lobbyIdle.warningMessage ||
                'Внимание, {player}! Вы находитесь в лобби. Займите слот, иначе авто-кик через {left} сек.',
              { player: p.name, left: Math.max(5, maxSec - elapsedSec) }
            );
            await this.warnPlayer(server, p, warnMsg, 'lobby_idle', `Предупреждение о простое в лобби (${elapsedSec}с)`);
          }
        }
      }
    }

    // Cleanup disconnected lobby/player timers for this server
    const prefix = `${server.id}:`;
    for (const k of this.lobbyFirstSeenByKey.keys()) {
      if (k.startsWith(prefix) && !activeLobbyKeys.has(k)) this.lobbyFirstSeenByKey.delete(k);
    }
    for (const k of this.playerFirstSeenByKey.keys()) {
      if (k.startsWith(prefix) && !activePlayerKeys.has(k)) this.playerFirstSeenByKey.delete(k);
    }

    // 2. Reserved VIP Slots enforcement
    if (profile.reservedSlots && profile.reservedSlots.enabled) {
      const reservedCount = Math.max(0, Number(profile.reservedSlots.reservedCount) || 0);
      const maxPlayers = Number(server.maxPlayers) || 0;
      if (reservedCount > 0 && maxPlayers > reservedCount) {
        const publicCap = maxPlayers - reservedCount;
        if (players.length > publicCap) {
          const vipGuids = new Set(
            (Array.isArray(profile.reservedSlots.vipEntries) ? profile.reservedSlots.vipEntries : [])
              .map((v) => normalizeGuid(typeof v === 'string' ? v : v?.guid))
              .filter(Boolean)
          );
          const candidates = players
            .filter((p) => {
              const g = normalizeGuid(p.guid);
              if (g && vipGuids.has(g)) return false;
              if (this.isProtectedAdmin(profile, p, profile.reservedSlots.protectAdmins !== false)) return false;
              return true;
            })
            .sort((a, b) => {
              const ka = `${server.id}:${normalizeGuid(a.guid) || `slot-${a.slotId ?? a.id}`}`;
              const kb = `${server.id}:${normalizeGuid(b.guid) || `slot-${b.slotId ?? b.id}`}`;
              return (this.playerFirstSeenByKey.get(kb) || 0) - (this.playerFirstSeenByKey.get(ka) || 0);
            });

          const excess = players.length - publicCap;
          for (const target of candidates.slice(0, excess)) {
            const rsKey = `${server.id}:${normalizeGuid(target.guid) || target.slotId}:reserved`;
            if (this.canActWithCooldown(rsKey, 20000)) {
              await this.kickPlayer(
                server,
                target,
                profile.reservedSlots.kickMessage || 'Слот зарезервирован для VIP / Администрации.',
                'reserved_slots',
                `Онлайн ${players.length}/${maxPlayers} (резерв ${reservedCount} VIP-слотов)`
              );
            }
          }
        }
      }
    }
  }

  async onChatMessage({ server, message, senderName, senderGuid, slotId, players = [] }) {
    if (!server || !message) return;
    const profile = this.resolveEffectiveProfile(server.id);
    if (!profile || !profile.enabled) return;

    const cleanSender = String(senderName || '').trim();
    const cleanText = String(message || '').trim();
    if (!cleanSender || !cleanText) return;
    if (/^RCon admin/i.test(cleanSender) || /^\[?(?:АДМИН|ADMIN|SYSTEM|BattlEye)\]?/i.test(cleanSender)) return;

    const matchedPlayer =
      players.find(
        (p) =>
          (normalizeGuid(senderGuid) && normalizeGuid(p.guid) === normalizeGuid(senderGuid)) ||
          String(p.name || '').trim().toLowerCase() === cleanSender.toLowerCase()
      ) || { name: cleanSender, guid: senderGuid || '', slotId };

    const playerKey = `${server.id}:${normalizeGuid(matchedPlayer.guid) || cleanSender.toLowerCase()}`;
    const now = Date.now();

    // 1. In-game chat commands (!help, !uptime, !players, !admins, custom)
    if (cleanText.startsWith('!') && Array.isArray(profile.commands)) {
      const parts = cleanText.split(/\s+/);
      const token = parts[0].toLowerCase();
      const cmd = profile.commands.find(
        (c) =>
          c &&
          c.enabled !== false &&
          (String(c.command || '').toLowerCase() === token ||
            (Array.isArray(c.aliases) && c.aliases.some((a) => String(a || '').toLowerCase() === token)))
      );
      if (cmd) {
        const playerLevel = this.getPlayerAdminLevel(profile, matchedPlayer);
        const minLevel = Number.isFinite(Number(cmd.minLevel)) ? Number(cmd.minLevel) : 99;
        if (playerLevel <= minLevel) {
          const vars = {
            player: cleanSender,
            server: server.name || 'Arma Server',
            players: players.length,
            maxPlayers: server.maxPlayers || 64,
            map: server.currentMap || '',
            uptime: server.uptime || '0h 0m',
            time: new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }),
          };
          if (cmd.actionType === 'rcon_command' && cmd.template) {
            const rawCmd = formatTemplate(cmd.template, vars);
            await this.sendRcon(server, rawCmd);
          } else {
            const reply = formatTemplate(
              cmd.template || `Сервер: {server} | Онлайн: {players}/{maxPlayers} | Карта: {map}`,
              vars
            );
            await this.warnPlayer(server, matchedPlayer, reply, 'command', `Команда ${token}`);
          }
          return;
        }
      }
    }

    // 2. Flood Control
    if (profile.floodControl && profile.floodControl.enabled) {
      if (!this.isProtectedAdmin(profile, matchedPlayer, profile.floodControl.protectAdmins !== false)) {
        const windowMs = Math.max(2, Number(profile.floodControl.windowSeconds) || 10) * 1000;
        const maxMsgs = Math.max(2, Number(profile.floodControl.maxMessages) || 5);
        const list = (this.floodTimestampsByKey.get(playerKey) || []).filter((ts) => now - ts <= windowMs);
        list.push(now);
        this.floodTimestampsByKey.set(playerKey, list);

        if (list.length > maxMsgs) {
          this.floodTimestampsByKey.set(playerKey, []);
          const fKey = `${playerKey}:flood`;
          if (this.canActWithCooldown(fKey, 12000)) {
            const kickMsg = profile.floodControl.kickMessage || 'Флуд / спам в игровом чате';
            if (profile.floodControl.action === 'warn') {
              await this.warnPlayer(server, matchedPlayer, `[Анти-Флуд] ${cleanSender}, не флудите в чат!`, 'flood_control', kickMsg);
            } else {
              await this.kickPlayer(server, matchedPlayer, kickMsg, 'flood_control', `${list.length} сообщений за ${windowMs / 1000}с`);
              return;
            }
          }
        }
      }
    }

    // 3. BadWords & Warnings System
    if (profile.badWords && profile.badWords.enabled) {
      if (!this.isProtectedAdmin(profile, matchedPlayer, profile.badWords.protectAdmins !== false)) {
        let matchedRuleText = '';
        if (profile.badWords.asciiChatOnly && !ASCII_PRINTABLE_REGEX.test(cleanText)) {
          matchedRuleText = 'Только ASCII-символы в чате';
        }
        if (!matchedRuleText && Array.isArray(profile.badWords.rules)) {
          for (const rule of profile.badWords.rules) {
            if (!rule || rule.enabled === false) continue;
            const pat = typeof rule === 'string' ? rule : rule.pattern;
            const mType = typeof rule === 'string' ? 'contains' : rule.matchType || 'contains';
            if (matchesRule(cleanText, pat, mType)) {
              matchedRuleText = pat;
              break;
            }
          }
        }

        if (matchedRuleText) {
          const resetMs = Math.max(5, Number(profile.badWords.warningResetMinutes) || 60) * 60 * 1000;
          const prevWarn = this.warningsByKey.get(playerKey);
          const count = prevWarn && now - prevWarn.lastTs < resetMs ? prevWarn.count + 1 : 1;
          this.warningsByKey.set(playerKey, { count, lastTs: now });

          const maxWarnings = Math.max(1, Number(profile.badWords.maxWarnings) || 3);
          if (count >= maxWarnings) {
            this.warningsByKey.delete(playerKey);
            const reason = formatTemplate(
              profile.badWords.kickMessage || 'Превышен лимит предупреждений в чате ({count}/{max})',
              { player: cleanSender, count, max: maxWarnings, word: matchedRuleText }
            );
            if (profile.badWords.autoBanOnMaxWarnings && this.onWarningBan) {
              await this.onWarningBan(server, matchedPlayer, reason, Number(profile.badWords.banDurationMinutes) || 60);
              this.recordAudit({
                id: `bec-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                timestamp: new Date().toISOString(),
                serverId: String(server.id || ''),
                serverName: String(server.name || ''),
                category: 'bad_words',
                action: 'ban',
                playerName: cleanSender,
                playerGuid: normalizeGuid(matchedPlayer.guid),
                details: `${reason} (правило: ${matchedRuleText})`,
              });
            } else {
              await this.kickPlayer(server, matchedPlayer, reason, 'bad_words', `${reason} (правило: ${matchedRuleText})`);
            }
          } else {
            const warnMsg = formatTemplate(
              profile.badWords.warningMessageTemplate ||
                'Внимание, {player}! Нарушение правил чата — предупреждение {count}/{max}.',
              { player: cleanSender, count, max: maxWarnings, word: matchedRuleText }
            );
            await this.warnPlayer(server, matchedPlayer, warnMsg, 'bad_words', `Предупреждение ${count}/${maxWarnings} (${matchedRuleText})`);
          }
        }
      }
    }
  }

  startRssScheduler() {
    if (this.rssTimer) return;
    this.rssTimer = setInterval(() => {
      void this.tickRssFeeds();
    }, 60000);
    if (this.rssTimer.unref) this.rssTimer.unref();
  }

  stopRssScheduler() {
    if (this.rssTimer) {
      clearInterval(this.rssTimer);
      this.rssTimer = null;
    }
  }

  async tickRssFeeds() {
    const servers = this.getActiveServers();
    if (!Array.isArray(servers) || servers.length === 0) return;
    const now = Date.now();

    for (const srv of servers) {
      if (!srv || srv.enabled === false || !srv.isOnline) continue;
      const profile = this.resolveEffectiveProfile(srv.id);
      if (!profile || !profile.enabled || !profile.rss || !profile.rss.enabled || !profile.rss.feedUrl) continue;

      const intervalMs = Math.max(5, Number(profile.rss.intervalMinutes) || 30) * 60 * 1000;
      const scopeKey = `${srv.id}:${profile.rss.feedUrl}`;
      const state = this.rssLastStateByScope.get(scopeKey) || { lastRunMs: 0, seenTitles: new Set() };
      if (now - state.lastRunMs < intervalMs) continue;
      state.lastRunMs = now;
      this.rssLastStateByScope.set(scopeKey, state);

      try {
        const resp = await fetch(String(profile.rss.feedUrl).trim(), { signal: AbortSignal.timeout(7000) });
        if (!resp.ok) continue;
        const xml = await resp.text();
        const re = /<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/gi;
        let m;
        const titles = [];
        while ((m = re.exec(xml)) !== null && titles.length < 5) {
          const t = String(m[1] || '').replace(/<[^>]+>/g, '').trim();
          if (t) titles.push(t);
        }
        const candidate = titles.slice(1).find((t) => !state.seenTitles.has(t)) || titles[1] || titles[0];
        if (candidate) {
          state.seenTitles.add(candidate);
          const prefix = String(profile.rss.prefix || '[NEWS]').trim();
          await this.sendRcon(srv, `say -1 ${prefix} ${candidate}`);
        }
      } catch {
        // silent network fallback
      }
    }
  }
}

module.exports = {
  BridgeBecModerationRuntime,
  matchesRule,
  formatTemplate,
};
