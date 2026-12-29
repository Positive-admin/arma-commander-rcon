import { PlayerDossier, CommentCategory } from '../types/arma';

export interface ParsedDbComment {
  playerGuid: string;
  steamId?: string;
  playerName: string;
  comment: string;
  category?: CommentCategory;
  createdAt?: string;
}

export interface PlayerDbImportParseResult {
  fileName: string;
  fileSize: number;
  detectedFormat: 'sqlite3' | 'json' | 'sql' | 'csv' | 'battleye_log' | 'binary_scan';
  detectedTables: string[];
  dossiers: PlayerDossier[];
  comments: ParsedDbComment[];
  stats: {
    totalRowsParsed: number;
    uniquePlayers: number;
    withGuid: number;
    withIp: number;
    withSteamId: number;
    withComments: number;
  };
  warnings: string[];
}

interface SqliteTableSchema {
  name: string;
  rootPage: number;
  sql: string;
  columns: string[];
}

// ============================================================================
// PURE TYPESCRIPT SQLITE 3 BINARY READER (B-TREE + OVERFLOW + FALLBACK SCAN)
// Supports DaRT (players.db / dart.db), BattlEye, Arma 2/3/Reforger & DayZ .db files
// ============================================================================

function readVarint(buf: Uint8Array, offset: number): { value: number; byteLength: number } {
  let value = 0;
  for (let i = 0; i < 8; i++) {
    if (offset + i >= buf.length) {
      return { value, byteLength: i + 1 };
    }
    const b = buf[offset + i];
    value = value * 128 + (b & 0x7f);
    if ((b & 0x80) === 0) {
      return { value, byteLength: i + 1 };
    }
  }
  if (offset + 8 < buf.length) {
    const b = buf[offset + 8];
    value = value * 256 + b;
    return { value, byteLength: 9 };
  }
  return { value, byteLength: 9 };
}

function readSignedBigIntAsNumber(buf: Uint8Array, offset: number, byteLen: number): number {
  if (offset + byteLen > buf.length) return 0;
  let result = 0;
  const isNegative = (buf[offset] & 0x80) !== 0;
  for (let i = 0; i < byteLen; i++) {
    const byte = isNegative ? (~buf[offset + i] & 0xff) : buf[offset + i];
    result = result * 256 + byte;
  }
  return isNegative ? -(result + 1) : result;
}

