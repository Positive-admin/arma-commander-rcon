'use strict';

/**
 * BATTLEYE RCON CHAT DECODING, 0x02 MULTI-PACKET REASSEMBLY,
 * MULTILINE CHAT PARSING & SAFE UTF-8 BYTE CHUNKING FOR `say` COMMANDS
 *
 * Solves Arma 2 / Arma 3 BattlEye RCON quirks:
 * 1. Trims incomplete trailing multi-byte UTF-8 sequences when BEServer cuts a
 *    Cyrillic string mid-character at its internal byte buffer limit (no trailing U+FFFD).
 * 2. Reassembles multi-packet 0x02 broadcasts (and raw Buffer chunks for 0x01)
 *    before UTF-8 decoding so Cyrillic characters split across UDP fragments stay intact.
 * 3. Supports multiline chat payloads (/s dotAll) and nicknames containing colons.
 * 4. Splits long outgoing `say <slot> <text>` commands on word/codepoint boundaries
 *    to fit comfortably inside Arma 2 / Arma 3 BattlEye's ~128-byte UTF-8 command buffer.
 */

const DEFAULT_MAX_SAY_COMMAND_BYTES = 120;
const MULTI_PACKET_0X02_TTL_MS = 10_000;

/**
 * Trims an incomplete trailing UTF-8 sequence (1..3 bytes at the end of a buffer)
 * that can occur when BEServer.dll truncates a UTF-8 string on a raw byte boundary.
 */
function trimIncompleteTrailingUtf8(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return Buffer.alloc(0);

  // Strip trailing NUL bytes first
  let end = buf.length;
  while (end > 0 && buf[end - 1] === 0x00) {
    end -= 1;
  }
  if (end === 0) return Buffer.alloc(0);

  // Walk backwards at most 3 continuation bytes (10xxxxxx) to locate the lead byte
  let i = end - 1;
  let contCount = 0;
  while (i >= 0 && contCount < 3 && (buf[i] & 0xc0) === 0x80) {
    contCount += 1;
    i -= 1;
  }

  if (i < 0) {
    // Only orphan continuation bytes at start of buffer
    return buf.subarray(0, end);
  }

  const lead = buf[i];
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) {
    expectedLen = 1; // 0xxxxxxx (ASCII)
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLen = 2; // 110xxxxx (Cyrillic, Latin-Extended, etc.)
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLen = 3; // 1110xxxx
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLen = 4; // 11110xxx (4-byte emoji)
  } else {
    // Invalid standalone byte at the very end -> drop it
    return buf.subarray(0, i);
  }

  const actualLen = end - i;
  if (actualLen < expectedLen) {
    // Incomplete UTF-8 character cut off by BEServer byte buffer -> trim the partial sequence
    return buf.subarray(0, i);
  }
  return buf.subarray(0, end);
}

/**
 * Safely decodes a BattlEye UDP text payload Buffer into a clean UTF-8 string.
 * Removes NUL bytes and trims any truncated trailing UTF-8 byte sequence.
 */
function decodeBattlEyeTextPayload(rawBuf) {
  if (!Buffer.isBuffer(rawBuf) || rawBuf.length === 0) return '';
  const safeBuf = trimIncompleteTrailingUtf8(rawBuf);
  if (safeBuf.length === 0) return '';
  return safeBuf
    .toString('utf8')
    .replace(/\0+/g, '')
    .replace(/\uFFFD+$/g, '')
    .trim();
}

/**
 * Processes an incoming BattlEye 0x02 Server Message packet, supporting both
 * standard single-packet broadcasts and multi-packet 0x02 fragments
 * (`0xFF 0x02 <seq> 0x00 <total> <index> <chunk>`).
 *
 * Returns `{ ready: true, text }` when the full message is available,
 * or `{ ready: false, text: '' }` while waiting for remaining fragments.
 */
