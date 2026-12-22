import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { readEncryptedLocalStorage, writeEncryptedLocalStorage, decryptServerSecret } from '../services/armaDb';
import { buildClientServerApiUrl as buildServerUrl, getActiveAdminAuthHeaders } from '../services/clientServerConfig';

export const COUNTRY_NAMES_RU: Record<string, string> = {
  RU: 'Россия',
  BY: 'Беларусь',
  KZ: 'Казахстан',
  UA: 'Украина',
  UZ: 'Узбекистан',
  KG: 'Кыргызстан',
  TJ: 'Таджикистан',
  AM: 'Армения',
  AZ: 'Азербайджан',
  GE: 'Грузия',
  MD: 'Молдова',
  TM: 'Туркменистан',
  TR: 'Турция',
  CY: 'Кипр',
  DE: 'Германия',
  FR: 'Франция',
  GB: 'Великобритания',
  UK: 'Великобритания',
  US: 'США',
  CA: 'Канада',
  PL: 'Польша',
  FI: 'Финляндия',
  SE: 'Швеция',
  NO: 'Норвегия',
  DK: 'Дания',
  IS: 'Исландия',
  NL: 'Нидерланды',
  BE: 'Бельгия',
  LU: 'Люксембург',
  IT: 'Италия',
  ES: 'Испания',
  PT: 'Португалия',
  GR: 'Греция',
  IE: 'Ирландия',
  AT: 'Австрия',
  CH: 'Швейцария',
  CZ: 'Чехия',
  SK: 'Словакия',
  HU: 'Венгрия',
  RO: 'Румыния',
  BG: 'Болгария',
  RS: 'Сербия',
  HR: 'Хорватия',
  SI: 'Словения',
  BA: 'Босния и Герцеговина',
  ME: 'Черногория',
  MK: 'Северная Македония',
  AL: 'Албания',
  EE: 'Эстония',
  LV: 'Латвия',
  LT: 'Литва',
  CN: 'Китай',
  JP: 'Япония',
  KR: 'Южная Корея',
  IN: 'Индия',
  IL: 'Израиль',
  IR: 'Иран',
  IQ: 'Ирак',
  SA: 'Саудовская Аравия',
  AE: 'ОАЭ',
  EG: 'Египет',
  AU: 'Австралия',
  NZ: 'Новая Зеландия',
  BR: 'Бразилия',
  AR: 'Аргентина',
  CL: 'Чили',
  CO: 'Колумбия',
  MX: 'Мексика',
  PE: 'Перу',
  ZA: 'ЮАР',
  MA: 'Марокко',
  TH: 'Таиланд',
  VN: 'Вьетнам',
  ID: 'Индонезия',
  MY: 'Малайзия',
  SG: 'Сингапур',
  PH: 'Филиппины',
  MN: 'Монголия',
  LAN: 'Локальная сеть (LAN)',
  LOCAL: 'Локальный сервер',
};

export interface AccurateGeoCacheEntry {
  code: string;
  name?: string;
  city?: string;
  region?: string;
  isp?: string;
  updatedAt: number;
}

const ACCURATE_GEO_CACHE_KEY = 'arma_accurate_geoip_cache_v6';
const ACCURATE_GEO_CACHE: Record<string, AccurateGeoCacheEntry> = {};
const GEO_IP_CACHE: Record<string, string> = {};
const geoUpdateListeners = new Set<(ip: string, country: string, info?: AccurateGeoCacheEntry) => void>();

// Load client-side persistent cache from LocalStorage on bootstrap
try {
  const raw = readEncryptedLocalStorage(ACCURATE_GEO_CACHE_KEY);
  if (raw) {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        if (!v) continue;
        const code = typeof v === 'string' ? v.toUpperCase() : String((v as any).code || '').toUpperCase();
        if (code && code !== 'UNKNOWN' && (COUNTRY_NAMES_RU[code] || code.length === 2)) {
          const entry: AccurateGeoCacheEntry =
            typeof v === 'string'
              ? { code, updatedAt: Date.now() }
              : {
                  code,
                  name: (v as any).name || COUNTRY_NAMES_RU[code] || '',
                  city: (v as any).city || '',
                  region: (v as any).region || '',
                  isp: (v as any).isp || '',
                  updatedAt: (v as any).updatedAt || Date.now(),
                };
          ACCURATE_GEO_CACHE[k] = entry;
          GEO_IP_CACHE[k] = code;
        }
      }
    }
  }
} catch {
  // ignore storage errors
}

let saveDebounceTimer: any = null;
function scheduleSaveGeoCache() {
  if (saveDebounceTimer) return;
  saveDebounceTimer = setTimeout(() => {
    saveDebounceTimer = null;
    try {
      writeEncryptedLocalStorage(ACCURATE_GEO_CACHE_KEY, JSON.stringify(ACCURATE_GEO_CACHE));
    } catch {
      // ignore
    }
  }, 400);
}

export function getGeoIpCacheSnapshot(): Record<string, string> {
  return { ...GEO_IP_CACHE };
}

export function getAccurateGeoIpCacheSnapshot(): Record<string, AccurateGeoCacheEntry> {
  return { ...ACCURATE_GEO_CACHE };
}