function parseCreateTableColumns(sql: string): string[] {
  if (!sql) return [];
  const openParen = sql.indexOf('(');
  const closeParen = sql.lastIndexOf(')');
  if (openParen === -1 || closeParen === -1 || closeParen <= openParen) return [];

  const body = sql.slice(openParen + 1, closeParen);
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let inQuote: string | null = null;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inQuote) {
      current += ch;
      if (ch === inQuote && body[i - 1] !== '\\') {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`' || ch === '[') {
      inQuote = ch === '[' ? ']' : ch;
      current += ch;
      continue;
    }
    if (ch === '(') {
      depth++;
      current += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) {
    parts.push(current.trim());
  }

  const columns: string[] = [];
  const constraintKeywords = new Set([
    'PRIMARY',
    'FOREIGN',
    'UNIQUE',
    'CHECK',
    'CONSTRAINT',
    'INDEX',
    'KEY',
  ]);

  for (const part of parts) {
    const cleaned = part.replace(/^[\s\r\n]+/, '');
    if (!cleaned) continue;

    let colName = '';
    if (cleaned.startsWith('"') || cleaned.startsWith("'") || cleaned.startsWith('`')) {
      const q = cleaned[0];
      const endIdx = cleaned.indexOf(q, 1);
      if (endIdx > 1) {
        colName = cleaned.slice(1, endIdx);
      }
    } else if (cleaned.startsWith('[')) {
      const endIdx = cleaned.indexOf(']', 1);
      if (endIdx > 1) {
        colName = cleaned.slice(1, endIdx);
      }
    } else {
      const tokenMatch = cleaned.match(/^([A-Za-z0-9_@$#]+)/);
      if (tokenMatch) {
        colName = tokenMatch[1];
        if (constraintKeywords.has(colName.toUpperCase())) {
          continue;
        }
      }
    }

    if (colName) {
      columns.push(colName.toLowerCase());
    }
  }

  return columns;
}

function assembleCellPayload(
  buf: Uint8Array,
  view: DataView,
  pageSize: number,
  usableSize: number,
  payloadOffset: number,
  totalPayloadSize: number
): Uint8Array {
  const maxLocal = usableSize - 35;
  const minLocal = ((usableSize - 12) * 32) / 255 - 23;

  if (totalPayloadSize <= maxLocal) {
    return buf.subarray(payloadOffset, Math.min(buf.length, payloadOffset + totalPayloadSize));
  }

  let localSize = minLocal + ((totalPayloadSize - minLocal) % (usableSize - 4));
  localSize = Math.floor(localSize);
  if (localSize > maxLocal) {
    localSize = Math.floor(minLocal);
  }

  const result = new Uint8Array(totalPayloadSize);
  const firstChunkEnd = Math.min(buf.length, payloadOffset + localSize);
  const firstSlice = buf.subarray(payloadOffset, firstChunkEnd);
  result.set(firstSlice, 0);
  let bytesCopied = firstSlice.length;

  if (payloadOffset + localSize + 4 > buf.length) {
    return result.subarray(0, bytesCopied);
  }

  let nextOverflowPage = view.getUint32(payloadOffset + localSize, false);
  let safetyCounter = 0;

  while (nextOverflowPage > 0 && bytesCopied < totalPayloadSize && safetyCounter < 4096) {
    safetyCounter++;
    const ovPageStart = (nextOverflowPage - 1) * pageSize;
    if (ovPageStart < 0 || ovPageStart + 4 > buf.length) break;

    nextOverflowPage = view.getUint32(ovPageStart, false);
    const chunkCapacity = usableSize - 4;
    const remaining = totalPayloadSize - bytesCopied;
    const copyLen = Math.min(chunkCapacity, remaining, buf.length - (ovPageStart + 4));
    if (copyLen <= 0) break;

    result.set(buf.subarray(ovPageStart + 4, ovPageStart + 4 + copyLen), bytesCopied);
    bytesCopied += copyLen;
  }

  return result;
}

function decodeSqliteRecord(
  payload: Uint8Array,
  textDecoder: TextDecoder,
  rowId: number
): any[] {
  if (payload.length === 0) return [];
  const headerVarint = readVarint(payload, 0);
  const headerSize = headerVarint.value;
  if (headerSize <= 0 || headerSize > payload.length) return [];

  const serialTypes: number[] = [];
  let hPos = headerVarint.byteLength;
  while (hPos < headerSize && hPos < payload.length) {
    const st = readVarint(payload, hPos);
    serialTypes.push(st.value);
    hPos += st.byteLength;
    if (st.byteLength <= 0) break;
  }

  const values: any[] = [];
  let dPos = headerSize;
  const dataView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);

  for (let i = 0; i < serialTypes.length; i++) {
    const st = serialTypes[i];
    if (dPos > payload.length) {
      values.push(null);
      continue;
    }

    if (st === 0) {
      values.push(i === 0 ? rowId : null);
    } else if (st === 1) {
      values.push(readSignedBigIntAsNumber(payload, dPos, 1));
      dPos += 1;
    } else if (st === 2) {
      values.push(readSignedBigIntAsNumber(payload, dPos, 2));
      dPos += 2;
    } else if (st === 3) {
      values.push(readSignedBigIntAsNumber(payload, dPos, 3));
      dPos += 3;
    } else if (st === 4) {
      values.push(readSignedBigIntAsNumber(payload, dPos, 4));
      dPos += 4;
    } else if (st === 5) {
      values.push(readSignedBigIntAsNumber(payload, dPos, 6));
      dPos += 6;
    } else if (st === 6) {
      values.push(readSignedBigIntAsNumber(payload, dPos, 8));
      dPos += 8;
    } else if (st === 7) {
      if (dPos + 8 <= payload.length) {
        values.push(dataView.getFloat64(dPos, false));
      } else {
        values.push(0);
      }
      dPos += 8;
    } else if (st === 8) {
      values.push(0);
    } else if (st === 9) {
      values.push(1);
    } else if (st >= 12 && st % 2 === 0) {
      const len = (st - 12) / 2;
      const slice = payload.subarray(dPos, Math.min(payload.length, dPos + len));
      values.push(textDecoder.decode(slice).replace(/\0/g, '').trim());
      dPos += len;
    } else if (st >= 13 && st % 2 === 1) {
      const len = (st - 13) / 2;
      const slice = payload.subarray(dPos, Math.min(payload.length, dPos + len));
      values.push(textDecoder.decode(slice).replace(/\0/g, '').trim());
      dPos += len;
    } else {
      values.push(null);
    }
  }

  return values;
}

function readSqliteTableRows(
  buf: Uint8Array,
  view: DataView,
  pageSize: number,
  usableSize: number,
  rootPage: number,
  textDecoder: TextDecoder
): any[][] {
  const rows: any[][] = [];
  const visitedPages = new Set<number>();

  function traversePage(pageNumber: number) {
    if (pageNumber <= 0 || visitedPages.has(pageNumber) || visitedPages.size > 350000) return;
    visitedPages.add(pageNumber);

    const pageStart = (pageNumber - 1) * pageSize;
    if (pageStart < 0 || pageStart >= buf.length) return;

    const headerOffset = pageNumber === 1 ? pageStart + 100 : pageStart;
    if (headerOffset + 8 > buf.length) return;

    const pageType = buf[headerOffset];
    const cellCount = view.getUint16(headerOffset + 3, false);

    if (pageType === 0x05) {
      if (headerOffset + 12 > buf.length) return;
      const rightMostPage = view.getUint32(headerOffset + 8, false);
      const cellPtrArrayStart = headerOffset + 12;

      for (let i = 0; i < cellCount; i++) {
        const ptrPos = cellPtrArrayStart + i * 2;
        if (ptrPos + 2 > buf.length) break;
        const cellRelOffset = view.getUint16(ptrPos, false);
        const cellAbsOffset = pageStart + cellRelOffset;
        if (cellAbsOffset + 4 > buf.length) continue;
        const leftChildPage = view.getUint32(cellAbsOffset, false);
        traversePage(leftChildPage);
      }
      traversePage(rightMostPage);
    } else if (pageType === 0x0d) {
      const cellPtrArrayStart = headerOffset + 8;
      for (let i = 0; i < cellCount; i++) {
        const ptrPos = cellPtrArrayStart + i * 2;
        if (ptrPos + 2 > buf.length) break;
        const cellRelOffset = view.getUint16(ptrPos, false);
        const cellAbsOffset = pageStart + cellRelOffset;
        if (cellAbsOffset >= buf.length) continue;

        const payloadSizeVarint = readVarint(buf, cellAbsOffset);
        const rowIdVarint = readVarint(buf, cellAbsOffset + payloadSizeVarint.byteLength);
        const payloadStart =
          cellAbsOffset + payloadSizeVarint.byteLength + rowIdVarint.byteLength;

        if (payloadStart >= buf.length || payloadSizeVarint.value <= 0) continue;

        const payload = assembleCellPayload(
          buf,
          view,
          pageSize,
          usableSize,
          payloadStart,
          payloadSizeVarint.value
        );
        const decodedRow = decodeSqliteRecord(payload, textDecoder, rowIdVarint.value);
        if (decodedRow.length > 0) {
          rows.push(decodedRow);
        }
      }
    }
  }

  traversePage(rootPage);
  return rows;
}

// ============================================================================
// FIELD NORMALIZATION HELPERS (GUID, IP, STEAMID, DATES, NICKNAMES, COUNTRIES)
// ============================================================================

const BATTLEYE_GUID_REGEX = /\b([a-fA-F0-9]{32})\b/;
const STEAM_ID64_REGEX = /\b(7656119[0-9]{10})\b/;
const IPV4_PORT_REGEX = /\b((?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})(?::\d{1,5})?\b/;

function cleanIpAddress(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  if (!str) return '';
  const m = str.match(IPV4_PORT_REGEX);
  if (m && m[1]) {
    if (m[1] === '0.0.0.0' || m[1] === '255.255.255.255') return '';
    return m[1];
  }
  return '';
}

function cleanGuid(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  if (!str) return '';
  const m = str.match(BATTLEYE_GUID_REGEX);
  if (m && m[1]) {
    return m[1].toLowerCase();
  }
  if (/^[a-fA-F0-9-]{16,64}$/.test(str)) {
    return str.toLowerCase();
  }
  return '';
}

function cleanSteamId(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  const m = str.match(STEAM_ID64_REGEX);
  return m ? m[1] : '';
}

function normalizeCountryCode(raw: unknown): string {
  if (!raw) return 'RU';
  const str = String(raw).trim();
  if (!str || str.toLowerCase() === 'unknown' || str === '?' || str === '-') return 'RU';
  if (str.length === 2) return str.toUpperCase();
  const lower = str.toLowerCase();
  if (lower.includes('rus') || lower.includes('росс')) return 'RU';
  if (lower.includes('ukr') || lower.includes('укр')) return 'UA';
  if (lower.includes('bel') || lower.includes('бел')) return 'BY';
  if (lower.includes('kaz') || lower.includes('каз')) return 'KZ';
  if (lower.includes('ger') || lower.includes('deu') || lower.includes('герм')) return 'DE';
  if (lower.includes('uni') && lower.includes('stat')) return 'US';
  if (lower.includes('pol') || lower.includes('пол')) return 'PL';
  return str.slice(0, 2).toUpperCase();
}

function normalizeDateIso(raw: unknown): string {
  const nowIso = new Date().toISOString();
  if (raw === null || raw === undefined || raw === '') return nowIso;

  if (typeof raw === 'number' && isFinite(raw) && raw > 0) {
    const ms = raw < 10000000000 ? raw * 1000 : raw;
    const d = new Date(ms);
    if (!isNaN(d.getTime()) && d.getFullYear() >= 2000 && d.getFullYear() <= 2100) {
      return d.toISOString();
    }
  }

  const str = String(raw).trim();
  if (!str) return nowIso;

  if (/^\d{9,13}$/.test(str)) {
    const num = Number(str);
    const ms = num < 10000000000 ? num * 1000 : num;
    const d = new Date(ms);
    if (!isNaN(d.getTime())) return d.toISOString();
  }

  const ruMatch = str.match(
    /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:[\sT]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/
  );
  if (ruMatch) {
    const [, dd, mm, yyyy, hh = '00', min = '00', ss = '00'] = ruMatch;
    const isoCandidate = `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}T${hh.padStart(2, '0')}:${min.padStart(2, '0')}:${ss.padStart(2, '0')}Z`;
    const parsed = new Date(isoCandidate);
    if (!isNaN(parsed.getTime())) return parsed.toISOString();
  }

  const direct = new Date(str);
  if (!isNaN(direct.getTime()) && direct.getFullYear() >= 2000 && direct.getFullYear() <= 2100) {
    return direct.toISOString();
  }

  return nowIso;
}

function parseNicknameEntries(
  raw: unknown,
  fallbackIso: string
): { name: string; lastUsed: string }[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map(item => {
        if (!item) return null;
        if (typeof item === 'string') return { name: item.trim(), lastUsed: fallbackIso };
        if (typeof item === 'object' && item.name) {
          return {
            name: String(item.name).trim(),
            lastUsed: item.lastUsed ? normalizeDateIso(item.lastUsed) : fallbackIso,
          };
        }
        return null;
      })
      .filter((x): x is { name: string; lastUsed: string } => Boolean(x && x.name));
  }
  const str = String(raw).trim();
  if (!str) return [];
  if (str.startsWith('[') && str.endsWith(']')) {
    try {
      const parsed = JSON.parse(str);
      return parseNicknameEntries(parsed, fallbackIso);
    } catch {
      // fallback
    }
  }
  return str
    .split(/[;,|]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(name => ({ name, lastUsed: fallbackIso }));
}

function parseIpEntries(
  raw: unknown,
  fallbackIso: string,
  defaultCountry: string
): { ip: string; lastUsed: string; country?: string }[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map(item => {
        if (!item) return null;
        if (typeof item === 'string') {
          const ip = cleanIpAddress(item);
          return ip ? { ip, lastUsed: fallbackIso, country: defaultCountry } : null;
        }
        if (typeof item === 'object' && (item.ip || item.ip_address)) {
          const ip = cleanIpAddress(item.ip || item.ip_address);
          return ip
            ? {
                ip,
                lastUsed: item.lastUsed ? normalizeDateIso(item.lastUsed) : fallbackIso,
                country: item.country ? normalizeCountryCode(item.country) : defaultCountry,
              }
            : null;
        }
        return null;
      })
      .filter(
        (x): x is { ip: string; lastUsed: string; country: string } => Boolean(x && x.ip)
      );
  }
  const str = String(raw).trim();
  if (!str) return [];
  if (str.startsWith('[') && str.endsWith(']')) {
    try {
      const parsed = JSON.parse(str);
      return parseIpEntries(parsed, fallbackIso, defaultCountry);
    } catch {
      // fallback
    }
  }
  return str
    .split(/[;,|]+/)
    .map(s => cleanIpAddress(s))
    .filter(Boolean)
    .map(ip => ({ ip, lastUsed: fallbackIso, country: defaultCountry }));
}