function reassembleServerBroadcast0x02(session, msg, nowMs = Date.now()) {
  if (!Buffer.isBuffer(msg) || msg.length <= 9) {
    return { ready: false, text: '' };
  }

  // Multi-packet 0x02 header: msg[9] === 0x00, total = msg[10] (2..255), idx = msg[11] (0..total-1)
  if (
    msg.length >= 12 &&
    msg[9] === 0x00 &&
    msg[10] >= 2 &&
    msg[11] < msg[10]
  ) {
    const total = msg[10];
    const idx = msg[11];
    const chunkBuf = Buffer.from(msg.subarray(12));

    if (!session.pendingBroadcastMultiPackets) {
      session.pendingBroadcastMultiPackets = new Map();
    }
    const store = session.pendingBroadcastMultiPackets;

    // Prune stale incomplete multi-packet entries to prevent RAM leaks
    for (const [k, entry] of store.entries()) {
      if (nowMs - entry.updatedAt > MULTI_PACKET_0X02_TTL_MS) {
        store.delete(k);
      }
    }

    // Group fragments belonging to the same multi-packet message by total count
    // (BattlEye increments seq for each fragment of a 0x02 broadcast, so key by total + missing slot)
    let targetKey = null;
    for (const [k, entry] of store.entries()) {
      if (entry.total === total && entry.parts[idx] === null) {
        targetKey = k;
        break;
      }
    }
    if (!targetKey) {
      targetKey = `mp-${total}-${nowMs}-${msg[8]}`;
      store.set(targetKey, {
        total,
        parts: new Array(total).fill(null),
        received: 0,
        updatedAt: nowMs,
      });
    }

    const bucket = store.get(targetKey);
    if (bucket.parts[idx] === null) {
      bucket.parts[idx] = chunkBuf;
      bucket.received += 1;
      bucket.updatedAt = nowMs;
    }

    if (bucket.received >= bucket.total) {
      store.delete(targetKey);
      const combinedBuf = Buffer.concat(bucket.parts.filter(Boolean));
      const text = decodeBattlEyeTextPayload(combinedBuf);
      return { ready: Boolean(text), text };
    }
    return { ready: false, text: '' };
  }

  // Standard single-packet 0x02 server message
  const text = decodeBattlEyeTextPayload(msg.subarray(9));
  return { ready: Boolean(text), text };
}

/**
 * Parses an incoming BattlEye RCON chat line into `{ channel, senderName, message }`.
 * Supports multiline messages (`/s`), all Arma 2 / Arma 3 / Reforger / DayZ channel prefixes,
 * and player nicknames that contain colons (when `knownPlayerNames` is supplied).
 */