export function syncGeoIpCacheFromRemote(remoteMap: Record<string, string> | null | undefined): void {
  if (!remoteMap || typeof remoteMap !== 'object') return;
  let changed = false;
  for (const [ip, codeRaw] of Object.entries(remoteMap)) {
    const cleanIp = sanitizeIpForGeo(ip);
    const code = String(codeRaw || '').trim().toUpperCase();
    if (!cleanIp || !code || code === 'UNKNOWN') continue;
    if (GEO_IP_CACHE[cleanIp] !== code) {
      GEO_IP_CACHE[cleanIp] = code;
      ACCURATE_GEO_CACHE[cleanIp] = {
        code,
        name: COUNTRY_NAMES_RU[code] || '',
        updatedAt: Date.now(),
      };
      changed = true;
      geoUpdateListeners.forEach(cb => {
        try {
          cb(cleanIp, code, ACCURATE_GEO_CACHE[cleanIp]);
        } catch {}
      });
    }
  }
  if (changed) {
    scheduleSaveGeoCache();
  }
}

export function subscribeGeoIpUpdates(cb: (ip: string, country: string, info?: AccurateGeoCacheEntry) => void): () => void {
  geoUpdateListeners.add(cb);
  return () => {
    geoUpdateListeners.delete(cb);
  };
}

export function sanitizeIpForGeo(rawIp?: string): string {
  if (!rawIp) return '';
  let clean = String(rawIp).trim();
  if (clean.startsWith('ENCv2:') || clean.startsWith('ENCv1:') || clean.startsWith('ENCc1:')) {
    clean = decryptServerSecret(clean);
  }
  clean = clean.replace(/^::ffff:/i, '').split(':')[0].trim();
  return clean;
}

/**
 * Deterministic programmatic IPv4-to-Country fallback for offline preview.
 * Used ONLY as temporary fallback while accurate network GeoIP query is resolving.
 */
export function detectCountryProgrammatically(rawIp?: string): string {
  const clean = sanitizeIpForGeo(rawIp);
  if (!clean || clean === '0.0.0.0' || clean === 'Reforger RCON' || clean === 'Скрыт (A2S)') {
    return 'RU';
  }
  if (clean === '127.0.0.1' || clean === 'localhost' || clean === '::1') {
    return 'LOCAL';
  }

  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (!m) return 'RU';

  const o1 = Number(m[1]);
  const o2 = Number(m[2]);
  const o3 = Number(m[3]);

  // Private LAN ranges (RFC 1918)
  if (
    o1 === 10 ||
    (o1 === 192 && o2 === 168) ||
    (o1 === 172 && o2 >= 16 && o2 <= 31) ||
    (o1 === 169 && o2 === 254)
  ) {
    return 'LAN';
  }

  // Common country blocks
  if (
    (o1 === 37 && (o2 === 17 || o2 === 44 || o2 === 45 || o2 === 212 || o2 === 213 || o2 === 214 || o2 === 215)) ||
    (o1 === 46 && (o2 === 53 || o2 === 56 || o2 === 216)) ||
    (o1 === 82 && o2 === 209) ||
    (o1 === 93 && (o2 === 84 || o2 === 85 || o2 === 125)) ||
    (o1 === 178 && ((o2 >= 120 && o2 <= 127) || o2 === 172))
  ) {
    return 'BY';
  }

  if (
    (o1 === 2 && (o2 >= 72 && o2 <= 79)) ||
    (o1 === 37 && (o2 === 99 || o2 === 150 || o2 === 151)) ||
    (o1 === 77 && o2 === 240) ||
    (o1 === 79 && o2 === 142) ||
    (o1 === 82 && o2 === 200) ||
    (o1 === 95 && (o2 >= 56 && o2 <= 59)) ||
    (o1 === 178 && (o2 >= 88 && o2 <= 91))
  ) {
    return 'KZ';
  }

  if (
    (o1 === 31 && (o2 === 42 || o2 === 43 || o2 === 128 || o2 === 131)) ||
    (o1 === 37 && (o2 >= 52 && o2 <= 57)) ||
    (o1 === 46 && (o2 >= 98 && o2 <= 99)) ||
    (o1 === 77 && (o2 === 47 || o2 === 52 || o2 === 87 || o2 === 90 || o2 === 93)) ||
    (o1 === 91 && (o2 >= 192 && o2 <= 203)) ||
    (o1 === 93 && (o2 >= 72 && o2 <= 79)) ||
    (o1 === 178 && (o2 >= 92 && o2 <= 95))
  ) {
    return 'UA';
  }

  if (
    o1 === 3 || o1 === 4 || o1 === 8 || o1 === 12 || o1 === 13 || o1 === 15 || o1 === 16 ||
    o1 === 20 || o1 === 23 || o1 === 24 || o1 === 34 || o1 === 35 || o1 === 44 || o1 === 50 || o1 === 52 ||
    o1 === 54 || o1 === 63 || o1 === 64 || o1 === 66 || o1 === 67 || o1 === 68 || o1 === 69 ||
    o1 === 70 || o1 === 71 || o1 === 72 || o1 === 73 || o1 === 74 || o1 === 75 || o1 === 76 ||
    o1 === 96 || o1 === 97 || o1 === 98 || o1 === 99 || o1 === 104 || o1 === 107 || o1 === 108 ||
    o1 === 173 || o1 === 174 || o1 === 184 || o1 === 198 || o1 === 199 || o1 === 204 || o1 === 208 || o1 === 209
  ) {
    if ((o1 === 24 || o1 === 70 || o1 === 99) && o2 >= 200 && o3 >= 128) return 'CA';
    return 'US';
  }

  if (
    (o1 === 185 && o2 === 220) || (o1 === 138 && o2 === 201) || (o1 === 144 && o2 === 76) ||
    (o1 === 78 && (o2 >= 46 && o2 <= 47)) || (o1 === 88 && (o2 === 99 || o2 === 198))
  ) {
    return 'DE';
  }

  if ((o1 === 51 && (o2 === 38 || o2 === 68 || o2 === 75 || o2 === 83 || o2 === 91)) || (o1 === 90 && o2 <= 127)) {
    return 'FR';
  }

  if ((o1 === 159 && o2 === 146) || (o1 === 78 && (o2 >= 160 && o2 <= 191)) || (o1 === 88 && (o2 >= 224 && o2 <= 255))) {
    return 'TR';
  }

  return 'RU';
}