function deterministicGuidFromIdentity(nickname: string, ip: string, steamId: string): string {
  const seed = `${steamId || ''}|${nickname.toLowerCase()}|${ip || ''}`;
  let h1 = 0xdeadbeef ^ seed.length;
  let h2 = 0x41c6ce57 ^ seed.length;
  let h3 = 0x9e3779b9 ^ seed.length;
  let h4 = 0x85ebca6b ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
    h3 = Math.imul(h3 ^ ch, 2246822519);
    h4 = Math.imul(h4 ^ ch, 3266489917);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0') +
    (h3 >>> 0).toString(16).padStart(8, '0') +
    (h4 >>> 0).toString(16).padStart(8, '0')
  ).toLowerCase();
}

// ============================================================================
// ROW-TO-DOSSIER MAPPER (Handles DaRT, BattlEye, Arma Commander, DayZ, Custom SQL)
// ============================================================================

function mapRowObjectToDossier(
  rowObj: Record<string, any>,
  defaultServerId: string = '',
  defaultServerName: string = 'Импорт (.db)'
): { dossier: PlayerDossier | null; comment: ParsedDbComment | null } {
  const entries = Object.entries(rowObj);
  if (entries.length === 0) return { dossier: null, comment: null };

  const getField = (candidates: string[]): any => {
    for (const cand of candidates) {
      for (const [k, v] of entries) {
        const cleanK = k.toLowerCase().replace(/[^a-z0-9_]/g, '');
        if (cleanK === cand && v !== null && v !== undefined && String(v).trim() !== '') {
          return v;
        }
      }
    }
    for (const cand of candidates) {
      for (const [k, v] of entries) {
        const cleanK = k.toLowerCase();
        if (cleanK.includes(cand) && v !== null && v !== undefined && String(v).trim() !== '') {
          return v;
        }
      }
    }
    return undefined;
  };

  const rawGuid = getField([
    'player_guid',
    'playerguid',
    'guid',
    'beguid',
    'be_guid',
    'battleye_guid',
    'uid',
    'player_uid',
    'hash',
  ]);
  const rawSteamId = getField(['steam_id', 'steamid', 'steamid64', 'steam', 'uid']);
  const rawName = getField([
    'current_nickname',
    'currentnickname',
    'nickname',
    'name',
    'player_name',
    'playername',
    'username',
    'player',
    'alias',
    'known_as',
  ]);
  const rawIp = getField([
    'last_ip',
    'lastip',
    'ip',
    'ip_address',
    'ipaddress',
    'host',
    'remote_ip',
    'address',
  ]);
  const rawCountry = getField(['country', 'country_code', 'cc', 'nation', 'geo', 'location']);
  const rawFirstSeen = getField([
    'first_seen',
    'firstseen',
    'created_at',
    'createdat',
    'first_connect',
    'joined',
    'date_added',
  ]);
  const rawLastSeen = getField([
    'last_seen',
    'lastseen',
    'updated_at',
    'updatedat',
    'last_connect',
    'seen',
    'timestamp',
    'date',
  ]);
  const getExactField = (candidates: string[]): any => {
    for (const cand of candidates) {
      for (const [k, v] of entries) {
        const cleanK = k.toLowerCase().replace(/[^a-z0-9_]/g, '');
        if (cleanK === cand && v !== null && v !== undefined && String(v).trim() !== '') {
          return v;
        }
      }
    }
    return undefined;
  };

  const rawComment = getExactField([
    'comment',
    'comments',
    'note',
    'notes',
    'description',
    'remark',
    'player_comment',
    'admin_note',
  ]);
  const rawAllNicknames = getField([
    'all_nicknames_json',
    'all_nicknames',
    'allnicknames',
    'aliases',
    'nicknames',
    'names',
    'past_names',
  ]);
  const rawAllIps = getField([
    'all_ips_json',
    'all_ips',
    'allips',
    'ips',
    'ip_history',
    'past_ips',
  ]);
  const rawTotalSessions = getField([
    'total_sessions',
    'totalsessions',
    'sessions',
    'connects',
    'connections',
    'visits',
  ]);
  const rawTotalMinutes = getField([
    'total_play_minutes',
    'totalplayminutes',
    'play_minutes',
    'playtime',
    'time_played',
    'minutes',
  ]);
  const rawKills = getField(['kills', 'frags']);
  const rawDeaths = getField(['deaths']);
  const rawScore = getField(['score', 'points']);
  const rawServerId = getField(['server_id', 'serverid']);
  const rawServerName = getField(['server_name', 'servername', 'server']);

  let guid = cleanGuid(rawGuid);
  let steamId = cleanSteamId(rawSteamId);
  let ip = cleanIpAddress(rawIp);

  for (const [, val] of entries) {
    if (val === null || val === undefined) continue;
    const strVal = String(val).trim();
    if (!strVal) continue;
    if (!guid) {
      const g = cleanGuid(strVal);
      if (g && g.length === 32) guid = g;
    }
    if (!steamId) {
      const s = cleanSteamId(strVal);
      if (s) steamId = s;
    }
    if (!ip) {
      const candidateIp = cleanIpAddress(strVal);
      if (candidateIp) ip = candidateIp;
    }
  }

  let nickname = rawName !== undefined && rawName !== null ? String(rawName).trim() : '';
  if (nickname && (nickname === guid || nickname === ip)) {
    nickname = '';
  }

  if (!nickname) {
    for (const [k, val] of entries) {
      if (typeof val !== 'string') continue;
      const s = val.trim();
      if (!s || s.length < 2 || s.length > 64) continue;
      if (s.toLowerCase() === guid) continue;
      if (cleanIpAddress(s) === s || IPV4_PORT_REGEX.test(s)) continue;
      if (s === steamId) continue;
      if (/^\d+$/.test(s)) continue;
      if (/^\d{4}-\d{2}-\d{2}/.test(s) || /^\d{1,2}\.\d{1,2}\.\d{4}/.test(s)) continue;
      if (s.length === 2 && s === s.toUpperCase()) continue;
      if (k.toLowerCase().includes('comment') || k.toLowerCase().includes('note')) continue;
      nickname = s;
      break;
    }
  }

  if (!guid && !steamId && !nickname) {
    return { dossier: null, comment: null };
  }

  if (!guid) {
    guid = deterministicGuidFromIdentity(nickname || 'Unknown', ip, steamId);
  }
  if (!nickname) {
    nickname = `Player_${guid.slice(0, 8)}`;
  }

  const lastSeenIso = normalizeDateIso(rawLastSeen || rawFirstSeen);
  const firstSeenIso = rawFirstSeen ? normalizeDateIso(rawFirstSeen) : lastSeenIso;
  const countryCode = normalizeCountryCode(rawCountry);

  const nicknameMap = new Map<string, { name: string; lastUsed: string }>();
  nicknameMap.set(nickname.toLowerCase(), { name: nickname, lastUsed: lastSeenIso });
  for (const entry of parseNicknameEntries(rawAllNicknames, lastSeenIso)) {
    if (!nicknameMap.has(entry.name.toLowerCase())) {
      nicknameMap.set(entry.name.toLowerCase(), entry);
    }
  }

  const ipMap = new Map<string, { ip: string; lastUsed: string; country?: string }>();
  if (ip) {
    ipMap.set(ip, { ip, lastUsed: lastSeenIso, country: countryCode });
  }
  for (const entry of parseIpEntries(rawAllIps, lastSeenIso, countryCode)) {
    if (!ipMap.has(entry.ip)) {
      ipMap.set(entry.ip, entry);
    }
  }

  const finalIp = ip || Array.from(ipMap.keys())[0] || '0.0.0.0';
  if (finalIp && finalIp !== '0.0.0.0' && !ipMap.has(finalIp)) {
    ipMap.set(finalIp, { ip: finalIp, lastUsed: lastSeenIso, country: countryCode });
  }

  const srvId = rawServerId ? String(rawServerId).trim() : defaultServerId;
  const srvName = rawServerName ? String(rawServerName).trim() : defaultServerName;

  const dossier: PlayerDossier = {
    id: `dossier-${guid}`,
    playerGuid: guid,
    steamId: steamId || '',
    currentNickname: nickname,
    allNicknames: Array.from(nicknameMap.values()),
    lastIp: finalIp,
    allIps: Array.from(ipMap.values()),
    country: countryCode,
    firstSeen: firstSeenIso,
    lastSeen: lastSeenIso,
    totalSessions: Math.max(1, Number(rawTotalSessions) || 1),
    totalPlayMinutes: Math.max(0, Number(rawTotalMinutes) || 0),
    kills: Math.max(0, Number(rawKills) || 0),
    deaths: Math.max(0, Number(rawDeaths) || 0),
    score: Number(rawScore) || 0,
    isOnlineNow: false,
    serverId: srvId,
    serverName: srvName,
    serversPlayed:
      srvId || (srvName && srvName !== 'Импорт (.db)')
        ? [{ serverId: srvId || 'imported', serverName: srvName, lastSeen: lastSeenIso }]
        : [],
  };

  let parsedComment: ParsedDbComment | null = null;
  if (rawComment !== undefined && rawComment !== null) {
    const commentStr = String(rawComment).trim();
    if (
      commentStr &&
      commentStr.toLowerCase() !== 'null' &&
      commentStr.toLowerCase() !== 'none' &&
      commentStr !== '-' &&
      commentStr.toLowerCase() !== nickname.toLowerCase()
    ) {
      parsedComment = {
        playerGuid: guid,
        steamId: steamId || '',
        playerName: nickname,
        comment: commentStr,
        category: 'info',
        createdAt: lastSeenIso,
      };
    }
  }

  return { dossier, comment: parsedComment };
}