function parseIncomingRconChatLine(rawMsgText, knownPlayerNames = null) {
  const msgText = String(rawMsgText || '').trim();
  if (!msgText) return null;

  const normalizeChannel = (rawChan) => {
    const c = String(rawChan || 'global').toLowerCase();
    if (c === 'group' || c === 'squad') return 'group';
    if (c === 'side' || c === 'faction') return 'side';
    if (c === 'vehicle') return 'vehicle';
    if (c === 'direct' || c === 'local') return 'direct';
    if (c === 'command') return 'command';
    return 'global';
  };

  // Format A: "(Global) Nickname: message" or "[Side] #1 Nickname: message" (dotAll /s supports \n!)
  const bracketPrefix = msgText.match(
    /^(?:Chat\s*)?[([]\s*(Global|Side|Group|Vehicle|Direct|Command|Unknown|Faction|Squad|Local|All)\s*[)\]]\s*(?:#\d+\s+)?([\s\S]+)$/i
  );
  if (bracketPrefix) {
    const rawChan = bracketPrefix[1];
    const rest = bracketPrefix[2];

    // If any known online player's nickname contains a colon (e.g. "RU:Alex"), match longest known nick first
    if (Array.isArray(knownPlayerNames) && knownPlayerNames.length > 0) {
      const sortedNicks = [...knownPlayerNames]
        .map((n) => String(n || '').trim())
        .filter((n) => n.includes(':'))
        .sort((a, b) => b.length - a.length);
      for (const nick of sortedNicks) {
        if (rest.toLowerCase().startsWith(`${nick.toLowerCase()}:`)) {
          const body = rest.slice(nick.length + 1).trim();
          if (body) {
            return {
              channel: normalizeChannel(rawChan),
              senderName: nick,
              message: body,
            };
          }
        }
      }
    }

    const colonIdx = rest.indexOf(':');
    if (colonIdx > 0) {
      const senderName = rest.slice(0, colonIdx).replace(/^#\d+\s+/, '').trim();
      const body = rest.slice(colonIdx + 1).trim();
      if (senderName && body) {
        return {
          channel: normalizeChannel(rawChan),
          senderName,
          message: body,
        };
      }
    }
  }

  // Format B: "Global: Nickname: message"
  const bareChanMatch = msgText.match(
    /^(Global|Side|Group|Vehicle|Direct|Command|Faction|Squad|Local):\s*(?:#\d+\s+)?([^:\r\n]+):\s*([\s\S]+)$/i
  );
  if (bareChanMatch) {
    const senderName = bareChanMatch[2].replace(/^#\d+\s+/, '').trim();
    const body = bareChanMatch[3].trim();
    if (senderName && body) {
      return {
        channel: normalizeChannel(bareChanMatch[1]),
        senderName,
        message: body,
      };
    }
  }

  // Format C: "Player #1 Nickname (Global): message"
  const playerPrefixMatch = msgText.match(
    /^Player\s+#\d+\s+(.+?)\s*(?:[([]\s*(Global|Side|Group|Vehicle|Direct|Command|Unknown|Faction|Squad|Local|All)\s*[)\]])?:\s*([\s\S]+)$/i
  );
  if (playerPrefixMatch) {
    const senderName = playerPrefixMatch[1].trim();
    const body = playerPrefixMatch[3].trim();
    if (senderName && body) {
      return {
        channel: normalizeChannel(playerPrefixMatch[2] || 'global'),
        senderName,
        message: body,
      };
    }
  }

  return null;
}

/**
 * Splits a string into UTF-8 byte-bounded segments on word boundaries (falling back to
 * Unicode codepoint boundaries for single unbroken words) so no UTF-8 character is ever broken.
 */
function splitTextByUtf8ByteLimit(text, maxBytes) {
  const clean = String(text || '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const cap = Math.max(16, Math.floor(Number(maxBytes) || 80));
  if (Buffer.byteLength(clean, 'utf8') <= cap) {
    return [clean];
  }

  const chunks = [];
  const words = clean.split(' ');
  let current = '';

  const pushOversizedWord = (word) => {
    // Split by Unicode codepoints so surrogate pairs & 2-byte Cyrillic letters stay intact
    let piece = '';
    for (const ch of Array.from(word)) {
      if (Buffer.byteLength(piece + ch, 'utf8') > cap) {
        if (piece) chunks.push(piece);
        piece = ch;
      } else {
        piece += ch;
      }
    }
    if (piece) {
      current = piece;
    }
  };

  for (const word of words) {
    if (!word) continue;
    const candidate = current ? `${current} ${word}` : word;
    if (Buffer.byteLength(candidate, 'utf8') <= cap) {
      current = candidate;
    } else {
      if (current) {
        chunks.push(current);
        current = '';
      }
      if (Buffer.byteLength(word, 'utf8') <= cap) {
        current = word;
      } else {
        pushOversizedWord(word);
      }
    }
  }

  if (current) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * Automatically splits an outgoing BattlEye `say <target> <text>` RCON command into
 * multiple sequential `say` commands when its UTF-8 byte length exceeds `maxBytes`
 * (default 120 bytes — safely under Arma 2 / Arma 3 BattlEye's 128-byte limit).
 *
 * Non-`say` commands are returned untouched as `[cmdStr]`.
 */
function splitBattlEyeSayCommand(cmdStr, maxBytes = DEFAULT_MAX_SAY_COMMAND_BYTES) {
  const raw = String(cmdStr || '').trim();
  if (!raw) return [];
  const limit = Math.max(48, Math.floor(Number(maxBytes) || DEFAULT_MAX_SAY_COMMAND_BYTES));
  if (Buffer.byteLength(raw, 'utf8') <= limit) {
    return [raw];
  }

  const sayMatch = raw.match(/^(say\s+-?\d+\s+)([\s\S]+)$/i);
  if (!sayMatch) {
    return [raw];
  }

  const sayHeader = sayMatch[1]; // e.g. "say -1 "
  const fullBody = sayMatch[2].trim();

  // Preserve optional bracketed sender/tag prefix (e.g. "[Админ Admin]: " or "[BATTLEYE BAN]: ") on first chunk,
  // and keep a short continuation prefix on subsequent chunks so text fits cleanly in UTF-8 bytes
  const tagPrefixMatch = fullBody.match(/^(\[[^\]]{1,40}\](?::)?\s*)([\s\S]+)$/);
  const senderPrefix = tagPrefixMatch ? tagPrefixMatch[1] : '';
  const messageBody = tagPrefixMatch ? tagPrefixMatch[2].trim() : fullBody;

  const headerBytes = Buffer.byteLength(sayHeader, 'utf8');
  const prefixBytes = Buffer.byteLength(senderPrefix, 'utf8');

  // If the sender prefix itself leaves enough room (>= 36 bytes) for text, repeat it on each chunk;
  // otherwise put senderPrefix on chunk 1 and use compact "... " on continuation chunks.
  const canRepeatPrefix = senderPrefix && headerBytes + prefixBytes + 36 <= limit;
  const effectivePrefix = canRepeatPrefix ? senderPrefix : '';
  const bodyBudget = canRepeatPrefix
    ? limit - headerBytes - prefixBytes
    : limit - headerBytes - 4; // reserve 4 bytes for "... "

  if (canRepeatPrefix) {
    const parts = splitTextByUtf8ByteLimit(messageBody, bodyBudget);
    return parts.map((p) => `${sayHeader}${effectivePrefix}${p}`);
  }

  // First chunk uses senderPrefix if it fits, rest use "... "
  if (senderPrefix && headerBytes + prefixBytes + 16 <= limit) {
    const firstBudget = limit - headerBytes - prefixBytes;
    const firstParts = splitTextByUtf8ByteLimit(messageBody, firstBudget);
    if (firstParts.length <= 1) {
      return [`${sayHeader}${senderPrefix}${firstParts[0] || ''}`];
    }
    const firstLine = firstParts[0];
    const remainingText = messageBody.slice(firstLine.length).trim();
    const restParts = splitTextByUtf8ByteLimit(remainingText, bodyBudget);
    return [
      `${sayHeader}${senderPrefix}${firstLine}`,
      ...restParts.map((p) => `${sayHeader}... ${p}`),
    ];
  }

  const parts = splitTextByUtf8ByteLimit(fullBody, limit - headerBytes);
  return parts.map((p) => `${sayHeader}${p}`);
}

function isReforgerServerDescriptor(srv) {
  if (!srv || typeof srv !== 'object') return false;
  const gt = String(srv.gameType || srv.game_type || '').trim().toLowerCase();
  const name = String(srv.name || srv.serverName || '').trim().toLowerCase();
  const port = Number(srv.port) || 0;
  return gt.includes('reforger') || name.includes('reforger') || port === 2001;
}

/**
 * Detects non-chat Enfusion / Arma Reforger & BattlEye technical spam responses
 * (such as `unknown command 'say -1 ...'`, `Found 37 mission(s) matching filter ""`,
 * `{C47A1A6245A13B26}Missions/...conf` dumps) that should NEVER pollute MySQL `game_chat_logs`.
 */
function isReforgerOrSystemNoiseMessage(text) {
  if (!text) return true;
  const trimmed = String(text).trim();
  if (!trimmed) return true;
  if (/^unknown\s+command\b/i.test(trimmed)) return true;
  if (/^invalid\s+command\b/i.test(trimmed)) return true;
  if (/^command\s+not\s+found\b/i.test(trimmed)) return true;
  if (/^found\s+\d+\s+mission\(s\)\s+matching\s+filter/i.test(trimmed)) return true;
  if (/^\{[0-9A-Fa-f]{16}\}Missions\//m.test(trimmed)) return true;
  if (/^Missions\/[^\r\n]+\.conf\b/im.test(trimmed)) return true;
  if (/^Processing\s+Command:/i.test(trimmed)) return true;
  if (/^No\s+players\s+connected/i.test(trimmed)) return true;
  return false;
}

module.exports = {
  DEFAULT_MAX_SAY_COMMAND_BYTES,
  trimIncompleteTrailingUtf8,
  decodeBattlEyeTextPayload,
  reassembleServerBroadcast0x02,
  parseIncomingRconChatLine,
  splitTextByUtf8ByteLimit,
  splitBattlEyeSayCommand,
  isReforgerServerDescriptor,
  isReforgerOrSystemNoiseMessage,
};