/**
 * Synchronous resolution: checks accurate cache first, then prop code, then programmatic heuristic.
 * Note: Never permanently writes heuristic guesses into cache.
 */
export function resolveCountryCode(ip?: string, existingCode?: string): string {
  const cleanIp = sanitizeIpForGeo(ip);
  const cleanCode = (existingCode || '').trim().toUpperCase();

  // 1. Checked in accurate cache
  if (cleanIp && GEO_IP_CACHE[cleanIp]) {
    return GEO_IP_CACHE[cleanIp];
  }

  // 2. Prop code if valid
  if (cleanCode && cleanCode !== 'UNKNOWN' && cleanCode !== 'RU' && (COUNTRY_NAMES_RU[cleanCode] || cleanCode.length === 2)) {
    return cleanCode;
  }

  // 3. Programmatic heuristic for cleanIp
  if (cleanIp && cleanIp !== '0.0.0.0') {
    const prog = detectCountryProgrammatically(cleanIp);
    if (prog && prog !== 'UNKNOWN') {
      return prog;
    }
  }

  if (cleanCode && cleanCode !== 'UNKNOWN' && (COUNTRY_NAMES_RU[cleanCode] || cleanCode.length === 2)) {
    return cleanCode;
  }

  return 'RU';
}

// =========================================================================
// ACCURATE BATCHED & CACHED GEO-IP QUERY ENGINE
// =========================================================================
const pendingCallbacks = new Map<string, ((code: string, info?: AccurateGeoCacheEntry) => void)[]>();
const pendingBatchIps = new Set<string>();
let batchDispatchTimer: any = null;

function executeBatchGeoIp() {
  batchDispatchTimer = null;
  const ipsToFetch = Array.from(pendingBatchIps);
  pendingBatchIps.clear();

  if (ipsToFetch.length === 0) return;

  // Query server-side proxy /api/geoip/batch (using buildServerUrl for remote thin clients)
  fetch(buildServerUrl('/api/geoip/batch'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...getActiveAdminAuthHeaders() },
    body: JSON.stringify({ ips: ipsToFetch }),
  })
    .then(r => (r.ok ? r.json() : null))
    .then(data => {
      const results: Record<
        string,
        { countryCode: string; countryName?: string; city?: string; region?: string; isp?: string }
      > = data && data.success && data.results ? data.results : {};

      const unresolvedIps: string[] = [];

      for (const ip of ipsToFetch) {
        const item = results[ip];
        if (item && item.countryCode && item.countryCode.length === 2 && item.city) {
          const code = item.countryCode.toUpperCase();
          const entry: AccurateGeoCacheEntry = {
            code,
            name: item.countryName || COUNTRY_NAMES_RU[code] || '',
            city: item.city || '',
            region: item.region || '',
            isp: item.isp || '',
            updatedAt: Date.now(),
          };
          ACCURATE_GEO_CACHE[ip] = entry;
          GEO_IP_CACHE[ip] = code;

          const cbs = pendingCallbacks.get(ip) || [];
          pendingCallbacks.delete(ip);
          cbs.forEach(cb => {
            try {
              cb(code, entry);
            } catch {}
          });

          geoUpdateListeners.forEach(listener => {
            try {
              listener(ip, code, entry);
            } catch {}
          });
        } else {
          if (item && item.countryCode && item.countryCode.length === 2) {
            GEO_IP_CACHE[ip] = item.countryCode.toUpperCase();
          }
          unresolvedIps.push(ip);
        }
      }

      scheduleSaveGeoCache();

      // If any IPs failed or lacked city on server proxy, resolve city directly in client
      if (unresolvedIps.length > 0) {
        unresolvedIps.forEach(ip => fallbackDirectClientGeoIp(ip));
      }
    })
    .catch(() => {
      // Server proxy completely unavailable -> fallback directly in client for all
      ipsToFetch.forEach(ip => fallbackDirectClientGeoIp(ip));
    });
}