// ============================================================================
// MERGE / DEDUPLICATE DOSSIERS WITHIN IMPORT BATCH
// ============================================================================

export function mergePlayerDossierRecords(
  existing: PlayerDossier,
  incoming: PlayerDossier
): PlayerDossier {
  const existingTime = new Date(existing.lastSeen || 0).getTime() || 0;
  const incomingTime = new Date(incoming.lastSeen || 0).getTime() || 0;
  const isIncomingNewer = incomingTime >= existingTime;

  const existingFirstTime = new Date(
    existing.firstSeen || existing.lastSeen || Date.now()
  ).getTime();
  const incomingFirstTime = new Date(
    incoming.firstSeen || incoming.lastSeen || Date.now()
  ).getTime();
  const earliestFirstSeen =
    !isNaN(existingFirstTime) && !isNaN(incomingFirstTime)
      ? new Date(Math.min(existingFirstTime, incomingFirstTime)).toISOString()
      : existing.firstSeen || incoming.firstSeen;

  const latestLastSeen =
    !isNaN(existingTime) && !isNaN(incomingTime)
      ? new Date(Math.max(existingTime, incomingTime)).toISOString()
      : incoming.lastSeen || existing.lastSeen;

  const primaryNickname =
    isIncomingNewer &&
    incoming.currentNickname &&
    !incoming.currentNickname.startsWith('Player_')
      ? incoming.currentNickname
      : existing.currentNickname || incoming.currentNickname;

  const nickMap = new Map<string, { name: string; lastUsed: string }>();
  const addNick = (name: string, lastUsed: string) => {
    if (!name) return;
    const key = name.toLowerCase();
    const prev = nickMap.get(key);
    if (!prev || new Date(lastUsed).getTime() > new Date(prev.lastUsed).getTime()) {
      nickMap.set(key, { name, lastUsed });
    }
  };
  addNick(primaryNickname, latestLastSeen);
  addNick(existing.currentNickname, existing.lastSeen || latestLastSeen);
  addNick(incoming.currentNickname, incoming.lastSeen || latestLastSeen);
  (Array.isArray(existing.allNicknames) ? existing.allNicknames : []).forEach(n =>
    addNick(typeof n === 'string' ? n : String(n?.name || ''), (n && typeof n === 'object' && n.lastUsed) || existing.lastSeen)
  );
  (Array.isArray(incoming.allNicknames) ? incoming.allNicknames : []).forEach(n =>
    addNick(typeof n === 'string' ? n : String(n?.name || ''), (n && typeof n === 'object' && n.lastUsed) || incoming.lastSeen)
  );

  const primaryIp =
    isIncomingNewer && incoming.lastIp && incoming.lastIp !== '0.0.0.0'
      ? incoming.lastIp
      : existing.lastIp && existing.lastIp !== '0.0.0.0'
      ? existing.lastIp
      : incoming.lastIp || '0.0.0.0';

  const ipMap = new Map<string, { ip: string; lastUsed: string; country?: string }>();
  const addIp = (ip: string, lastUsed: string, country?: string) => {
    if (!ip || ip === '0.0.0.0') return;
    const prev = ipMap.get(ip);
    if (!prev || new Date(lastUsed).getTime() > new Date(prev.lastUsed).getTime()) {
      ipMap.set(ip, { ip, lastUsed, country: country || prev?.country || 'RU' });
    }
  };
  addIp(primaryIp, latestLastSeen, incoming.country || existing.country);
  addIp(existing.lastIp, existing.lastSeen || latestLastSeen, existing.country);
  addIp(incoming.lastIp, incoming.lastSeen || latestLastSeen, incoming.country);
  (Array.isArray(existing.allIps) ? existing.allIps : []).forEach(i =>
    addIp(typeof i === 'string' ? i : String(i?.ip || ''), (i && typeof i === 'object' && i.lastUsed) || existing.lastSeen, i && typeof i === 'object' ? i.country : undefined)
  );
  (Array.isArray(incoming.allIps) ? incoming.allIps : []).forEach(i =>
    addIp(typeof i === 'string' ? i : String(i?.ip || ''), (i && typeof i === 'object' && i.lastUsed) || incoming.lastSeen, i && typeof i === 'object' ? i.country : undefined)
  );

  const srvMap = new Map<string, { serverId: string; serverName: string; lastSeen: string }>();
  for (const sp of [...(existing.serversPlayed || []), ...(incoming.serversPlayed || [])]) {
    if (!sp || (!sp.serverId && !sp.serverName)) continue;
    const key = sp.serverId || sp.serverName;
    srvMap.set(key, sp);
  }

  return {
    ...existing,
    playerGuid: existing.playerGuid || incoming.playerGuid,
    steamId: existing.steamId || incoming.steamId || '',
    currentNickname: primaryNickname,
    allNicknames: Array.from(nickMap.values()).slice(0, 35),
    lastIp: primaryIp,
    allIps: Array.from(ipMap.values()).slice(0, 35),
    country:
      existing.country && existing.country !== 'RU'
        ? existing.country
        : incoming.country || existing.country || 'RU',
    firstSeen: earliestFirstSeen,
    lastSeen: latestLastSeen,
    totalSessions: Math.max(existing.totalSessions || 1, incoming.totalSessions || 1),
    totalPlayMinutes: Math.max(existing.totalPlayMinutes || 0, incoming.totalPlayMinutes || 0),
    kills: Math.max(existing.kills || 0, incoming.kills || 0),
    deaths: Math.max(existing.deaths || 0, incoming.deaths || 0),
    score: Math.max(existing.score || 0, incoming.score || 0),
    serverId: existing.serverId || incoming.serverId || '',
    serverName: existing.serverName || incoming.serverName || '',
    serversPlayed: Array.from(srvMap.values()),
  };
}