function fallbackDirectClientGeoIp(cleanIp: string) {
  // Provider 1: ipwho.is with Russian localization (returns city, region, country, isp over HTTPS)
  fetch(`https://ipwho.is/${encodeURIComponent(cleanIp)}?lang=ru`)
    .then(r => (r.ok ? r.json() : null))
    .then(data => {
      if (data && data.success !== false && typeof data.country_code === 'string' && data.city) {
        const code = data.country_code.toUpperCase();
        const isp = (data.connection && (data.connection.isp || data.connection.org)) || '';
        applyResolvedGeo(
          cleanIp,
          code,
          data.country || COUNTRY_NAMES_RU[code] || '',
          data.city || '',
          data.region || '',
          isp
        );
      } else {
        // Provider 2: ip-api.com with Russian localization (returns city, regionName, country, isp)
        return fetch(
          `http://ip-api.com/json/${encodeURIComponent(cleanIp)}?lang=ru&fields=status,countryCode,country,regionName,city,isp,org`
        )
          .then(r2 => (r2.ok ? r2.json() : null))
          .then(data2 => {
            if (data2 && data2.status === 'success' && typeof data2.countryCode === 'string') {
              const code = data2.countryCode.toUpperCase();
              applyResolvedGeo(
                cleanIp,
                code,
                data2.country || COUNTRY_NAMES_RU[code] || '',
                data2.city || (data && data.city) || '',
                data2.regionName || (data && data.region) || '',
                data2.isp || data2.org || ''
              );
            } else if (data && data.success !== false && typeof data.country_code === 'string') {
              const code = data.country_code.toUpperCase();
              applyResolvedGeo(
                cleanIp,
                code,
                data.country || COUNTRY_NAMES_RU[code] || '',
                data.city || '',
                data.region || ''
              );
            } else {
              // Provider 3: api.country.is fallback
              return fetch(`https://api.country.is/${encodeURIComponent(cleanIp)}`)
                .then(r3 => (r3.ok ? r3.json() : null))
                .then(data3 => {
                  if (data3 && typeof data3.country === 'string' && data3.country.length === 2) {
                    const code = data3.country.toUpperCase();
                    applyResolvedGeo(cleanIp, code, COUNTRY_NAMES_RU[code] || '');
                  } else {
                    pendingCallbacks.delete(cleanIp);
                  }
                });
            }
          });
      }
    })
    .catch(() => {
      pendingCallbacks.delete(cleanIp);
    });
}

function applyResolvedGeo(
  cleanIp: string,
  code: string,
  countryName?: string,
  city?: string,
  region?: string,
  isp?: string
) {
  const existing = ACCURATE_GEO_CACHE[cleanIp];
  const entry: AccurateGeoCacheEntry = {
    code,
    name: countryName || existing?.name || COUNTRY_NAMES_RU[code] || '',
    city: city || existing?.city || '',
    region: region || existing?.region || '',
    isp: isp || existing?.isp || '',
    updatedAt: Date.now(),
  };
  ACCURATE_GEO_CACHE[cleanIp] = entry;
  GEO_IP_CACHE[cleanIp] = code;
  scheduleSaveGeoCache();

  const cbs = pendingCallbacks.get(cleanIp) || [];
  pendingCallbacks.delete(cleanIp);
  cbs.forEach(cb => {
    try {
      cb(code, entry);
    } catch {}
  });

  geoUpdateListeners.forEach(listener => {
    try {
      listener(cleanIp, code, entry);
    } catch {}
  });
}

export function queryGeoIpAsync(ip: string, cb: (code: string, info?: AccurateGeoCacheEntry) => void) {
  const cleanIp = sanitizeIpForGeo(ip);
  if (!cleanIp || cleanIp === '0.0.0.0') return;

  // If already in accurate cache AND has city resolved, notify immediately and skip network
  if (ACCURATE_GEO_CACHE[cleanIp] && ACCURATE_GEO_CACHE[cleanIp].city) {
    cb(ACCURATE_GEO_CACHE[cleanIp].code, ACCURATE_GEO_CACHE[cleanIp]);
    return;
  }

  // If in cache without city, notify current code immediately, then enrich city in background
  if (ACCURATE_GEO_CACHE[cleanIp]) {
    cb(ACCURATE_GEO_CACHE[cleanIp].code, ACCURATE_GEO_CACHE[cleanIp]);
  }

  // Handle local / LAN
  if (cleanIp === '127.0.0.1' || cleanIp === 'localhost' || cleanIp === '::1') {
    applyResolvedGeo(cleanIp, 'LOCAL', 'Локальный сервер', 'Локальный узел');
    return;
  }
  const parts = cleanIp.split('.').map(Number);
  if (
    parts.length === 4 &&
    (parts[0] === 10 ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 169 && parts[1] === 254))
  ) {
    applyResolvedGeo(cleanIp, 'LAN', 'Локальная сеть (LAN)', 'Внутренняя сеть');
    return;
  }

  // Register callback
  if (!pendingCallbacks.has(cleanIp)) {
    pendingCallbacks.set(cleanIp, []);
  }
  pendingCallbacks.get(cleanIp)!.push(cb);

  // Queue for batched dispatch
  pendingBatchIps.add(cleanIp);
  if (!batchDispatchTimer) {
    batchDispatchTimer = setTimeout(executeBatchGeoIp, 35);
  }
}

export function getCountryNameRu(code?: string): string {
  const clean = (code || 'RU').trim().toUpperCase();
  return COUNTRY_NAMES_RU[clean] || `Страна (${clean})`;
}

export function getCountryFlagEmoji(code?: string): string {
  const clean = (code || 'RU').trim().toUpperCase();
  if (clean === 'LAN' || clean === 'LOCAL') return '🏠';
  if (clean.length !== 2) return '🏳️';
  const codePoints = clean
    .split('')
    .map(char => 127397 + char.charCodeAt(0));
  return String.fromCodePoint(...codePoints);
}

/**
 * 100% Built-in Vector SVG Flags with rich color fidelity.
 * Never relies on external CDNs or missing images.
 */
function renderVectorFlag(code: string): React.ReactNode {
  switch (code) {
    case 'RU':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#ffffff" />
          <rect width="9" height="2" y="2" fill="#0039a6" />
          <rect width="9" height="2" y="4" fill="#d52b1e" />
        </svg>
      );
    case 'BY':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="4" y="0" fill="#c8313e" />
          <rect width="9" height="2" y="4" fill="#4aa657" />
          <rect width="1.5" height="6" x="0" fill="#ffffff" />
          <path d="M0.75,0 L1.3,1 L0.75,2 L0.2,1 Z M0.75,2 L1.3,3 L0.75,4 L0.2,3 Z M0.75,4 L1.3,5 L0.75,6 L0.2,5 Z" fill="#c8313e" />
        </svg>
      );
    case 'KZ':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#00afca" />
          <circle cx="4.8" cy="3" r="1.35" fill="#fec50c" />
          <rect width="0.9" height="5.2" x="0.5" y="0.4" fill="#fec50c" rx="0.2" />
        </svg>
      );
    case 'TR':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#e30a17" />
          <circle cx="3.8" cy="3" r="1.4" fill="#ffffff" />
          <circle cx="4.15" cy="3" r="1.1" fill="#e30a17" />
          <polygon points="5.4,3 6.2,2.5 5.9,3.4 6.5,2.7 6.5,3.3" fill="#ffffff" />
        </svg>
      );
    case 'CY':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#ffffff" />
          <path d="M2.5,2.8 L6.2,1.8 L6.8,3.2 L4.2,4.2 Z" fill="#d47600" />
          <path d="M3.2,4.8 Q4.5,4.3 5.8,4.8" stroke="#4a7729" strokeWidth="0.5" fill="none" />
        </svg>
      );
    case 'UA':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="3" y="0" fill="#0057b7" />
          <rect width="9" height="3" y="3" fill="#ffd700" />
        </svg>
      );
    case 'UZ':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="1.9" y="0" fill="#0099b5" />
          <rect width="9" height="0.2" y="1.9" fill="#ce1126" />
          <rect width="9" height="1.8" y="2.1" fill="#ffffff" />
          <rect width="9" height="0.2" y="3.9" fill="#ce1126" />
          <rect width="9" height="1.9" y="4.1" fill="#1eb53a" />
        </svg>
      );
    case 'KG':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#e8112d" />
          <circle cx="4.5" cy="3" r="1.5" fill="#ffef00" />
          <circle cx="4.5" cy="3" r="0.9" fill="#e8112d" />
        </svg>
      );
    case 'TJ':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="1.7" y="0" fill="#cc0000" />
          <rect width="9" height="2.6" y="1.7" fill="#ffffff" />
          <rect width="9" height="1.7" y="4.3" fill="#006600" />
          <circle cx="4.5" cy="3" r="0.6" fill="#f8c300" />
        </svg>
      );
    case 'AM':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#d90012" />
          <rect width="9" height="2" y="2" fill="#0033a0" />
          <rect width="9" height="2" y="4" fill="#f2a800" />
        </svg>
      );
    case 'AZ':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#00b5e2" />
          <rect width="9" height="2" y="2" fill="#ef3340" />
          <rect width="9" height="2" y="4" fill="#509e2f" />
          <circle cx="4.5" cy="3" r="0.7" fill="#ffffff" />
        </svg>
      );
    case 'GE':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#ffffff" />
          <rect width="9" height="1.2" y="2.4" fill="#ff0000" />
          <rect width="1.2" height="6" x="3.9" fill="#ff0000" />
        </svg>
      );
    case 'MD':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="3" height="6" x="0" fill="#0046ae" />
          <rect width="3" height="6" x="3" fill="#ffd200" />
          <rect width="3" height="6" x="6" fill="#cc092f" />
          <rect width="1.2" height="1.6" x="3.9" y="2.2" fill="#a5682a" />
        </svg>
      );
    case 'TM':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#00843d" />
          <rect width="1.4" height="6" x="1.2" fill="#d22630" />
          <circle cx="4.2" cy="1.8" r="0.6" fill="#ffffff" />
        </svg>
      );
    case 'DE':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#000000" />
          <rect width="9" height="2" y="2" fill="#dd0000" />
          <rect width="9" height="2" y="4" fill="#ffce00" />
        </svg>
      );
    case 'FR':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="3" height="6" x="0" fill="#002395" />
          <rect width="3" height="6" x="3" fill="#ffffff" />
          <rect width="3" height="6" x="6" fill="#ed2939" />
        </svg>
      );
    case 'PL':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="3" y="0" fill="#ffffff" />
          <rect width="9" height="3" y="3" fill="#dc143c" />
        </svg>
      );
    case 'NL':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#ae1c28" />
          <rect width="9" height="2" y="2" fill="#ffffff" />
          <rect width="9" height="2" y="4" fill="#21468b" />
        </svg>
      );
    case 'FI':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#ffffff" />
          <rect width="9" height="1.5" y="2.25" fill="#003580" />
          <rect width="1.5" height="6" x="2.5" fill="#003580" />
        </svg>
      );
    case 'SE':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#006aa7" />
          <rect width="9" height="1.3" y="2.35" fill="#fecc02" />
          <rect width="1.3" height="6" x="2.6" fill="#fecc02" />
        </svg>
      );
    case 'NO':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#ba0c2f" />
          <rect width="9" height="1.6" y="2.2" fill="#ffffff" />
          <rect width="1.6" height="6" x="2.4" fill="#ffffff" />
          <rect width="9" height="0.9" y="2.55" fill="#00205b" />
          <rect width="0.9" height="6" x="2.75" fill="#00205b" />
        </svg>
      );
    case 'DK':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#c8102e" />
          <rect width="9" height="1.1" y="2.45" fill="#ffffff" />
          <rect width="1.1" height="6" x="2.6" fill="#ffffff" />
        </svg>
      );
    case 'IT':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="3" height="6" x="0" fill="#009246" />
          <rect width="3" height="6" x="3" fill="#ffffff" />
          <rect width="3" height="6" x="6" fill="#ce2b37" />
        </svg>
      );
    case 'ES':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="1.5" y="0" fill="#aa151b" />
          <rect width="9" height="3" y="1.5" fill="#f1bf00" />
          <rect width="9" height="1.5" y="4.5" fill="#aa151b" />
        </svg>
      );
    case 'PT':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="3.6" height="6" x="0" fill="#046a38" />
          <rect width="5.4" height="6" x="3.6" fill="#da291c" />
          <circle cx="3.6" cy="3" r="1.1" fill="#fed100" />
        </svg>
      );
    case 'GR':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#0d5eaf" />
          <rect width="9" height="0.67" y="0.67" fill="#ffffff" />
          <rect width="9" height="0.67" y="2" fill="#ffffff" />
          <rect width="9" height="0.67" y="3.33" fill="#ffffff" />
          <rect width="9" height="0.67" y="4.67" fill="#ffffff" />
          <rect width="3.6" height="3.33" fill="#0d5eaf" />
          <rect width="3.6" height="0.67" y="1.33" fill="#ffffff" />
          <rect width="0.67" height="3.33" x="1.46" fill="#ffffff" />
        </svg>
      );
    case 'EE':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#0072ce" />
          <rect width="9" height="2" y="2" fill="#000000" />
          <rect width="9" height="2" y="4" fill="#ffffff" />
        </svg>
      );
    case 'LV':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#9e3039" />
          <rect width="9" height="1.2" y="2.4" fill="#ffffff" />
        </svg>
      );
    case 'LT':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#fdb913" />
          <rect width="9" height="2" y="2" fill="#006a44" />
          <rect width="9" height="2" y="4" fill="#c1272d" />
        </svg>
      );
    case 'CZ':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="3" y="0" fill="#ffffff" />
          <rect width="9" height="3" y="3" fill="#d7141a" />
          <polygon points="0,0 4.5,3 0,6" fill="#11457e" />
        </svg>
      );
    case 'SK':
    case 'RS':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill={code === 'RS' ? '#c6363c' : '#ffffff'} />
          <rect width="9" height="2" y="2" fill="#0c4076" />
          <rect width="9" height="2" y="4" fill={code === 'RS' ? '#ffffff' : '#ee1c25'} />
        </svg>
      );
    case 'HR':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#ff0000" />
          <rect width="9" height="2" y="2" fill="#ffffff" />
          <rect width="9" height="2" y="4" fill="#0000ff" />
          <rect width="1.2" height="1.5" x="3.9" y="1.2" fill="#c00" />
        </svg>
      );
    case 'SI':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#ffffff" />
          <rect width="9" height="2" y="2" fill="#0000ff" />
          <rect width="9" height="2" y="4" fill="#ff0000" />
        </svg>
      );
    case 'BG':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#ffffff" />
          <rect width="9" height="2" y="2" fill="#00966e" />
          <rect width="9" height="2" y="4" fill="#d62612" />
        </svg>
      );
    case 'RO':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="3" height="6" x="0" fill="#002b7f" />
          <rect width="3" height="6" x="3" fill="#fcd116" />
          <rect width="3" height="6" x="6" fill="#ce1126" />
        </svg>
      );
    case 'HU':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#ce2939" />
          <rect width="9" height="2" y="2" fill="#ffffff" />
          <rect width="9" height="2" y="4" fill="#477050" />
        </svg>
      );
    case 'AT':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#ed2939" />
          <rect width="9" height="2" y="2" fill="#ffffff" />
          <rect width="9" height="2" y="4" fill="#ed2939" />
        </svg>
      );
    case 'CH':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#ff0000" />
          <rect width="3.6" height="1.1" x="2.7" y="2.45" fill="#ffffff" />
          <rect width="1.1" height="3.6" x="3.95" y="1.2" fill="#ffffff" />
        </svg>
      );
    case 'BE':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="3" height="6" x="0" fill="#000000" />
          <rect width="3" height="6" x="3" fill="#fae042" />
          <rect width="3" height="6" x="6" fill="#ed2939" />
        </svg>
      );
    case 'US':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#b22234" />
          <rect width="9" height="0.85" y="0.85" fill="#ffffff" />
          <rect width="9" height="0.85" y="2.55" fill="#ffffff" />
          <rect width="9" height="0.85" y="4.25" fill="#ffffff" />
          <rect width="4" height="3.4" x="0" y="0" fill="#3c3b6e" />
        </svg>
      );
    case 'CA':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="2.2" height="6" x="0" fill="#ff0000" />
          <rect width="4.6" height="6" x="2.2" fill="#ffffff" />
          <rect width="2.2" height="6" x="6.8" fill="#ff0000" />
          <circle cx="4.5" cy="3" r="1.1" fill="#ff0000" />
        </svg>
      );
    case 'GB':
    case 'UK':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#012169" />
          <path d="M0,0 L9,6 M9,0 L0,6" stroke="#ffffff" strokeWidth="1.2" />
          <rect width="9" height="1.8" y="2.1" fill="#ffffff" />
          <rect width="1.8" height="6" x="3.6" fill="#ffffff" />
          <rect width="9" height="1" y="2.5" fill="#c8102e" />
          <rect width="1" height="6" x="4" fill="#c8102e" />
        </svg>
      );
    case 'CN':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#ee1c25" />
          <circle cx="2" cy="1.8" r="0.8" fill="#ffff00" />
          <circle cx="3.4" cy="1.1" r="0.28" fill="#ffff00" />
          <circle cx="3.8" cy="1.7" r="0.28" fill="#ffff00" />
          <circle cx="3.6" cy="2.4" r="0.28" fill="#ffff00" />
        </svg>
      );
    case 'JP':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#ffffff" />
          <circle cx="4.5" cy="3" r="1.6" fill="#bc002d" />
        </svg>
      );
    case 'KR':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#ffffff" />
          <circle cx="4.5" cy="3" r="1.4" fill="#cd2e3a" />
          <path d="M3.1,3 A1.4,1.4 0 0,0 5.9,3 Z" fill="#0047a0" />
        </svg>
      );
    case 'BR':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#009c3b" />
          <polygon points="4.5,0.7 8.1,3 4.5,5.3 0.9,3" fill="#ffdf00" />
          <circle cx="4.5" cy="3" r="1.1" fill="#002776" />
        </svg>
      );
    case 'IN':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="2" y="0" fill="#ff9933" />
          <rect width="9" height="2" y="2" fill="#ffffff" />
          <rect width="9" height="2" y="4" fill="#138808" />
          <circle cx="4.5" cy="3" r="0.7" fill="#000080" />
        </svg>
      );
    case 'IL':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#ffffff" />
          <rect width="9" height="0.9" y="0.6" fill="#0038b8" />
          <rect width="9" height="0.9" y="4.5" fill="#0038b8" />
          <circle cx="4.5" cy="3" r="0.8" fill="none" stroke="#0038b8" strokeWidth="0.45" />
        </svg>
      );
    case 'LAN':
    case 'LOCAL':
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#0f172a" />
          <rect width="7" height="4" x="1" y="1" rx="0.6" fill="none" stroke="#38bdf8" strokeWidth="0.6" />
          <circle cx="4.5" cy="3" r="0.9" fill="#10b981" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 9 6" className="w-full h-full block">
          <rect width="9" height="6" fill="#1e293b" />
          <text
            x="4.5"
            y="4.2"
            textAnchor="middle"
            fill="#fbbf24"
            fontSize="3.4"
            fontFamily="monospace"
            fontWeight="bold"
          >
            {code.slice(0, 2)}
          </text>
        </svg>
      );
  }
}