// ============================================================================
// BINARY FALLBACK SCANNER (For WAL / uncheckpointed / raw binary .db files)
// ============================================================================

function scanRawBinaryForPlayers(
  buf: Uint8Array,
  defaultServerId: string,
  defaultServerName: string
): { dossiers: PlayerDossier[]; comments: ParsedDbComment[] } {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const text = decoder.decode(buf);
  const dossiersMap = new Map<string, PlayerDossier>();
  const comments: ParsedDbComment[] = [];

  const guidGlobalRegex = /\b([a-fA-F0-9]{32})\b/g;
  let match: RegExpExecArray | null;

  while ((match = guidGlobalRegex.exec(text)) !== null) {
    const guid = match[1].toLowerCase();
    if (/^0+$/.test(guid) || /^f+$/.test(guid)) continue;

    const start = Math.max(0, match.index - 180);
    const end = Math.min(text.length, match.index + 32 + 220);
    const windowStr = text.slice(start, end);

    const ipMatch = windowStr.match(IPV4_PORT_REGEX);
    const ip = ipMatch ? ipMatch[1] : '0.0.0.0';

    const steamMatch = windowStr.match(STEAM_ID64_REGEX);
    const steamId = steamMatch ? steamMatch[1] : '';

    const segments = windowStr
      .split(/[\x00-\x1f\x7f]+/)
      .map(s => s.trim())
      .filter(s => s.length >= 2 && s.length <= 48);

    let nickname = '';
    for (const seg of segments) {
      if (seg.toLowerCase().includes(guid)) continue;
      if (IPV4_PORT_REGEX.test(seg)) continue;
      if (STEAM_ID64_REGEX.test(seg)) continue;
      if (/^(CREATE|TABLE|INDEX|INSERT|SELECT|PRIMARY|VARCHAR|TEXT|INTEGER|SQLite)/i.test(seg)) {
        continue;
      }
      if (/^\d+$/.test(seg)) continue;
      if (/^\d{4}-\d{2}-\d{2}/.test(seg) || /^\d{1,2}\.\d{1,2}\.\d{4}/.test(seg)) continue;
      if (seg.length === 2 && /^[A-Z]{2}$/.test(seg)) continue;
      if (/^[A-Za-zА-Яа-яЁё0-9_[\]().,\s-]{2,36}$/.test(seg)) {
        nickname = seg;
        break;
      }
    }

    if (!nickname && ip === '0.0.0.0' && !steamId) continue;

    const nowIso = new Date().toISOString();
    const resolvedName = nickname || `Player_${guid.slice(0, 8)}`;
    const candidate: PlayerDossier = {
      id: `dossier-${guid}`,
      playerGuid: guid,
      steamId,
      currentNickname: resolvedName,
      allNicknames: [{ name: resolvedName, lastUsed: nowIso }],
      lastIp: ip,
      allIps: ip !== '0.0.0.0' ? [{ ip, lastUsed: nowIso, country: 'RU' }] : [],
      country: 'RU',
      firstSeen: nowIso,
      lastSeen: nowIso,
      totalSessions: 1,
      totalPlayMinutes: 0,
      kills: 0,
      deaths: 0,
      score: 0,
      isOnlineNow: false,
      serverId: defaultServerId,
      serverName: defaultServerName,
      serversPlayed:
        defaultServerId || (defaultServerName && defaultServerName !== 'Импорт (.db)')
          ? [
              {
                serverId: defaultServerId || 'imported',
                serverName: defaultServerName,
                lastSeen: nowIso,
              },
            ]
          : [],
    };

    const prev = dossiersMap.get(guid);
    dossiersMap.set(guid, prev ? mergePlayerDossierRecords(prev, candidate) : candidate);
  }

  return { dossiers: Array.from(dossiersMap.values()), comments };
}