interface PlayerCountryFlagProps {
  countryCode?: string;
  ip?: string;
  className?: string;
  size?: 'xs' | 'sm' | 'md';
  showCodeText?: boolean;
  ipLabel?: React.ReactNode;
}

export const PlayerCountryFlag: React.FC<PlayerCountryFlagProps> = ({
  countryCode,
  ip,
  className = '',
  size = 'sm',
  showCodeText = false,
  ipLabel,
}) => {
  const cleanIp = sanitizeIpForGeo(ip);
  const [resolvedCode, setResolvedCode] = useState<string>(() => resolveCountryCode(ip, countryCode));
  const [geoDetails, setGeoDetails] = useState<{ city: string; region: string; isp: string }>(() => {
    const cached = cleanIp ? ACCURATE_GEO_CACHE[cleanIp] : undefined;
    return {
      city: cached?.city || '',
      region: cached?.region || '',
      isp: cached?.isp || '',
    };
  });
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number; placeBelow: boolean } | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const cIp = sanitizeIpForGeo(ip);
    const initialCode = resolveCountryCode(cIp, countryCode);
    setResolvedCode(initialCode);

    if (cIp && ACCURATE_GEO_CACHE[cIp]) {
      setGeoDetails({
        city: ACCURATE_GEO_CACHE[cIp].city || '',
        region: ACCURATE_GEO_CACHE[cIp].region || '',
        isp: ACCURATE_GEO_CACHE[cIp].isp || '',
      });
    } else {
      setGeoDetails({ city: '', region: '', isp: '' });
    }

    if (cIp && cIp !== '0.0.0.0') {
      queryGeoIpAsync(cIp, (newCode, info) => {
        setResolvedCode(newCode);
        if (info) {
          setGeoDetails({
            city: info.city || '',
            region: info.region || '',
            isp: info.isp || '',
          });
        }
      });
    }

    const unsub = subscribeGeoIpUpdates((updatedIp, updatedCountry, info) => {
      if (cIp && updatedIp === cIp) {
        setResolvedCode(updatedCountry);
        if (info) {
          setGeoDetails({
            city: info.city || '',
            region: info.region || '',
            isp: info.isp || '',
          });
        }
      }
    });
    return unsub;
  }, [ip, countryCode]);

  const upperCode = (resolvedCode || 'RU').toUpperCase();
  const countryName = getCountryNameRu(upperCode);
  const flagEmoji = getCountryFlagEmoji(upperCode);
  const vectorFlag = renderVectorFlag(upperCode);

  const sizeClasses = {
    xs: 'w-4 h-2.5 text-[9px]',
    sm: 'w-5 h-3.5 text-[10px]',
    md: 'w-6 h-4 text-xs',
  }[size];

  const handleMouseEnter = () => {
    if (!wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    const centerX = Math.max(120, Math.min(window.innerWidth - 120, rect.left + rect.width / 2));
    const placeBelow = rect.top < 78;
    const anchorY = placeBelow ? rect.bottom + 8 : rect.top - 8;
    setTooltipPos({ x: centerX, y: anchorY, placeBelow });
  };

  const handleMouseLeave = () => {
    setTooltipPos(null);
  };

  const settlementText =
    geoDetails.city && geoDetails.region && geoDetails.region.toLowerCase() !== geoDetails.city.toLowerCase()
      ? `${geoDetails.city} (${geoDetails.region})`
      : geoDetails.city || geoDetails.region || '';

  return (
    <div
      ref={wrapRef}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      className={`relative group inline-flex items-center space-x-1.5 shrink-0 select-none cursor-help ${className}`}
    >
      {/* Flag Container (100% Built-in Vector SVG) */}
      <span
        className={`inline-block ${sizeClasses} rounded-[2px] overflow-hidden border border-slate-700/80 shadow-sm bg-slate-900 shrink-0 relative transition-transform group-hover:scale-115`}
      >
        {vectorFlag}
      </span>

      {showCodeText && (
        <span className="text-[10px] font-mono text-slate-400 group-hover:text-amber-300 transition-colors">
          {upperCode}
        </span>
      )}

      {ipLabel !== undefined && ipLabel}

      {/* Portal Floating Instant Tooltip (Never Clipped by Parent Frames or Overflow) */}
      {tooltipPos &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            style={{
              position: 'fixed',
              left: `${tooltipPos.x}px`,
              top: `${tooltipPos.y}px`,
              transform: tooltipPos.placeBelow ? 'translate(-50%, 0)' : 'translate(-50%, -100%)',
              zIndex: 99999,
            }}
            className="flex flex-col items-center pointer-events-none drop-shadow-2xl animate-fade-in"
          >
            {tooltipPos.placeBelow && (
              <div className="w-2 h-2 bg-slate-950 border-l border-t border-amber-500/50 rotate-45 -mb-1 z-10" />
            )}
            <div className="bg-slate-950/95 text-white border border-amber-500/50 px-3 py-2 rounded-xl text-xs font-sans shadow-2xl flex flex-col gap-0.5 backdrop-blur-md min-w-[180px]">
              <div className="flex items-center justify-between gap-2 font-bold">
                <div className="flex items-center space-x-1.5">
                  <span className="text-sm shrink-0 leading-none">{flagEmoji}</span>
                  <span className="text-slate-100">{countryName}</span>
                </div>
                <span className="text-amber-400 font-mono text-[10px] uppercase font-bold">
                  ({upperCode})
                </span>
              </div>
              <div className="text-[11px] text-cyan-300 font-semibold flex items-center space-x-1">
                <span>📍 Населённый пункт:</span>
                <span className="text-white font-bold">
                  {settlementText || (cleanIp && cleanIp !== '0.0.0.0' ? 'Определяется...' : 'Неизвестен')}
                </span>
              </div>
              {cleanIp && cleanIp !== '0.0.0.0' && (
                <div className="text-[10px] font-mono text-slate-400 flex items-center justify-between gap-2 pt-0.5 border-t border-slate-800/80">
                  <span>IP: <strong className="text-amber-300">{cleanIp}</strong></span>
                  {geoDetails.isp && (
                    <span className="text-slate-400 truncate max-w-[160px]">{geoDetails.isp}</span>
                  )}
                </div>
              )}
            </div>
            {!tooltipPos.placeBelow && (
              <div className="w-2 h-2 bg-slate-950 border-r border-b border-amber-500/50 rotate-45 -mt-1 z-10" />
            )}
          </div>,
          document.body
        )}
    </div>
  );
};

export default PlayerCountryFlag;