// ============================================================================
// TEXT PARSERS: JSON, SQL DUMP, CSV / TSV / DART EXPORT, BATTLEYE LOGS
// ============================================================================

function parseCsvLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parseSqlInsertDump(
  sqlText: string,
  defaultServerId: string,
  defaultServerName: string
): { dossiers: PlayerDossier[]; comments: ParsedDbComment[]; totalRows: number; tables: string[] } {
  const dossiersMap = new Map<string, PlayerDossier>();
  const comments: ParsedDbComment[] = [];
  const tablesSet = new Set<string>();
  let totalRows = 0;

  const insertRegex =
    /INSERT\s+(?:OR\s+\w+\s+|IGNORE\s+)?INTO\s+[`"[\]]?([A-Za-z0-9_]+)[`"[\]]?\s*(?:\(([^)]+)\))?\s*VALUES\s*([\s\S]+?);/gi;
  let m: RegExpExecArray | null;

  while ((m = insertRegex.exec(sqlText)) !== null) {
    const tableName = m[1];
    tablesSet.add(tableName);
    const colsRaw = m[2] || '';
    const valuesBlock = m[3] || '';

    const columns = colsRaw
      ? colsRaw.split(',').map(c => c.replace(/[`"'[\]\s]/g, '').toLowerCase())
      : [];

    const tupleRegex = /\(([^()]+)\)/g;
    let tm: RegExpExecArray | null;
    while ((tm = tupleRegex.exec(valuesBlock)) !== null) {
      const tupleStr = tm[1];
      const vals = parseCsvLine(tupleStr, ',').map(v => {
        if (
          (v.startsWith("'") && v.endsWith("'")) ||
          (v.startsWith('"') && v.endsWith('"'))
        ) {
          return v.slice(1, -1).replace(/\\'/g, "'").replace(/\\"/g, '"');
        }
        if (v.toUpperCase() === 'NULL') return null;
        return v;
      });

      const rowObj: Record<string, any> = {};
      if (columns.length > 0) {
        columns.forEach((col, idx) => {
          rowObj[col] = vals[idx];
        });
      } else {
        vals.forEach((v, idx) => {
          rowObj[`col_${idx}`] = v;
        });
      }

      totalRows++;
      const { dossier, comment } = mapRowObjectToDossier(
        rowObj,
        defaultServerId,
        defaultServerName
      );
      if (dossier) {
        const prev = dossiersMap.get(dossier.playerGuid);
        dossiersMap.set(
          dossier.playerGuid,
          prev ? mergePlayerDossierRecords(prev, dossier) : dossier
        );
      }
      if (comment) {
        comments.push(comment);
      }
    }
  }

  return {
    dossiers: Array.from(dossiersMap.values()),
    comments,
    totalRows,
    tables: Array.from(tablesSet),
  };
}

// ============================================================================
// MAIN ENTRY POINT: PARSE ANY .DB / .SQLITE / .CSV / .JSON / .SQL FILE
// ============================================================================

function isNonPlayerLookupTable(tbl: SqliteTableSchema): boolean {
  const lowerName = tbl.name.toLowerCase();
  if (
    lowerName === 'location' ||
    lowerName === 'locations' ||
    lowerName === 'geoip' ||
    lowerName === 'ip2country' ||
    lowerName === 'ip_country' ||
    lowerName === 'ip_blocks' ||
    lowerName === 'countries' ||
    lowerName === 'sqlite_sequence' ||
    lowerName === 'migrations' ||
    lowerName === 'schema_migrations'
  ) {
    return true;
  }
  if (tbl.columns.length > 0) {
    const hasPlayerCol = tbl.columns.some(c =>
      /(guid|uid|steam|name|nick|player|ip|host|address|comment|note|reason)/i.test(c)
    );
    const isRangeTable =
      tbl.columns.includes('start') &&
      tbl.columns.includes('end') &&
      tbl.columns.includes('country') &&
      !tbl.columns.includes('guid') &&
      !tbl.columns.includes('name');
    if (isRangeTable || !hasPlayerCol) {
      return true;
    }
  }
  return false;
}

export async function parsePlayerDatabaseFile(
  file: File,
  options?: {
    serverId?: string;
    serverName?: string;
    onProgress?: (info: { phase: string; rowsProcessed: number; playersFound: number }) => void;
  }
): Promise<PlayerDbImportParseResult> {
  const defaultServerId = options?.serverId || '';
  const defaultServerName = options?.serverName || 'Импорт (.db)';
  const arrayBuffer = await file.arrayBuffer();
  const buf = new Uint8Array(arrayBuffer);
  const warnings: string[] = [];

  // 1. Check SQLite 3 magic header ("SQLite format 3\0")
  const magicHeader = new TextDecoder('ascii').decode(buf.subarray(0, 15));
  if (magicHeader === 'SQLite format 3') {
    const view = new DataView(arrayBuffer);
    let pageSize = view.getUint16(16, false);
    if (pageSize === 1) pageSize = 65536;
    const reservedSpace = buf[20] || 0;
    const usableSize = Math.max(512, pageSize - reservedSpace);

    const encodingCode = view.getUint32(56, false);
    const encodingLabel =
      encodingCode === 2 ? 'utf-16le' : encodingCode === 3 ? 'utf-16be' : 'utf-8';
    const textDecoder = new TextDecoder(encodingLabel, { fatal: false });

    const masterRows = readSqliteTableRows(buf, view, pageSize, usableSize, 1, textDecoder);
    const allTables: SqliteTableSchema[] = [];

    for (const row of masterRows) {
      const type = String(row[0] || '').toLowerCase();
      const name = String(row[1] || row[2] || '').trim();
      const rootPage = Number(row[3]) || 0;
      const sql = String(row[4] || '').trim();

      if (type === 'table' && name && !name.startsWith('sqlite_') && rootPage > 0) {
        const columns = parseCreateTableColumns(sql);
        allTables.push({ name, rootPage, sql, columns });
      }
    }

    // Filter out GeoIP lookup tables like DaRT's `location (start, end, country)` (107,000+ rows)
    const playerTables = allTables.filter(t => !isNonPlayerLookupTable(t));
    const tablesToScan = playerTables.length > 0 ? playerTables : allTables;

    const dossiersMap = new Map<string, PlayerDossier>();
    const comments: ParsedDbComment[] = [];
    let totalRowsParsed = 0;

    for (const tbl of tablesToScan) {
      options?.onProgress?.({
        phase: `Чтение таблицы ${tbl.name}...`,
        rowsProcessed: totalRowsParsed,
        playersFound: dossiersMap.size,
      });

      const tableRows = readSqliteTableRows(
        buf,
        view,
        pageSize,
        usableSize,
        tbl.rootPage,
        textDecoder
      );

      const colsLen = tbl.columns.length;
      for (let rIdx = 0; rIdx < tableRows.length; rIdx++) {
        const rowVals = tableRows[rIdx];
        totalRowsParsed++;

        if (totalRowsParsed % 6000 === 0) {
          options?.onProgress?.({
            phase: `Обработка таблицы ${tbl.name} (${totalRowsParsed.toLocaleString('ru-RU')} строк)...`,
            rowsProcessed: totalRowsParsed,
            playersFound: dossiersMap.size,
          });
          await new Promise(resolve => setTimeout(resolve, 0));
        }

        const rowObj: Record<string, any> = {};
        if (colsLen > 0) {
          for (let c = 0; c < colsLen; c++) {
            rowObj[tbl.columns[c]] = rowVals[c];
          }
        } else {
          for (let c = 0; c < rowVals.length; c++) {
            rowObj[`col_${c}`] = rowVals[c];
          }
        }

        const { dossier, comment } = mapRowObjectToDossier(
          rowObj,
          defaultServerId,
          defaultServerName
        );
        if (dossier) {
          const prev = dossiersMap.get(dossier.playerGuid);
          dossiersMap.set(
            dossier.playerGuid,
            prev ? mergePlayerDossierRecords(prev, dossier) : dossier
          );
        }
        if (comment) {
          comments.push(comment);
        }
      }
    }

    if (dossiersMap.size === 0) {
      const scanned = scanRawBinaryForPlayers(buf, defaultServerId, defaultServerName);
      for (const d of scanned.dossiers) {
        dossiersMap.set(d.playerGuid, d);
      }
      comments.push(...scanned.comments);
      if (scanned.dossiers.length > 0) {
        warnings.push(
          'Использован глубокий бинарный сканер страниц SQLite (найдены записи вне стандартной таблицы).'
        );
      }
    }

    const dossiers = Array.from(dossiersMap.values());
    let withGuid = 0;
    let withIp = 0;
    let withSteamId = 0;
    for (const d of dossiers) {
      if (d.playerGuid.length === 32) withGuid++;
      if (d.lastIp && d.lastIp !== '0.0.0.0') withIp++;
      if (d.steamId) withSteamId++;
    }

    return {
      fileName: file.name,
      fileSize: file.size,
      detectedFormat: 'sqlite3',
      detectedTables: tablesToScan.map(t => `${t.name} (${t.columns.join(', ') || 'авто'})`),
      dossiers,
      comments,
      stats: {
        totalRowsParsed: Math.max(totalRowsParsed, dossiers.length),
        uniquePlayers: dossiers.length,
        withGuid,
        withIp,
        withSteamId,
        withComments: comments.length,
      },
      warnings,
    };
  }

  let text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  if (text.includes('\ufffd')) {
    try {
      const win1251 = new TextDecoder('windows-1251').decode(buf);
      if (!win1251.includes('\ufffd')) {
        text = win1251;
      }
    } catch {
      // keep utf-8
    }
  }

  const trimmed = text.trim();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const rawArray: any[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed.dossiers)
        ? parsed.dossiers
        : Array.isArray(parsed.players)
        ? parsed.players
        : Array.isArray(parsed.data)
        ? parsed.data
        : Array.isArray(parsed.users)
        ? parsed.users
        : [];

      const dossiersMap = new Map<string, PlayerDossier>();
      const comments: ParsedDbComment[] = [];

      for (const item of rawArray) {
        if (!item || typeof item !== 'object') continue;
        const { dossier, comment } = mapRowObjectToDossier(
          item,
          defaultServerId,
          defaultServerName
        );
        if (dossier) {
          const prev = dossiersMap.get(dossier.playerGuid);
          dossiersMap.set(
            dossier.playerGuid,
            prev ? mergePlayerDossierRecords(prev, dossier) : dossier
          );
        }
        if (comment) comments.push(comment);
      }

      const dossiers = Array.from(dossiersMap.values());
      return {
        fileName: file.name,
        fileSize: file.size,
        detectedFormat: 'json',
        detectedTables: ['JSON Array'],
        dossiers,
        comments,
        stats: {
          totalRowsParsed: rawArray.length,
          uniquePlayers: dossiers.length,
          withGuid: dossiers.filter(d => d.playerGuid.length === 32).length,
          withIp: dossiers.filter(d => d.lastIp && d.lastIp !== '0.0.0.0').length,
          withSteamId: dossiers.filter(d => Boolean(d.steamId)).length,
          withComments: comments.length,
        },
        warnings,
      };
    } catch {
      // fallback
    }
  }

  if (/INSERT\s+(?:OR\s+\w+\s+|IGNORE\s+)?INTO\s+/i.test(trimmed)) {
    const sqlRes = parseSqlInsertDump(trimmed, defaultServerId, defaultServerName);
    if (sqlRes.dossiers.length > 0) {
      return {
        fileName: file.name,
        fileSize: file.size,
        detectedFormat: 'sql',
        detectedTables: sqlRes.tables,
        dossiers: sqlRes.dossiers,
        comments: sqlRes.comments,
        stats: {
          totalRowsParsed: sqlRes.totalRows,
          uniquePlayers: sqlRes.dossiers.length,
          withGuid: sqlRes.dossiers.filter(d => d.playerGuid.length === 32).length,
          withIp: sqlRes.dossiers.filter(d => d.lastIp && d.lastIp !== '0.0.0.0').length,
          withSteamId: sqlRes.dossiers.filter(d => Boolean(d.steamId)).length,
          withComments: sqlRes.comments.length,
        },
        warnings,
      };
    }
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('#') && !l.startsWith('//'));

  if (lines.length > 0) {
    const dossiersMap = new Map<string, PlayerDossier>();
    const comments: ParsedDbComment[] = [];
    let isBattlEyeLog = false;

    const firstLine = lines[0];
    const delimiters = ['\t', ';', ',', '|'];
    let bestDelim = ',';
    let bestCount = 0;
    for (const d of delimiters) {
      const cnt = firstLine.split(d).length - 1;
      if (cnt > bestCount) {
        bestCount = cnt;
        bestDelim = d;
      }
    }

    let headers: string[] = [];
    let startRowIdx = 0;
    if (bestCount >= 1) {
      const candidateHeaders = parseCsvLine(firstLine, bestDelim).map(h =>
        h.replace(/^["']|["']$/g, '').trim().toLowerCase()
      );
      const hasHeaderKeywords = candidateHeaders.some(h =>
        /^(id|name|nickname|player|guid|ip|country|lastseen|last_seen|comment|steam)/i.test(h)
      );
      if (hasHeaderKeywords) {
        headers = candidateHeaders;
        startRowIdx = 1;
      }
    }

    let parsedRows = 0;
    for (let i = startRowIdx; i < lines.length; i++) {
      const line = lines[i];

      const beMatch =
        line.match(
          /Player\s+#\d+\s+(.+?)\s+\((\d+\.\d+\.\d+\.\d+)(?::\d+)?\).*?([a-fA-F0-9]{32})/i
        ) ||
        line.match(/Verified\s+GUID\s+\(([a-fA-F0-9]{32})\)\s+of\s+player\s+#\d+\s+(.+)/i);

      if (beMatch) {
        isBattlEyeLog = true;
        parsedRows++;
        const isFirstPattern = IPV4_PORT_REGEX.test(beMatch[2]);
        const name = isFirstPattern ? beMatch[1].trim() : beMatch[2].trim();
        const ip = isFirstPattern ? cleanIpAddress(beMatch[2]) : cleanIpAddress(line);
        const guid = (isFirstPattern ? beMatch[3] : beMatch[1]).toLowerCase();

        const { dossier } = mapRowObjectToDossier(
          { guid, name, ip },
          defaultServerId,
          defaultServerName
        );
        if (dossier) {
          const prev = dossiersMap.get(dossier.playerGuid);
          dossiersMap.set(
            dossier.playerGuid,
            prev ? mergePlayerDossierRecords(prev, dossier) : dossier
          );
        }
        continue;
      }

      if (bestCount >= 1) {
        const cols = parseCsvLine(line, bestDelim);
        const rowObj: Record<string, any> = {};
        if (headers.length > 0) {
          headers.forEach((h, idx) => {
            rowObj[h] = cols[idx];
          });
        } else {
          cols.forEach((c, idx) => {
            rowObj[`col_${idx}`] = c;
          });
        }
        parsedRows++;
        const { dossier, comment } = mapRowObjectToDossier(
          rowObj,
          defaultServerId,
          defaultServerName
        );
        if (dossier) {
          const prev = dossiersMap.get(dossier.playerGuid);
          dossiersMap.set(
            dossier.playerGuid,
            prev ? mergePlayerDossierRecords(prev, dossier) : dossier
          );
        }
        if (comment) comments.push(comment);
      }
    }

    if (dossiersMap.size > 0) {
      const dossiers = Array.from(dossiersMap.values());
      return {
        fileName: file.name,
        fileSize: file.size,
        detectedFormat: isBattlEyeLog ? 'battleye_log' : 'csv',
        detectedTables: [
          headers.length > 0 ? `CSV (${headers.join(', ')})` : 'Текстовая таблица / лог',
        ],
        dossiers,
        comments,
        stats: {
          totalRowsParsed: parsedRows,
          uniquePlayers: dossiers.length,
          withGuid: dossiers.filter(d => d.playerGuid.length === 32).length,
          withIp: dossiers.filter(d => d.lastIp && d.lastIp !== '0.0.0.0').length,
          withSteamId: dossiers.filter(d => Boolean(d.steamId)).length,
          withComments: comments.length,
        },
        warnings,
      };
    }
  }

  const binaryFallback = scanRawBinaryForPlayers(buf, defaultServerId, defaultServerName);
  return {
    fileName: file.name,
    fileSize: file.size,
    detectedFormat: 'binary_scan',
    detectedTables: ['Бинарное сканирование (.db)'],
    dossiers: binaryFallback.dossiers,
    comments: binaryFallback.comments,
    stats: {
      totalRowsParsed: binaryFallback.dossiers.length,
      uniquePlayers: binaryFallback.dossiers.length,
      withGuid: binaryFallback.dossiers.filter(d => d.playerGuid.length === 32).length,
      withIp: binaryFallback.dossiers.filter(d => d.lastIp && d.lastIp !== '0.0.0.0').length,
      withSteamId: binaryFallback.dossiers.filter(d => Boolean(d.steamId)).length,
      withComments: binaryFallback.comments.length,
    },
    warnings:
      binaryFallback.dossiers.length === 0
        ? ['В выбранном файле не обнаружено записей игроков (GUID / IP / Никнеймов).']
        : warnings,
  };
}
