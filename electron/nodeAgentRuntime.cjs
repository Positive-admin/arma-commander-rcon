const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn, exec, execFile } = require('child_process');
const { WebSocket } = require('ws');
const { atomicWriteFileSync } = require('./modules/securityUtils.cjs');

const GAME_PROFILES = {
  arma3: {
    serverExe: 'arma3server_x64.exe',
    hcExe: 'arma3client_x64.exe',
    steamAppId: 233780,
    supportsWorkshop: true,
  },
  arma2oa: {
    serverExe: 'arma2oaserver.exe',
    hcExe: 'arma2oa.exe',
    steamAppId: 33930,
    supportsWorkshop: false,
  },
};

function parseCliArgs(argv = process.argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg === '--url' && argv[i + 1]) {
      out.hubUrl = String(argv[++i]).trim();
    } else if (arg.startsWith('--url=')) {
      out.hubUrl = arg.slice('--url='.length).trim();
    } else if (arg === '--node-id' && argv[i + 1]) {
      out.nodeId = String(argv[++i]).trim();
    } else if (arg.startsWith('--node-id=')) {
      out.nodeId = arg.slice('--node-id='.length).trim();
    } else if (arg === '--token' && argv[i + 1]) {
      out.token = String(argv[++i]).trim();
    } else if (arg.startsWith('--token=')) {
      out.token = arg.slice('--token='.length).trim();
    } else if (arg === '--transport' && argv[i + 1]) {
      out.transport = String(argv[++i]).trim();
    } else if (arg.startsWith('--transport=')) {
      out.transport = arg.slice('--transport='.length).trim();
    }
  }
  return out;
}

function readFileTailBounded(filePath, tailLines = 400, maxBytes = 131072) {
  const stat = fs.statSync(filePath);
  const totalBytes = stat.size;
  if (totalBytes <= 0) {
    return { lines: [], totalBytes: 0, truncatedByBytes: false };
  }
  const bytesToRead = Math.min(totalBytes, maxBytes);
  const startOffset = Math.max(0, totalBytes - bytesToRead);
  const buffer = Buffer.allocUnsafe(bytesToRead);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buffer, 0, bytesToRead, startOffset);
  } finally {
    fs.closeSync(fd);
  }
  const raw = buffer.toString('utf8');
  const allLines = raw.split(/\r?\n/);
  if (startOffset > 0 && allLines.length > 1) {
    allLines.shift();
  }
  return {
    lines: allLines.slice(-tailLines),
    totalBytes,
    truncatedByBytes: startOffset > 0,
  };
}

function postJsonHttp(urlStr, payload, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlStr);
    } catch (e) {
      return reject(e);
    }
    const isHttps = parsedUrl.protocol === 'https:';
    const lib = isHttps ? https : http;
    const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');

    const req = lib.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (isHttps ? 443 : 80),
        path: parsedUrl.pathname + parsedUrl.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': bodyBuf.length,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let totalLen = 0;
        res.on('data', (chunk) => {
          totalLen += chunk.length;
          if (totalLen <= 2 * 1024 * 1024) {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 200)}`));
          }
          try {
            resolve(JSON.parse(text));
          } catch (e) {
            reject(e);
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Request timeout'));
    });
    req.on('error', (err) => reject(err));
    req.write(bodyBuf);
    req.end();
  });
}

function isProcessAliveByPid(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function stripArmaCfgCommentsCjs(text) {
  return String(text || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function unquoteCfgCjs(raw) {
  const t = String(raw || '').trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1).replace(/\\"/g, '"');
  }
  return t;
}

function splitTopLevelAssignmentsCjs(cleaned) {
  const out = {};
  let depth = 0;
  let inStr = false;
  let start = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];
    if (inStr) {
      if (ch === '\\' && next === '"') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      if (depth === 0) start = i + 1;
    } else if (ch === ';' && depth === 0) {
      const stmt = cleaned.slice(start, i).trim();
      start = i + 1;
      if (!/^class\s+/i.test(stmt)) {
        const eq = stmt.indexOf('=');
        if (eq > 0) {
          const k = stmt.slice(0, eq).trim().replace(/\[\]$/, '').toLowerCase();
          if (k) out[k] = stmt.slice(eq + 1).trim();
        }
      }
    }
  }
  return out;
}

function extractNamedCfgBlockCjs(cleaned, blockName) {
  const regex = new RegExp(`class\\s+${blockName}\\s*\\{`, 'i');
  const m = regex.exec(cleaned);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];
    if (inStr) {
      if (ch === '\\' && next === '"') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return cleaned.slice(start + 1, i);
    }
  }
  return null;
}

function extractCfgArrayContentCjs(raw) {
  const t = String(raw || '').trim();
  const m = t.match(/^\{([\s\S]*)\}$/);
  return (m ? m[1] : t).trim();
}

function parseBoolCjs(raw, fallback) {
  if (raw === undefined) return fallback;
  const s = unquoteCfgCjs(raw).toLowerCase();
  if (s === '1' || s === 'true') return true;
  if (s === '0' || s === 'false') return false;
  const n = Number(s);
  return Number.isFinite(n) ? n !== 0 : fallback;
}

function parseNumCjs(raw, fallback) {
  if (raw === undefined) return fallback;
  const n = Number(unquoteCfgCjs(raw));
  return Number.isFinite(n) ? n : fallback;
}

function parseServerCfgContentCjs(text) {
  const cleaned = stripArmaCfgCommentsCjs(text);
  const kv = splitTopLevelAssignmentsCjs(cleaned);
  const detailed = {};
  if (kv.hostname !== undefined) detailed.serverName = unquoteCfgCjs(kv.hostname);
  if (kv.password !== undefined) detailed.serverPassword = unquoteCfgCjs(kv.password);
  if (kv.passwordadmin !== undefined) detailed.adminPassword = unquoteCfgCjs(kv.passwordadmin);
  if (kv.servercommandpassword !== undefined) detailed.commandPassword = unquoteCfgCjs(kv.servercommandpassword);
  if (kv.admins !== undefined) detailed.serverAdmins = extractCfgArrayContentCjs(kv.admins);
  if (kv.motd !== undefined) detailed.motd = extractCfgArrayContentCjs(kv.motd);
  if (kv.motdinterval !== undefined) detailed.motdInterval = parseNumCjs(kv.motdinterval, 300);
  let maxPlayers;
  if (kv.maxplayers !== undefined) {
    maxPlayers = parseNumCjs(kv.maxplayers, 64);
    detailed.playerLimit = maxPlayers;
  }
  if (kv.kickduplicate !== undefined) detailed.disallowDuplicateGameIds = parseBoolCjs(kv.kickduplicate, true);
  if (kv.verifysignatures !== undefined) detailed.addonSignatureVerification = parseNumCjs(kv.verifysignatures, 2) > 0;
  if (kv.allowedfilepatching !== undefined) {
    const v = String(parseNumCjs(kv.allowedfilepatching, 0));
    detailed.allowClientFilePatching = v === '1' || v === '2' ? v : '0';
  }
  if (kv.loopback !== undefined) detailed.forceLanMode = parseBoolCjs(kv.loopback, false);
  if (kv.upnp !== undefined) detailed.enableUpnp = parseBoolCjs(kv.upnp, true);
  if (kv.skiplobby !== undefined) detailed.skipLobby = parseBoolCjs(kv.skiplobby, false);
  if (kv.disablevon !== undefined) detailed.disableVoiceChat = parseBoolCjs(kv.disablevon, false);
  if (kv.voncodecquality !== undefined) detailed.voiceChatQuality = parseNumCjs(kv.voncodecquality, 30);
  if (kv.persistent !== undefined) detailed.persistentMission = parseBoolCjs(kv.persistent, true);
  if (kv.autoselectmission !== undefined) detailed.enableAutomaticMissionSelection = parseBoolCjs(kv.autoselectmission, true);
  if (kv.randommissionorder !== undefined) detailed.enableRandomMissionOrder = parseBoolCjs(kv.randommissionorder, false);
  if (kv.drawinginmap !== undefined) detailed.enableMapLinesMarkers = parseBoolCjs(kv.drawinginmap, true);
  if (kv.disconnecttimeout !== undefined) detailed.disconnectTimeout = parseNumCjs(kv.disconnecttimeout, 90);
  if (kv.maxdesync !== undefined) detailed.maximumDesync = parseNumCjs(kv.maxdesync, 150);
  if (kv.maxping !== undefined) detailed.maximumPing = parseNumCjs(kv.maxping, 300);
  if (kv.maxpacketloss !== undefined) detailed.maximumPacketLoss = parseNumCjs(kv.maxpacketloss, 50);

  const missions = [];
  const mBody = extractNamedCfgBlockCjs(cleaned, 'Missions');
  if (mBody) {
    const rx = /class\s+([A-Za-z0-9_]+)\s*\{/gi;
    let mm;
    while ((mm = rx.exec(mBody)) !== null) {
      const blk = extractNamedCfgBlockCjs(mBody.slice(mm.index), mm[1]);
      if (!blk) continue;
      const mKv = splitTopLevelAssignmentsCjs(blk);
      const tpl = unquoteCfgCjs(mKv.template);
      if (!tpl) continue;
      const diff = unquoteCfgCjs(mKv.difficulty) || 'Regular';
      missions.push({
        id: `mission-imported-${missions.length + 1}`,
        template: tpl,
        difficulty: ['Recruit', 'Veteran', 'Custom'].includes(diff) ? diff : 'Regular',
        enabled: true,
        params: [],
      });
    }
  }
  return { detailedPartial: detailed, missions, maxPlayers };
}

function parseBasicCfgContentCjs(text) {
  const cleaned = stripArmaCfgCommentsCjs(text);
  const kv = splitTopLevelAssignmentsCjs(cleaned);
  const out = {};
  if (kv.language !== undefined) out.language = unquoteCfgCjs(kv.language);
  if (kv.adapter !== undefined) out.adapter = parseNumCjs(kv.adapter, -1);
  if (kv['3d_performance'] !== undefined) out.performance3D = parseNumCjs(kv['3d_performance'], 1.0);
  if (kv.minbandwidth !== undefined) out.minBandwidth = parseNumCjs(kv.minbandwidth, 10000000);
  if (kv.maxbandwidth !== undefined) out.maxBandwidth = parseNumCjs(kv.maxbandwidth, 100000000);
  if (kv.maxmsgsend !== undefined) out.maxMsgSend = parseNumCjs(kv.maxmsgsend, 256);
  if (kv.maxsizeguaranteed !== undefined) out.maxSizeGuaranteed = parseNumCjs(kv.maxsizeguaranteed, 512);
  if (kv.maxsizenonguaranteed !== undefined) out.maxSizeNonguaranteed = parseNumCjs(kv.maxsizenonguaranteed, 256);
  if (kv.minerrortosend !== undefined) out.minErrorToSend = parseNumCjs(kv.minerrortosend, 0.002);
  if (kv.minerrortosendnear !== undefined) out.minErrorToSendNear = parseNumCjs(kv.minerrortosendnear, 0.02);
  if (kv.maxcustomfilesize !== undefined) out.maxCustomFileSize = parseNumCjs(kv.maxcustomfilesize, 160000);
  const socketsBody = extractNamedCfgBlockCjs(cleaned, 'sockets');
  if (socketsBody) {
    const sKv = splitTopLevelAssignmentsCjs(socketsBody);
    if (sKv.maxpacketsize !== undefined) out.maxPacketSize = parseNumCjs(sKv.maxpacketsize, 1400);
  } else if (kv.maxpacketsize !== undefined) {
    out.maxPacketSize = parseNumCjs(kv.maxpacketsize, 1400);
  }
  return out;
}

function parseBeServerCfgContentCjs(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;
    const pMatch = line.match(/^RConPassword\s+(.+)$/i);
    if (pMatch) { out.rconPassword = pMatch[1].trim(); continue; }
    const portMatch = line.match(/^RConPort\s+(\d+)/i);
    if (portMatch) { out.rconPort = Number(portMatch[1]); continue; }
    const ipMatch = line.match(/^RConIP\s+([^\s]+)/i);
    if (ipMatch) out.rconIp = ipMatch[1].trim();
  }
  return out;
}

function parseProcessCmdLineArgsCjs(cmdLine) {
  const args = [];
  const rx = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = rx.exec(String(cmdLine || '').trim())) !== null) args.push(m[1] ?? m[2]);
  const out = { cliPartial: {}, extraArgs: [] };
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    const lower = a.toLowerCase();
    if (lower.startsWith('-port=')) { const p = Number(a.slice(6)); if (Number.isFinite(p) && p > 0) out.port = p; }
    else if (lower.startsWith('-config=')) out.configFile = a.slice(8).replace(/^"|"$/g, '').trim();
    else if (lower.startsWith('-cfg=')) out.basicCfgFile = a.slice(5).replace(/^"|"$/g, '').trim();
    else if (lower.startsWith('-profiles=')) out.profilesPath = a.slice(10).replace(/^"|"$/g, '').trim();
    else if (lower.startsWith('-bepath=')) out.bePath = a.slice(8).replace(/^"|"$/g, '').trim();
    else if (lower.startsWith('-mod=')) out.mods = a.slice(5).replace(/^"|"$/g, '').split(';').map((x) => x.trim()).filter(Boolean);
    else if (lower.startsWith('-servermod=')) out.serverMods = a.slice(11).replace(/^"|"$/g, '').split(';').map((x) => x.trim()).filter(Boolean);
    else if (lower.startsWith('-limitfps=')) { const f = Number(a.slice(10)); if (Number.isFinite(f) && f > 0) out.fpsLimit = f; }
    else if (lower === '-autoinit') out.startMissionImmediately = true;
    else if (lower === '-skiplobby') out.skipLobby = true;
    else if (lower === '-ignoremissionloaderrors') out.ignoreMissionLoadErrors = true;
    else if (lower === '-hugepages') out.cliPartial.hugePages = true;
    else if (lower === '-enableht') out.cliPartial.enableHT = true;
    else if (lower === '-filepatching') out.cliPartial.filePatching = true;
    else if (lower === '-loadmissiontomemory') out.cliPartial.loadMissionToMemory = true;
    else if (lower === '-netlog') out.cliPartial.netlog = true;
    else if (lower === '-nosound') out.cliPartial.noSound = true;
    else if (lower === '-world=empty') out.cliPartial.worldEmpty = true;
    else if (lower.startsWith('-malloc=')) out.cliPartial.malloc = a.slice(8).trim();
    else if (lower.startsWith('-cpucount=')) out.cliPartial.cpuCount = Number(a.slice(10)) || 0;
    else if (lower.startsWith('-exthreads=')) out.cliPartial.exThreads = Number(a.slice(11)) || 0;
    else if (lower.startsWith('-maxmem=')) out.cliPartial.maxMem = Number(a.slice(8)) || 0;
    else out.extraArgs.push(a);
  }
  return out;
}

/**
 * Runtime-реализация NodeAgent для фонового режима Electron (ARMA_APP_ROLE=node).
 * Поддерживает:
 * - Гибридный транспорт: WebSocket + пакетный HTTP API (/api/nodes/sync-batch)
 * - Дельта-телеметрию (экономия сетевого трафика и ОЗУ)
 * - Автоматический кластерный фейловер (Primary <-> Standby) по списку failoverUrls
 * - Независимый запуск процессов Arma 3 / Arma 2 (detached + unref) и сохранение/восстановление PID
 * - Чтение логов ограниченным хвостом (128 КБ) без перегрузки памяти
 */
class NodeAgent {
  constructor(options = {}) {
    this.userDataDir = options.userDataPath || process.cwd();
    this.configPath = options.configPath || path.join(this.userDataDir, 'node-agent.json');
    this.runningStatePath = path.join(path.dirname(this.configPath), '.node-running-servers.json');
    this.onStatusChange = options.onStatusChange || (() => {});

    const cli = parseCliArgs();
    const loaded = this.loadConfig();

    this.nodeId =
      cli.nodeId ||
      process.env.ARMA_NODE_ID ||
      options.nodeId ||
      loaded.nodeId ||
      os.hostname() ||
      'node-1';
    this.token =
      cli.token ||
      process.env.ARMA_NODE_TOKEN ||
      options.token ||
      loaded.token ||
      'default-node-token';
    this.serverIp = loaded.serverIp || '127.0.0.1';
    this.port = loaded.port || 3000;
    this.transport =
      cli.transport || process.env.ARMA_NODE_TRANSPORT || loaded.transport || 'auto';

    const rawUrl =
      cli.hubUrl ||
      process.env.ARMA_HUB_URL ||
      options.wsUrl ||
      loaded.wsUrl ||
      `http://${this.serverIp}:${this.port}`;

    this.failoverUrls = this.normalizeEndpointList([
      this.toHttpBase(rawUrl),
      ...(Array.isArray(loaded.failoverUrls) ? loaded.failoverUrls : []),
    ]);
    this.activeEndpointIndex = 0;
    this.wsUrl = this.toWsUrl(this.failoverUrls[0] || `http://${this.serverIp}:${this.port}`);

    // Сохраняем переданные через CLI параметры в node-agent.json для последующих запусков
    if (cli.hubUrl || cli.nodeId || cli.token) {
      this.saveConfigToDisk();
    }

    this.ws = null;
    this.connected = false;
    this.telemetryTimer = null;
    this.reconnectTimer = null;
    this.pidMonitorTimer = null;
    this.reconnectAttempts = 0;
    this.stopped = false;
    this.prevCpu = this.readCpuTimes();

    // Дельта-телеметрия и пакетные очереди HTTP API
    this.lastSentCpuLoad = -100;
    this.lastSentRamUsage = -100;
    this.lastSentServersSig = '';
    this.lastSentTelemetryAt = 0;
    this.pendingHttpResults = [];
    this.pendingHttpEvents = [];
    this.httpSyncInFlight = false;

    // serverId -> { pid, child, config, hcPids: number[] }
    this.activeServers = new Map();
    this.activeSteamCmdChild = null;

    this.restoreRunningServersFromDisk();
    this.startPidMonitor();
  }

  toHttpBase(rawUrl) {
    const s = String(rawUrl || '').trim();
    if (!s) return `http://${this.serverIp || '127.0.0.1'}:${this.port || 3000}`;
    return s
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://')
      .replace(/\/ws\/node\/?$/i, '')
      .replace(/\/+$/, '');
  }

  toWsUrl(httpBase) {
    const clean = String(httpBase || '').trim().replace(/\/+$/, '');
    if (clean.startsWith('https://')) {
      return `${clean.replace(/^https:\/\//i, 'wss://')}/ws/node`;
    }
    if (clean.startsWith('http://')) {
      return `${clean.replace(/^http:\/\//i, 'ws://')}/ws/node`;
    }
    return `ws://${clean}/ws/node`;
  }

  normalizeEndpointList(list) {
    const seen = new Set();
    const out = [];
    for (const item of list || []) {
      const base = this.toHttpBase(item);
      if (base && !seen.has(base)) {
        seen.add(base);
        out.push(base);
      }
    }
    return out;
  }

  applyClusterEndpoints(primaryUrl, failoverUrls) {
    const next = this.normalizeEndpointList([
      ...(primaryUrl ? [primaryUrl] : []),
      ...(Array.isArray(failoverUrls) ? failoverUrls : []),
      ...this.failoverUrls,
    ]);
    if (next.length > 0) {
      this.failoverUrls = next;
      this.activeEndpointIndex = 0;
      this.saveConfigToDisk();
    }
  }

  rotateFailoverEndpoint() {
    if (this.failoverUrls.length <= 1) return;
    this.activeEndpointIndex = (this.activeEndpointIndex + 1) % this.failoverUrls.length;
    const base = this.failoverUrls[this.activeEndpointIndex];
    if (base) {
      this.wsUrl = this.toWsUrl(base);
    }
  }

  loadConfig() {
    const candidates = [this.configPath, path.join(process.cwd(), 'node-agent.json')];
    for (const file of candidates) {
      try {
        if (fs.existsSync(file)) {
          return JSON.parse(fs.readFileSync(file, 'utf8'));
        }
      } catch {}
    }
    return {};
  }

  saveConfigToDisk() {
    try {
      const payload = {
        nodeId: this.nodeId,
        token: this.token,
        serverIp: this.serverIp,
        port: this.port,
        wsUrl: this.wsUrl,
        failoverUrls: this.failoverUrls,
        transport: this.transport,
      };
      atomicWriteFileSync(this.configPath, JSON.stringify(payload, null, 2), 'utf8');
    } catch {}
  }

  saveRunningServersState() {
    try {
      const list = [];
      for (const [serverId, entry] of this.activeServers.entries()) {
        if (entry && entry.pid && isProcessAliveByPid(entry.pid)) {
          list.push({
            serverId,
            pid: entry.pid,
            hcPids: Array.isArray(entry.hcPids) ? entry.hcPids : [],
            config: entry.config || { serverId },
          });
        }
      }
      atomicWriteFileSync(this.runningStatePath, JSON.stringify(list, null, 2), 'utf8');
    } catch {}
  }

  restoreRunningServersFromDisk() {
    try {
      if (!fs.existsSync(this.runningStatePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.runningStatePath, 'utf8'));
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        const srvId = String(item?.serverId || '').trim();
        const pid = Number(item?.pid);
        if (srvId && pid && isProcessAliveByPid(pid)) {
          this.activeServers.set(srvId, {
            pid,
            child: null,
            hcPids: Array.isArray(item.hcPids) ? item.hcPids.filter(isProcessAliveByPid) : [],
            config: item.config || { serverId: srvId },
          });
        }
      }
    } catch {}
  }

  startPidMonitor() {
    if (this.pidMonitorTimer) clearInterval(this.pidMonitorTimer);
    this.pidMonitorTimer = setInterval(() => {
      let changed = false;
      for (const [srvId, entry] of this.activeServers.entries()) {
        if (entry?.pid && !isProcessAliveByPid(entry.pid)) {
          this.activeServers.delete(srvId);
          changed = true;
          this.emitNodeEvent({
            event: 'server_crash',
            serverId: srvId,
            message: `Процесс сервера ${srvId} (PID ${entry.pid}) завершился.`,
          });
          if (entry.config && entry.config.autoRestart !== false && entry.config.installPath) {
            this.spawnDetachedServerProcess(srvId, entry.config).catch(() => {});
          }
        }
      }
      if (changed) {
        this.saveRunningServersState();
        this.onStatusChange(this.getSummary());
      }
    }, 5000);
    if (typeof this.pidMonitorTimer.unref === 'function') {
      this.pidMonitorTimer.unref();
    }
  }

  start() {
    this.stopped = false;
    this.startTelemetry();
    if (this.transport === 'http') {
      void this.syncBatchHttp(true);
    } else {
      this.connect();
    }
  }

  stop() {
    this.stopped = true;
    this.stopTelemetry();
    if (this.pidMonitorTimer) {
      clearInterval(this.pidMonitorTimer);
      this.pidMonitorTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'NodeAgent stopping');
      } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.onStatusChange(this.getSummary());
  }

  connect() {
    if (this.stopped || this.transport === 'http') return;
    try {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      ws.on('open', () => {
        this.connected = true;
        this.reconnectAttempts = 0;
        this.send({
          type: 'register',
          nodeId: this.nodeId,
          token: this.token,
        });
        this.sendStatus(true);
        this.onStatusChange(this.getSummary());
      });

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString());
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'cluster_sync') {
            this.applyClusterEndpoints(msg.primaryUrl, msg.failoverUrls);
            return;
          }
          if (msg.type === 'command' && msg.commandId) {
            await this.handleCommand(msg);
          }
        } catch {}
      });

      ws.on('close', () => {
        this.connected = false;
        this.ws = null;
        this.rotateFailoverEndpoint();
        this.onStatusChange(this.getSummary());
        this.scheduleReconnect();
      });

      ws.on('error', () => {});
    } catch {
      this.rotateFailoverEndpoint();
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const delayMs = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    if (typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }

  startTelemetry() {
    this.stopTelemetry();
    this.telemetryTimer = setInterval(() => {
      this.sendStatus(false);
    }, 5000);
    if (typeof this.telemetryTimer.unref === 'function') {
      this.telemetryTimer.unref();
    }
  }

  stopTelemetry() {
    if (this.telemetryTimer) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
  }

  readCpuTimes() {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    }
    return { idle, total };
  }

  getCpuLoad() {
    const cur = this.readCpuTimes();
    const prev = this.prevCpu;
    this.prevCpu = cur;
    const totalDiff = cur.total - prev.total;
    const idleDiff = cur.idle - prev.idle;
    if (totalDiff <= 0) return 0;
    return Math.round(((totalDiff - idleDiff) / totalDiff) * 1000) / 10;
  }

  getRamUsage() {
    const total = os.totalmem();
    const free = os.freemem();
    if (total <= 0) return 0;
    return Math.round(((total - free) / total) * 1000) / 10;
  }

  emitNodeEvent(partial) {
    const ev = {
      type: 'node_event',
      nodeId: this.nodeId,
      timestamp: new Date().toISOString(),
      ...partial,
    };
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.transport !== 'http') {
      this.send(ev);
    } else {
      if (this.pendingHttpEvents.length >= 60) {
        this.pendingHttpEvents.shift();
      }
      this.pendingHttpEvents.push(ev);
    }
  }

  sendStatus(force = false) {
    const cpuLoad = this.getCpuLoad();
    const ramUsage = this.getRamUsage();
    const activeServers = Array.from(this.activeServers.keys());
    const activeSig = activeServers.slice().sort().join(',');
    const now = Date.now();

    const cpuDelta = Math.abs(cpuLoad - this.lastSentCpuLoad);
    const ramDelta = Math.abs(ramUsage - this.lastSentRamUsage);
    const serversChanged = activeSig !== this.lastSentServersSig;
    const keepaliveDue = now - this.lastSentTelemetryAt >= 20000;

    if (
      !force &&
      !serversChanged &&
      cpuDelta < 1.0 &&
      ramDelta < 1.0 &&
      !keepaliveDue &&
      this.pendingHttpResults.length === 0 &&
      this.pendingHttpEvents.length === 0
    ) {
      return;
    }

    this.lastSentCpuLoad = cpuLoad;
    this.lastSentRamUsage = ramUsage;
    this.lastSentServersSig = activeSig;
    this.lastSentTelemetryAt = now;

    const statusObj = {
      type: 'status',
      nodeId: this.nodeId,
      uptime: Math.floor(os.uptime()),
      cpuLoad,
      ramUsage,
      activeServers,
    };

    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.transport !== 'http') {
      this.send(statusObj);
    } else {
      void this.syncBatchHttp(false, statusObj);
    }
  }

  async syncBatchHttp(forceStatus = false, precomputedStatus = null) {
    if (this.stopped || this.httpSyncInFlight) return;
    this.httpSyncInFlight = true;

    const statusPayload =
      precomputedStatus ||
      (forceStatus
        ? {
            uptime: Math.floor(os.uptime()),
            cpuLoad: this.getCpuLoad(),
            ramUsage: this.getRamUsage(),
            activeServers: Array.from(this.activeServers.keys()),
          }
        : undefined);

    const resultsBatch = this.pendingHttpResults.splice(0, 25);
    const eventsBatch = this.pendingHttpEvents.splice(0, 30);
    const currentHttpBase =
      this.failoverUrls[this.activeEndpointIndex] || this.toHttpBase(this.wsUrl);

    try {
      const resp = await postJsonHttp(
        `${currentHttpBase}/api/nodes/sync-batch`,
        {
          nodeId: this.nodeId,
          token: this.token,
          telemetry: statusPayload,
          results: resultsBatch.length > 0 ? resultsBatch : undefined,
          events: eventsBatch.length > 0 ? eventsBatch : undefined,
        },
        6000
      );

      if (resp && resp.success) {
        if (!this.connected) {
          this.connected = true;
          this.onStatusChange(this.getSummary());
        }
        if (resp.cluster) {
          this.applyClusterEndpoints(resp.cluster.primaryUrl, resp.cluster.failoverUrls);
        }
        if (Array.isArray(resp.commands) && resp.commands.length > 0) {
          for (const cmd of resp.commands) {
            if (cmd && cmd.type === 'command' && cmd.commandId) {
              await this.handleCommand(cmd);
            }
          }
        }
      }
    } catch {
      if (resultsBatch.length > 0) {
        this.pendingHttpResults.unshift(...resultsBatch);
      }
      this.rotateFailoverEndpoint();
    } finally {
      this.httpSyncInFlight = false;
    }
  }

  async spawnDetachedServerProcess(serverId, payload) {
    const installPath = String(payload?.installPath || payload?.install_path || '').trim();
    const gameType = payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3';
    const profile = GAME_PROFILES[gameType];
    const exePath = path.join(installPath, profile.serverExe);
    const port = Number(payload?.port) || 2302;
    const detailed = payload?.detailedSettings || {};
    const cliFlags = payload?.cliFlags || {};
    const difficulty = payload?.difficultySettings || {};

    const args = [`-port=${port}`];
    if (payload?.configFile) args.push(`-config=${payload.configFile}`);
    if (payload?.basicCfgFile) args.push(`-cfg=${payload.basicCfgFile}`);
    if (payload?.profilesPath) args.push(`-profiles=${payload.profilesPath}`);
    if (payload?.bePath) args.push(`-bepath=${payload.bePath}`);
    const profileName = String(difficulty?.profileName || '').trim();
    if (profileName) args.push(`-name=${profileName}`);
    if (Array.isArray(payload?.mods) && payload.mods.length > 0) {
      args.push(`-mod=${payload.mods.join(';')}`);
    }
    if (Array.isArray(payload?.serverMods) && payload.serverMods.length > 0) {
      args.push(`-serverMod=${payload.serverMods.join(';')}`);
    }
    if (Number(detailed?.serverFpsLimit) > 0) {
      args.push(`-limitFPS=${Number(detailed.serverFpsLimit)}`);
    }
    if (detailed?.serverEnableHt || cliFlags?.enableHT) args.push('-enableHT');
    if (detailed?.serverHugePages || cliFlags?.hugePages) args.push('-hugePages');
    if (detailed?.serverAutoInit || cliFlags?.autoInit) args.push('-autoInit');
    if (cliFlags?.loadMissionToMemory) args.push('-loadMissionToMemory');
    if (cliFlags?.noLogs) args.push('-noLogs');
    if (cliFlags?.world) args.push(`-world=${cliFlags.world}`);
    if (detailed?.useServerStartupParamsFile) {
      const safeId = String(serverId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
      args.push(`-par=server_startup_params_${safeId}.txt`);
    }
    if (Array.isArray(payload?.extraArgs)) {
      for (const extra of payload.extraArgs) {
        const clean = String(extra || '').trim();
        if (clean && !args.includes(clean)) args.push(clean);
      }
    }

    const child = spawn(exePath, args, {
      cwd: installPath || process.cwd(),
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();

    const entry = {
      pid: child.pid,
      child,
      hcPids: [],
      config: { ...payload, serverId, installPath, gameType, port },
    };
    this.activeServers.set(serverId, entry);
    this.saveRunningServersState();
    this.onStatusChange(this.getSummary());
    return child.pid;
  }

  writeServerConfigsOnNode(payload) {
    const installPath = String(payload?.installPath || payload?.install_path || '').trim();
    const detailed = payload?.detailedSettings;
    const rawOverrides = payload?.rawOverrides;
    if (!installPath || !fs.existsSync(installPath)) {
      return { writtenFiles: [], skippedReason: 'Папка сервера не существует на ноде.' };
    }
    if (detailed && detailed.manageCfgs === false) {
      return { writtenFiles: [], skippedReason: 'Опция Manage Cfgs выключена.' };
    }
    const writtenFiles = [];
    const cfgRel = String(payload?.configFile || 'server.cfg').trim();
    const serverCfgPath = path.isAbsolute(cfgRel) ? cfgRel : path.join(installPath, cfgRel);
    fs.mkdirSync(path.dirname(serverCfgPath), { recursive: true });

    if (rawOverrides?.useRawServerCfg && typeof rawOverrides?.serverCfgText === 'string' && rawOverrides.serverCfgText.trim()) {
      atomicWriteFileSync(serverCfgPath, String(rawOverrides.serverCfgText), 'utf8');
      writtenFiles.push(serverCfgPath);
    } else if (typeof payload?.generatedServerCfgText === 'string' && payload.generatedServerCfgText.trim()) {
      atomicWriteFileSync(serverCfgPath, String(payload.generatedServerCfgText), 'utf8');
      writtenFiles.push(serverCfgPath);
    } else if (detailed && typeof detailed === 'object') {
      const q = (v) => `"${String(v ?? '').replace(/"/g, '\\"')}"`;
      const motdList = String(detailed.motd || '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const motdBlock = motdList.length
        ? `motd[] = {\n  ${motdList.map((m) => q(m.replace(/^"|"$/g, ''))).join(',\n  ')}\n};`
        : 'motd[] = {};';
      const adminsRaw = String(detailed.serverAdmins || '').trim();
      const adminsList = adminsRaw
        ? adminsRaw
            .split(/[\s,;]+/)
            .map((x) => x.replace(/"/g, '').trim())
            .filter(Boolean)
        : [];
      const missions = Array.isArray(payload?.missions) ? payload.missions : [];
      const missionsBlock = missions.length
        ? `class Missions {\n${missions
            .map(
              (m, idx) =>
                `  class Mission_${idx + 1} {\n    template = ${q(m.template || '')};\n    difficulty = ${q(m.difficulty || 'Regular')};\n  };`
            )
            .join('\n')}\n};`
        : '';
      const lines = [
        `hostname = ${q(detailed.serverName || 'Arma 3 Server')};`,
        `password = ${q(detailed.serverPassword || '')};`,
        `passwordAdmin = ${q(detailed.adminPassword || '')};`,
        `serverCommandPassword = ${q(detailed.serverCommandPassword || '')};`,
        `maxPlayers = ${Number(detailed.playerLimit) || 64};`,
        `BattlEye = ${detailed.battleEye !== false ? 1 : 0};`,
        `verifySignatures = ${detailed.verifySignatures ? 2 : 0};`,
        `persistent = ${detailed.persistentBattlefield !== false ? 1 : 0};`,
        `kickDuplicate = ${detailed.kickDuplicate !== false ? 1 : 0};`,
        `disableVoN = ${detailed.disableVoN ? 1 : 0};`,
        `vonCodecQuality = ${Number(detailed.vonCodecQuality) || 10};`,
        `motdInterval = ${Number(detailed.motdInterval) || 5};`,
        motdBlock,
        adminsList.length ? `admins[] = { ${adminsList.map((a) => q(a)).join(', ')} };` : '',
        missionsBlock,
      ].filter(Boolean);
      atomicWriteFileSync(serverCfgPath, `${lines.join('\n')}\n`, 'utf8');
      writtenFiles.push(serverCfgPath);
    }

    const basicCfgObj = payload?.basicCfgSettings;
    if (
      (rawOverrides?.useRawBasicCfg && typeof rawOverrides?.basicCfgText === 'string' && rawOverrides.basicCfgText.trim()) ||
      (typeof payload?.generatedBasicCfgText === 'string' && payload.generatedBasicCfgText.trim()) ||
      (basicCfgObj && typeof basicCfgObj === 'object')
    ) {
      const basicRel = String(payload?.basicCfgFile || 'basic.cfg').trim();
      const basicCfgPath = path.isAbsolute(basicRel) ? basicRel : path.join(installPath, basicRel);
      fs.mkdirSync(path.dirname(basicCfgPath), { recursive: true });
      const basicBody =
        rawOverrides?.useRawBasicCfg && typeof rawOverrides?.basicCfgText === 'string' && rawOverrides.basicCfgText.trim()
          ? String(rawOverrides.basicCfgText)
          : typeof payload?.generatedBasicCfgText === 'string' && payload.generatedBasicCfgText.trim()
          ? String(payload.generatedBasicCfgText)
          : [
              `MinBandwidth = ${Number(basicCfgObj.minBandwidth) || 10485760};`,
              `MaxBandwidth = ${Number(basicCfgObj.maxBandwidth) || 104857600};`,
              `MaxMsgSend = ${Number(basicCfgObj.maxMsgSend) || 128};`,
              `MaxSizeGuaranteed = ${Number(basicCfgObj.maxSizeGuaranteed) || 512};`,
              `MaxSizeNonguaranteed = ${Number(basicCfgObj.maxSizeNonguaranteed) || 256};`,
              `MinErrorToSend = ${Number(basicCfgObj.minErrorToSend) || 0.001};`,
              `MinErrorToSendNear = ${Number(basicCfgObj.minErrorToSendNear) || 0.01};`,
              `MaxCustomFileSize = ${Number(basicCfgObj.maxCustomFileSize) || 0};`,
            ].join('\n') + '\n';
      atomicWriteFileSync(basicCfgPath, basicBody, 'utf8');
      writtenFiles.push(basicCfgPath);
    }

    const diffObj = payload?.difficultySettings;
    if (
      (rawOverrides?.useRawProfileCfg && typeof rawOverrides?.profileCfgText === 'string' && rawOverrides.profileCfgText.trim()) ||
      (typeof payload?.generatedProfileCfgText === 'string' && payload.generatedProfileCfgText.trim()) ||
      (diffObj && typeof diffObj === 'object')
    ) {
      const profileName = String(diffObj?.profileName || 'Arma3Server').trim();
      const profilesRel = String(payload?.profilesPath || 'profiles').trim();
      const profilesRoot = path.isAbsolute(profilesRel) ? profilesRel : path.join(installPath, profilesRel);
      const profileFilePath = path.join(profilesRoot, 'Users', profileName, `${profileName}.Arma3Profile`);
      fs.mkdirSync(path.dirname(profileFilePath), { recursive: true });
      const profileBody =
        rawOverrides?.useRawProfileCfg && typeof rawOverrides?.profileCfgText === 'string' && rawOverrides.profileCfgText.trim()
          ? String(rawOverrides.profileCfgText)
          : typeof payload?.generatedProfileCfgText === 'string' && payload.generatedProfileCfgText.trim()
          ? String(payload.generatedProfileCfgText)
          : `difficulty = "${String(diffObj?.difficultyPreset || 'Custom')}";\n`;
      atomicWriteFileSync(profileFilePath, profileBody, 'utf8');
      writtenFiles.push(profileFilePath);
    }

    const rconPassword = String(detailed?.rconPassword || payload?.rconPassword || '').trim();
    const rconPort = Number(payload?.rconPort) || 2306;
    const bindIp = detailed?.serverRconIpBinding && payload?.ip ? String(payload.ip).trim() : '';
    if (rconPassword || rconPort) {
      const beRel = String(payload?.bePath || 'battleye').trim();
      const beDir = path.isAbsolute(beRel) ? beRel : path.join(installPath, beRel);
      fs.mkdirSync(beDir, { recursive: true });
      const beFile =
        payload?.gameType === 'arma2oa'
          ? path.join(beDir, 'BEServer.cfg')
          : path.join(beDir, 'BEServer_x64.cfg');
      const beLines = [
        ...(bindIp ? [`RConIP ${bindIp}`] : []),
        `RConPassword ${rconPassword}`,
        `RConPort ${rconPort}`,
      ];
      atomicWriteFileSync(beFile, `${beLines.join('\n')}\n`, 'utf8');
      writtenFiles.push(beFile);
    }

    if (detailed?.useServerStartupParamsFile) {
      const safeId = String(payload?.serverId || payload?.id || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
      const paramsPath = path.join(installPath, `server_startup_params_${safeId}.txt`);
      const cliList = [];
      if (Number(detailed?.serverFpsLimit) > 0) cliList.push(`-limitFPS=${Number(detailed.serverFpsLimit)}`);
      if (detailed?.serverEnableHt) cliList.push('-enableHT');
      if (detailed?.serverHugePages) cliList.push('-hugePages');
      if (detailed?.serverAutoInit) cliList.push('-autoInit');
      if (Array.isArray(payload?.extraArgs)) {
        for (const a of payload.extraArgs) {
          const clean = String(a || '').trim();
          if (clean) cliList.push(clean);
        }
      }
      atomicWriteFileSync(paramsPath, `${Array.from(new Set(cliList)).join('\n')}\n`, 'utf8');
      writtenFiles.push(paramsPath);
    }

    return { writtenFiles };
  }

  isRealArmaGameServerExecutable(name = '', exePath = '') {
    const cleanName = path.basename(String(name || exePath || '')).trim().toLowerCase();
    const cleanPath = String(exePath || '').trim().toLowerCase();
    if (!cleanName) return false;
    // Строго исключаем собственные процессы панели/сервера/ноды и любые утилиты
    if (
      /commander|electron|panel|admin|launcher|updater|helper|battleye|bec|watchdog|node\.exe/i.test(cleanName) ||
      /\\arma-commander(-server|-node)?\\/i.test(cleanPath) ||
      /\/arma-commander(-server|-node)?\//i.test(cleanPath)
    ) {
      return false;
    }
    const allowedExact = new Set([
      'arma3server_x64.exe',
      'arma3server.exe',
      'arma3server_x64',
      'arma3server',
      'arma2oaserver.exe',
      'arma2oaserver',
      'arma2server.exe',
      'arma2server',
      'armareforgerserver.exe',
      'armareforgerserver',
    ]);
    return allowedExact.has(cleanName);
  }

  inferPortFromListeningUdp(listeningPorts = []) {
    const ports = Array.from(
      new Set(
        (Array.isArray(listeningPorts) ? listeningPorts : [])
          .map((p) => Number(p))
          .filter((p) => Number.isFinite(p) && p >= 1024 && p < 49152)
      )
    ).sort((a, b) => a - b);
    if (ports.length === 0) return 0;
    const portSet = new Set(ports);
    // Arma 3 / Arma 2 OA всегда открывают игровой порт P и Steam Query порт P+1 (или P+2)
    for (const p of ports) {
      if (portSet.has(p + 1) && (p >= 2000 && p <= 30000)) {
        return p;
      }
    }
    const preferred = ports.find((p) => p >= 2000 && p <= 30000);
    return preferred || ports[0] || 0;
  }

  async detectRunningArmaProcessesOnNode() {
    if (process.platform === 'win32') {
      // Используем точный список игровых бинарников Arma (НИКОГДА не захватываем Arma-Commander-Server.exe!)
      // + Win32 QueryFullProcessImageNameW (PROCESS_QUERY_LIMITED_INFORMATION = 0x1000),
      //   чтобы получать путь exe даже для серверов, запущенных от имени Администратора/службы
      // + Get-NetUDPEndpoint / netstat для определения реальных портов каждого PID.
      const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$allowed = @('arma3server_x64.exe','arma3server.exe','arma2oaserver.exe','arma2server.exe','armareforgerserver.exe')
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ArmaProcQuery {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool QueryFullProcessImageName(IntPtr hProcess, int flags, StringBuilder exeName, ref int size);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr hObject);
  public static string GetPath(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "";
    try {
      var sb = new StringBuilder(1024);
      int sz = sb.Capacity;
      if (QueryFullProcessImageName(h, 0, sb, ref sz)) return sb.ToString();
      return "";
    } finally { CloseHandle(h); }
  }
}
"@ | Out-Null

$udpMap = @{}
try {
  $eps = Get-NetUDPEndpoint
  foreach ($ep in $eps) {
    $opid = [int]$ep.OwningProcess
    if ($opid -gt 0) {
      if (-not $udpMap.ContainsKey($opid)) { $udpMap[$opid] = New-Object System.Collections.Generic.List[int] }
      $udpMap[$opid].Add([int]$ep.LocalPort)
    }
  }
} catch {}
if ($udpMap.Count -eq 0) {
  try {
    $lines = netstat -ano -p UDP
    foreach ($ln in $lines) {
      if ($ln -match 'UDP\\s+\\S+:(\\d+)\\s+\\S+\\s+(\\d+)') {
        $lport = [int]$Matches[1]
        $opid = [int]$Matches[2]
        if ($opid -gt 0) {
          if (-not $udpMap.ContainsKey($opid)) { $udpMap[$opid] = New-Object System.Collections.Generic.List[int] }
          $udpMap[$opid].Add($lport)
        }
      }
    }
  } catch {}
}

$procs = Get-CimInstance Win32_Process | Where-Object { $allowed -contains ($_.Name.ToLower()) }
$result = @()
foreach ($p in $procs) {
  $pidNum = [int]$p.ProcessId
  $exe = [string]$p.ExecutablePath
  if ([string]::IsNullOrWhiteSpace($exe)) {
    try { $exe = [ArmaProcQuery]::GetPath($pidNum) } catch {}
  }
  if ([string]::IsNullOrWhiteSpace($exe)) {
    try { $exe = (Get-Process -Id $pidNum -ErrorAction SilentlyContinue).Path } catch {}
  }
  $ports = @()
  if ($udpMap.ContainsKey($pidNum)) {
    $ports = @($udpMap[$pidNum] | Sort-Object -Unique)
  }
  $result += [PSCustomObject]@{
    ProcessId = $pidNum
    Name = [string]$p.Name
    ExecutablePath = [string]$exe
    CommandLine = [string]$p.CommandLine
    ListeningPorts = $ports
  }
}
if ($result.Count -eq 0) { '[]' } else { $result | ConvertTo-Json -Compress -Depth 4 }
`;
      const encodedPs = Buffer.from(psScript, 'utf16le').toString('base64');
      return await new Promise((resolve) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedPs],
          { windowsHide: true, timeout: 10000 },
          (err, stdout) => {
            if (err || !stdout || !stdout.trim()) return resolve([]);
            try {
              const parsed = JSON.parse(stdout.trim());
              const arr = Array.isArray(parsed) ? parsed : [parsed];
              resolve(
                arr
                  .filter((p) => p && Number(p.ProcessId) > 0 && this.isRealArmaGameServerExecutable(p.Name, p.ExecutablePath))
                  .map((p) => ({
                    pid: Number(p.ProcessId),
                    name: String(p.Name || ''),
                    exePath: String(p.ExecutablePath || ''),
                    commandLine: String(p.CommandLine || ''),
                    listeningPorts: Array.isArray(p.ListeningPorts)
                      ? p.ListeningPorts.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)
                      : [],
                  }))
              );
            } catch {
              resolve([]);
            }
          }
        );
      });
    }
    const out = [];
    try {
      for (const entry of fs.readdirSync('/proc', { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        try {
          const cmd = fs.readFileSync(`/proc/${entry.name}/cmdline`).toString('utf8').replace(/\0+/g, ' ').trim();
          let exePath = '';
          try { exePath = fs.readlinkSync(`/proc/${entry.name}/exe`); } catch {}
          const procName = path.basename(exePath || cmd.split(/\s+/)[0] || '');
          if (!this.isRealArmaGameServerExecutable(procName, exePath)) continue;
          out.push({ pid: Number(entry.name), name: procName, exePath, commandLine: cmd, listeningPorts: [] });
        } catch {}
      }
    } catch {}
    return out;
  }

  async readServerConfigsOnNode(payload) {
    let installPath = String(payload?.installPath || payload?.install_path || '').trim();
    const serverId = String(payload?.serverId || payload?.id || '').trim();
    const gameType = payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3';
    const runningProcs = await this.detectRunningArmaProcessesOnNode();
    const normInstall = installPath.replace(/[\\/]+$/, '').toLowerCase();
    const targetPort = Number(payload?.port) || 0;

    const matchedProc =
      runningProcs.find((p) => {
        if (normInstall && p.exePath) {
          const procDir = path.dirname(p.exePath).replace(/[\\/]+$/, '').toLowerCase();
          if (procDir === normInstall) return true;
        }
        if (targetPort && p.commandLine.toLowerCase().includes(`-port=${targetPort}`)) return true;
        return false;
      }) || (!installPath && runningProcs.length === 1 ? runningProcs[0] : null);

    if (!installPath && matchedProc?.exePath) {
      installPath = path.dirname(matchedProc.exePath);
    }

    if (!installPath || !fs.existsSync(installPath)) {
      return {
        success: false,
        message: installPath
          ? `Папка сервера "${installPath}" не найдена на ноде.`
          : 'Не указан путь к серверу и не найдено запущенных процессов Arma Server.',
        data: null,
      };
    }

    const parsedCli = matchedProc?.commandLine ? parseProcessCmdLineArgsCjs(matchedProc.commandLine) : null;
    const configRel = String(parsedCli?.configFile || payload?.configFile || 'server.cfg').trim();
    const basicRel = String(parsedCli?.basicCfgFile || payload?.basicCfgFile || 'basic.cfg').trim();
    const profilesRel = String(parsedCli?.profilesPath || payload?.profilesPath || 'profiles').trim();
    const beRel = String(parsedCli?.bePath || payload?.bePath || 'battleye').trim();
    const resolveOnInstall = (rel) => (path.isAbsolute(rel) ? rel : path.join(installPath, rel));

    const readFiles = [];
    const serverCfgPath =
      [resolveOnInstall(configRel), path.join(installPath, 'server.cfg'), path.join(installPath, 'cfg', 'server.cfg')]
        .find((p) => fs.existsSync(p)) || '';
    let rawServerCfgText = '';
    let parsedServerCfg = { detailedPartial: {}, missions: [] };
    if (serverCfgPath) {
      rawServerCfgText = fs.readFileSync(serverCfgPath, 'utf8');
      parsedServerCfg = parseServerCfgContentCjs(rawServerCfgText);
      readFiles.push(serverCfgPath);
    }

    const basicCfgPath =
      [resolveOnInstall(basicRel), path.join(installPath, 'basic.cfg'), path.join(installPath, 'cfg', 'basic.cfg')]
        .find((p) => fs.existsSync(p)) || '';
    let rawBasicCfgText = '';
    let parsedBasicCfg = {};
    if (basicCfgPath) {
      rawBasicCfgText = fs.readFileSync(basicCfgPath, 'utf8');
      parsedBasicCfg = parseBasicCfgContentCjs(rawBasicCfgText);
      readFiles.push(basicCfgPath);
    }

    const profilesDir = resolveOnInstall(profilesRel);
    const beCfgPath =
      [
        path.join(resolveOnInstall(beRel), 'BEServer_x64.cfg'),
        path.join(resolveOnInstall(beRel), 'BEServer.cfg'),
        path.join(profilesDir, 'BattlEye', 'BEServer_x64.cfg'),
        path.join(profilesDir, 'BattlEye', 'BEServer.cfg'),
        path.join(installPath, 'battleye', 'BEServer_x64.cfg'),
        path.join(installPath, 'battleye', 'BEServer.cfg'),
      ].find((p) => fs.existsSync(p)) || '';
    let parsedBe = {};
    if (beCfgPath) {
      parsedBe = parseBeServerCfgContentCjs(fs.readFileSync(beCfgPath, 'utf8'));
      readFiles.push(beCfgPath);
    }

    if (readFiles.length === 0 && !matchedProc) {
      return {
        success: false,
        message: `В папке "${installPath}" не найдены файлы server.cfg / basic.cfg / BEServer*.cfg.`,
        data: { installPath, readFiles: [] },
      };
    }

    const port = parsedCli?.port || targetPort || 2302;
    const rconPort = parsedBe.rconPort || Number(payload?.rconPort) || port + 4;
    const rconPassword = parsedBe.rconPassword || '';

    if (matchedProc && serverId && !this.activeServers.has(serverId)) {
      this.activeServers.set(serverId, {
        pid: matchedProc.pid,
        child: null,
        hcPids: [],
        config: { serverId, installPath, gameType, port, rconPort, rconPassword },
      });
      this.saveRunningServersState();
      this.onStatusChange(this.getSummary());
    }

    return {
      success: true,
      message: `Считано файлов конфигурации: ${readFiles.length}${matchedProc ? ` (обнаружен процесс PID ${matchedProc.pid})` : ''}.`,
      data: {
        installPath,
        gameType: matchedProc?.name.toLowerCase().includes('arma2oa') || gameType === 'arma2oa' ? 'arma2oa' : 'arma3',
        configFile: serverCfgPath ? path.relative(installPath, serverCfgPath) || configRel : configRel,
        basicCfgFile: basicCfgPath ? path.relative(installPath, basicCfgPath) || basicRel : basicRel,
        profilesPath: profilesRel,
        bePath: beCfgPath
          ? beCfgPath.toLowerCase().startsWith(installPath.toLowerCase())
            ? path.relative(installPath, path.dirname(beCfgPath)) || beRel
            : path.dirname(beCfgPath)
          : beRel,
        port,
        queryPort: port + 1,
        rconPort,
        rconPassword,
        maxPlayers: parsedServerCfg.maxPlayers,
        mods: parsedCli?.mods || [],
        serverMods: parsedCli?.serverMods || [],
        extraArgs: parsedCli?.extraArgs || [],
        detailedSettings: {
          ...parsedServerCfg.detailedPartial,
          ...(rconPassword ? { rconPassword } : {}),
          ...(parsedCli?.mods ? { loadMods: parsedCli.mods.join('; ') } : {}),
          ...(parsedCli?.serverMods ? { loadServerMods: parsedCli.serverMods.join('; ') } : {}),
          ...(parsedCli?.fpsLimit !== undefined ? { serverFpsLimit: parsedCli.fpsLimit } : {}),
          ...(parsedCli?.extraArgs?.length ? { additionalServerStartupParams: parsedCli.extraArgs.join(' ') } : {}),
        },
        basicCfgSettings: parsedBasicCfg,
        missions: parsedServerCfg.missions,
        cliFlags: parsedCli?.cliPartial || {},
        rawServerCfgText,
        rawBasicCfgText,
        readFiles,
        processDetected: matchedProc || null,
      },
    };
  }

  async handleCommand(cmd) {
    const { commandId, action, payload } = cmd;
    let res = { success: false, message: 'Unknown command', data: null };

    try {
      if (action === 'validate_paths') {
        const installPath = String(payload?.installPath || '');
        const modsPath = String(payload?.modsPath || '');
        const gameType = payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3';
        const profile = GAME_PROFILES[gameType];
        const installExists = installPath ? fs.existsSync(installPath) : false;
        const serverExeExists = installPath
          ? fs.existsSync(path.join(installPath, profile.serverExe))
          : false;
        const modsExists = modsPath ? fs.existsSync(modsPath) : true;
        const ok = installExists && serverExeExists && modsExists;
        res = {
          success: ok,
          message: ok ? 'Пути сервера валидны.' : 'Указанные пути не найдены на узле.',
          data: { installExists, serverExeExists, modsExists, expectedExe: profile.serverExe },
        };
      } else if (action === 'start_server') {
        const serverId = String(payload?.serverId || payload?.id || 'default');
        const existing = this.activeServers.get(serverId);
        if (existing && existing.pid && isProcessAliveByPid(existing.pid)) {
          res = {
            success: true,
            message: `Сервер ${serverId} уже работает (PID: ${existing.pid}).`,
            data: { pid: existing.pid, serverId },
          };
        } else {
          if (payload?.detailedSettings && payload.detailedSettings.manageCfgs !== false) {
            try {
              this.writeServerConfigsOnNode(payload);
            } catch {}
          }
          const pid = await this.spawnDetachedServerProcess(serverId, payload || {});
          res = {
            success: true,
            message: `Сервер ${serverId} запущен (PID: ${pid}).`,
            data: { pid, serverId },
          };
        }
      } else if (action === 'stop_server') {
        const serverId = String(payload?.serverId || payload?.id || 'default');
        const entry = this.activeServers.get(serverId);
        const targetPid = entry?.pid || entry?.child?.pid;
        if (targetPid) {
          if (process.platform === 'win32') {
            await new Promise((r) =>
              execFile('taskkill', ['/pid', String(targetPid), '/f', '/t'], () => r())
            );
          } else {
            try {
              process.kill(targetPid, 'SIGTERM');
            } catch {}
          }
        }
        if (Array.isArray(entry?.hcPids)) {
          for (const hcPid of entry.hcPids) {
            if (process.platform === 'win32') {
              await new Promise((r) =>
                execFile('taskkill', ['/pid', String(hcPid), '/f'], () => r())
              );
            } else {
              try {
                process.kill(hcPid, 'SIGTERM');
              } catch {}
            }
          }
        }
        this.activeServers.delete(serverId);
        this.saveRunningServersState();
        this.onStatusChange(this.getSummary());
        res = {
          success: true,
          message: `Сервер ${serverId} остановлен.`,
          data: { serverId },
        };
      } else if (action === 'restart_server') {
        await this.handleCommand({ commandId: `${commandId}-stop`, action: 'stop_server', payload });
        return await this.handleCommand({ commandId, action: 'start_server', payload });
      } else if (action === 'sync_start_servers') {
        const list = Array.isArray(payload)
          ? payload
          : Array.isArray(payload?.servers)
          ? payload.servers
          : [];
        const startedIds = [];
        const skippedAlreadyRunningIds = [];
        for (const cfg of list) {
          const srvId = String(cfg?.serverId || cfg?.id || '').trim();
          if (!srvId) continue;
          const existing = this.activeServers.get(srvId);
          if (existing && existing.pid && isProcessAliveByPid(existing.pid)) {
            skippedAlreadyRunningIds.push(srvId);
            continue;
          }
          const installPath = String(cfg?.installPath || cfg?.install_path || '').trim();
          if (installPath && fs.existsSync(installPath)) {
            await this.spawnDetachedServerProcess(srvId, cfg);
            startedIds.push(srvId);
          }
        }
        this.saveRunningServersState();
        this.onStatusChange(this.getSummary());
        res = {
          success: true,
          message: `Автостарт синхронизирован (запущено: ${startedIds.length}, уже работало: ${skippedAlreadyRunningIds.length}).`,
          data: { startedIds, skippedAlreadyRunningIds },
        };
      } else if (action === 'apply_server_cfg') {
        const writeRes = this.writeServerConfigsOnNode(payload || {});
        res = {
          success: writeRes.writtenFiles.length > 0 || !writeRes.skippedReason,
          message:
            writeRes.skippedReason ||
            `Конфигурационные файлы записаны на узле (${writeRes.writtenFiles.length}).`,
          data: writeRes,
        };
      } else if (action === 'read_server_cfg') {
        res = await this.readServerConfigsOnNode(payload || {});
      } else if (action === 'scan_missions') {
        const installPath = String(payload?.installPath || '').trim();
        const mpmissionsDir = installPath ? path.join(installPath, 'mpmissions') : '';
        const missions = [];
        if (mpmissionsDir && fs.existsSync(mpmissionsDir)) {
          for (const entry of fs.readdirSync(mpmissionsDir, { withFileTypes: true })) {
            const full = path.join(mpmissionsDir, entry.name);
            if (entry.isFile() && entry.name.toLowerCase().endsWith('.pbo')) {
              const template = entry.name.slice(0, -4);
              const parts = template.split('.');
              const stat = fs.statSync(full);
              missions.push({
                template,
                fileName: entry.name,
                map: parts.length > 1 ? parts[parts.length - 1] : 'Unknown',
                sizeBytes: stat.size,
                updatedAt: stat.mtime.toISOString(),
              });
            }
          }
        }
        res = {
          success: true,
          message: `Найдено миссий: ${missions.length}`,
          data: { mpmissionsDir, missions },
        };
      } else if (action === 'scan_rpt_logs') {
        const installPath = String(payload?.installPath || '').trim();
        const profilesRel = String(payload?.profilesPath || 'profiles').trim();
        const baseDir = path.isAbsolute(profilesRel)
          ? profilesRel
          : installPath
          ? path.join(installPath, profilesRel)
          : '';
        const files = [];
        const walk = (dir, depth) => {
          if (depth > 2 || !dir || !fs.existsSync(dir)) return;
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isFile() && /\.(rpt|log)$/i.test(entry.name)) {
              const stat = fs.statSync(full);
              files.push({
                name: path.relative(baseDir, full),
                fullPath: full,
                sizeBytes: stat.size,
                updatedAt: stat.mtime.toISOString(),
              });
            } else if (entry.isDirectory()) {
              walk(full, depth + 1);
            }
          }
        };
        try {
          walk(baseDir, 0);
        } catch {}
        files.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        res = {
          success: true,
          message: `Найдено RPT/лог-файлов: ${files.length}`,
          data: { baseDir, files: files.slice(0, 50) },
        };
      } else if (action === 'read_rpt_log' || action === 'scan_be_filter_logs') {
        const filePath = String(payload?.filePath || '').trim();
        const tailLines = Math.min(2000, Math.max(50, Number(payload?.tailLines) || 400));
        if (filePath) {
          if (!fs.existsSync(filePath)) {
            res = { success: false, message: `Файл "${filePath}" не найден на ноде.`, data: null };
          } else {
            const { lines, totalBytes } = readFileTailBounded(filePath, tailLines, 131072);
            res = {
              success: true,
              message: `Прочитано строк: ${lines.length} (${Math.round(totalBytes / 1024)} КБ).`,
              data: {
                filePath,
                totalLines: lines.length,
                sizeBytes: totalBytes,
                content: lines.join('\n'),
              },
            };
          }
        } else {
          const installPath = String(payload?.installPath || '').trim();
          const beRel = String(payload?.bePath || 'battleye').trim();
          const baseDir = path.isAbsolute(beRel)
            ? beRel
            : installPath
            ? path.join(installPath, beRel)
            : '';
          const files = [];
          if (baseDir && fs.existsSync(baseDir)) {
            for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
              if (entry.isFile() && /\.(log|txt)$/i.test(entry.name) && !/^BEServer.*\.cfg$/i.test(entry.name)) {
                const full = path.join(baseDir, entry.name);
                const stat = fs.statSync(full);
                files.push({
                  name: entry.name,
                  fullPath: full,
                  sizeBytes: stat.size,
                  updatedAt: stat.mtime.toISOString(),
                });
              }
            }
          }
          res = {
            success: true,
            message: `Найдено файлов BattlEye: ${files.length}`,
            data: { baseDir, files },
          };
        }
      } else if (action === 'delete_log_file') {
        const filePath = String(payload?.filePath || '').trim();
        if (!filePath || !/\.(rpt|log|mdmp|bidmp)$/i.test(filePath) || !fs.existsSync(filePath)) {
          res = { success: false, message: 'Файл лога недоступен для удаления.', data: null };
        } else {
          fs.unlinkSync(filePath);
          res = {
            success: true,
            message: `Файл ${path.basename(filePath)} удален.`,
            data: { deleted: filePath },
          };
        }
      } else if (action === 'scan_local_mods' || action === 'check_mods_updates') {
        const modsPath = String(payload?.modsPath || payload?.installPath || '').trim();
        const installedModFolders = [];
        const mods = [];
        if (modsPath && fs.existsSync(modsPath)) {
          for (const entry of fs.readdirSync(modsPath, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name.startsWith('@')) {
              installedModFolders.push(entry.name);
              mods.push({
                name: entry.name,
                folderName: entry.name,
                path: path.join(modsPath, entry.name),
                source: 'local',
              });
            }
          }
        }
        res = {
          success: true,
          message: `Найдено локальных папок модов: ${installedModFolders.length}`,
          data: { installedModFolders, mods, bikeyCount: installedModFolders.length },
        };
      } else if (action === 'check_game_updates') {
        const installPath = String(payload?.installPath || '').trim();
        const gameType = payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3';
        const profile = GAME_PROFILES[gameType];
        const exeExists = Boolean(installPath && fs.existsSync(path.join(installPath, profile.serverExe)));
        res = {
          success: true,
          message: exeExists
            ? `Файлы сервера ${profile.serverExe} проверены.`
            : `Исполняемый файл ${profile.serverExe} не найден.`,
          data: {
            nodeId: this.nodeId,
            steamAppId: profile.steamAppId,
            expectedExe: profile.serverExe,
            installExists: Boolean(installPath && fs.existsSync(installPath)),
            exeExists,
          },
        };
      } else if (action === 'check_environment') {
        res = {
          success: true,
          message: `Диагностика среды узла ${this.nodeId} выполнена.`,
          data: {
            nodeId: this.nodeId,
            platform: process.platform,
            arch: os.arch(),
            cpuModel: os.cpus()[0]?.model || 'CPU',
            cpuThreads: os.cpus().length,
            totalRamGb: Math.round((os.totalmem() / (1024 * 1024 * 1024)) * 10) / 10,
          },
        };
      } else if (action === 'start_hc') {
        const serverId = String(payload?.serverId || payload?.id || 'default');
        const installPath = String(payload?.installPath || '').trim();
        const count = Math.max(1, Number(payload?.count) || 1);
        const gameType = payload?.gameType === 'arma2oa' ? 'arma2oa' : 'arma3';
        const profile = GAME_PROFILES[gameType];
        const hcExe = path.join(installPath, profile.hcExe);
        const startedPids = [];
        if (installPath && fs.existsSync(hcExe)) {
          for (let i = 0; i < count; i++) {
            const child = spawn(
              hcExe,
              ['-client', '-connect=127.0.0.1', `-port=${Number(payload?.port) || 2302}`],
              { cwd: installPath, detached: true, windowsHide: true, stdio: 'ignore' }
            );
            child.unref();
            if (child.pid) startedPids.push(child.pid);
          }
          const cur = this.activeServers.get(serverId);
          if (cur) {
            cur.hcPids = [...(cur.hcPids || []), ...startedPids];
            this.saveRunningServersState();
          }
        }
        res = {
          success: true,
          message: `Запущено Headless Client: ${startedPids.length}`,
          data: { serverId, startedCount: startedPids.length, pids: startedPids },
        };
      } else if (action === 'discover_existing_servers') {
        res = await this.discoverExistingServersOnNode(payload || {});
      } else if (action === 'attach_existing_server') {
        res = await this.attachExistingServerOnNode(payload || {});
      } else if (action === 'detach_server') {
        res = this.detachServerOnNode(payload || {});
      } else if (action === 'install_clean_server') {
        res = await this.installCleanServerOnNode(payload || {});
      } else if (action === 'update_game') {
        res = await this.updateGameOnNode(payload || {});
      } else if (action === 'update_mods') {
        res = await this.updateModsOnNode(payload || {});
      } else if (action === 'submit_steam_guard') {
        const code = String(payload?.code || '').trim();
        if (!code) {
          res = { success: false, message: 'Пустой код Steam Guard.', data: null };
        } else if (this.activeSteamCmdChild && this.activeSteamCmdChild.stdin && !this.activeSteamCmdChild.killed) {
          this.activeSteamCmdChild.stdin.write(`${code}\n`);
          this.emitNodeEvent({
            event: 'steamcmd_log',
            line: '[SteamCMD] Код Steam Guard отправлен в процесс...',
          });
          res = { success: true, message: 'Код Steam Guard отправлен в активный процесс SteamCMD.', data: null };
        } else {
          res = { success: false, message: 'Нет активного процесса SteamCMD, ожидающего код Steam Guard.', data: null };
        }
      } else if (action === 'sync_keys_strict') {
        const installPath = String(payload?.installPath || '').trim();
        const modsPath = String(payload?.modsPath || installPath).trim();
        const modList = Array.isArray(payload?.mods) ? payload.mods : [];
        const synced = this.syncModKeysOnNode(installPath, modsPath, modList);
        res = {
          success: true,
          message: `Синхронизация ключей .bikey завершена (скопировано ключей: ${synced.copiedCount}).`,
          data: synced,
        };
      } else {
        res = {
          success: true,
          message: `Команда ${action} выполнена на узле ${this.nodeId}.`,
          data: payload || {},
        };
      }
    } catch (err) {
      res = {
        success: false,
        message: err?.message || String(err),
        data: null,
      };
    }

    const resultPayload = {
      type: 'result',
      commandId,
      success: res.success,
      message: res.message,
      data: res.data,
    };

    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.transport !== 'http') {
      this.send(resultPayload);
    } else {
      if (this.pendingHttpResults.length >= 50) {
        this.pendingHttpResults.shift();
      }
      this.pendingHttpResults.push(resultPayload);
    }
  }

  parseArmaCommandLine(cmdLine = '') {
    const raw = String(cmdLine || '');
    const extractFlag = (flagName) => {
      // Поддержка обоих форматов Arma: "-mod=@A;@B" (целый аргумент в кавычках) и -mod="@A;@B" / -mod=@A;@B
      const wholeQuotedRe = new RegExp(`["']-${flagName}=([^"']+)["']`, 'i');
      const mWhole = raw.match(wholeQuotedRe);
      if (mWhole) return String(mWhole[1] || '').trim();
      const re = new RegExp(`-${flagName}=(?:"([^"]+)"|'([^']+)'|([^\\s"']+))`, 'i');
      const m = raw.match(re);
      return m ? String(m[1] || m[2] || m[3] || '').trim() : '';
    };
    const portStr = extractFlag('port');
    const modRaw = extractFlag('mod');
    const serverModRaw = extractFlag('serverMod');
    return {
      port: portStr ? Number(portStr) || 2302 : 2302,
      configFile: extractFlag('config') || 'server.cfg',
      basicCfgFile: extractFlag('cfg') || 'basic.cfg',
      profilesPath: extractFlag('profiles') || 'profiles',
      bePath: extractFlag('bepath') || '',
      mods: modRaw ? modRaw.split(';').map((s) => s.trim()).filter(Boolean) : [],
      serverMods: serverModRaw ? serverModRaw.split(';').map((s) => s.trim()).filter(Boolean) : [],
    };
  }

  async discoverExistingServersOnNode(payload = {}) {
    const runningProcs = await this.detectRunningArmaProcessesOnNode();
    const discovered = [];
    const seenKeys = new Set();

    const findAttachedServerId = (pid, installPath) => {
      const normPath = String(installPath || '').replace(/[\\/]+$/, '').toLowerCase();
      for (const [srvId, entry] of this.activeServers.entries()) {
        if (pid && Number(entry?.pid) === Number(pid)) return srvId;
        const ePath = String(entry?.installPath || entry?.config?.installPath || '')
          .replace(/[\\/]+$/, '')
          .toLowerCase();
        if (normPath && ePath && ePath === normPath) return srvId;
      }
      return null;
    };

    // 1. Все запущенные игровые процессы Arma 3 / Arma 2 OA / Arma Reforger на ноде
    for (const proc of runningProcs) {
      if (!this.isRealArmaGameServerExecutable(proc.name, proc.exePath)) continue;
      const installPath = proc.exePath ? path.dirname(proc.exePath) : '';
      const hasCommandLine = Boolean(String(proc.commandLine || '').trim());
      const parsedCli = this.parseArmaCommandLine(proc.commandLine);
      const hasExplicitCliPort = /-port=\d+/i.test(String(proc.commandLine || ''));
      const inferredUdpPort = this.inferPortFromListeningUdp(proc.listeningPorts);
      const detectedPort = hasExplicitCliPort
        ? parsedCli.port
        : inferredUdpPort || parsedCli.port || 2302;
      const isArma2 = /arma2/i.test(proc.name) || /arma2/i.test(proc.exePath);
      const isReforger = /reforger/i.test(proc.name) || /reforger/i.test(proc.exePath);
      const gameType = isArma2 ? 'arma2oa' : isReforger ? 'reforger' : 'arma3';
      let imported = null;
      if (installPath && fs.existsSync(installPath)) {
        const readRes = await this.readServerConfigsOnNode({
          installPath,
          gameType,
          port: detectedPort,
          configFile: parsedCli.configFile,
          basicCfgFile: parsedCli.basicCfgFile,
          profilesPath: parsedCli.profilesPath,
          bePath: parsedCli.bePath,
        }).catch(() => null);
        if (readRes?.success) imported = readRes.data;
      }
      const key = `pid:${proc.pid}|${installPath.toLowerCase()}|${detectedPort}`;
      seenKeys.add(key);
      if (installPath) seenKeys.add(`dir:${installPath.replace(/[\\/]+$/, '').toLowerCase()}`);

      discovered.push({
        source: 'running_process',
        running: true,
        pid: proc.pid,
        executable: proc.name || (isArma2 ? 'arma2oaserver.exe' : isReforger ? 'ArmaReforgerServer.exe' : 'arma3server_x64.exe'),
        exePath: proc.exePath,
        commandLine: proc.commandLine,
        accessLimited: !installPath || !hasCommandLine,
        listeningPorts: Array.isArray(proc.listeningPorts) ? proc.listeningPorts : [],
        installPath,
        modsPath: installPath,
        gameType,
        port: detectedPort,
        rconPort: Number(imported?.rconPort) || detectedPort + 4,
        rconPassword: String(imported?.rconPassword || ''),
        hostname: String(imported?.detailedSettings?.serverName || ''),
        maxPlayers: Number(imported?.detailedSettings?.playerLimit) || 64,
        configFile: parsedCli.configFile,
        basicCfgFile: parsedCli.basicCfgFile,
        profilesPath: parsedCli.profilesPath,
        bePath: parsedCli.bePath || imported?.bePath || '',
        mods: parsedCli.mods,
        serverMods: parsedCli.serverMods,
        attachedServerId: findAttachedServerId(proc.pid, installPath),
      });
    }

    // 2. Опциональное сканирование указанных каталогов на диске (для установленных, но остановленных серверов)
    const rawScanPaths = Array.isArray(payload.scanPaths) ? payload.scanPaths : [];
    const candidateDirs = [];
    for (const p of rawScanPaths) {
      const trimmed = String(p || '').trim();
      if (!trimmed || !fs.existsSync(trimmed)) continue;
      candidateDirs.push(trimmed);
      try {
        for (const entry of fs.readdirSync(trimmed, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            candidateDirs.push(path.join(trimmed, entry.name));
          }
        }
      } catch {}
    }

    const exeCandidates = [
      { file: 'arma3server_x64.exe', gameType: 'arma3' },
      { file: 'arma3server.exe', gameType: 'arma3' },
      { file: 'arma3server_x64', gameType: 'arma3' },
      { file: 'arma3server', gameType: 'arma3' },
      { file: 'arma2oaserver.exe', gameType: 'arma2oa' },
      { file: 'arma2oaserver', gameType: 'arma2oa' },
    ];

    for (const dir of candidateDirs) {
      const normDir = dir.replace(/[\\/]+$/, '').toLowerCase();
      if (seenKeys.has(`dir:${normDir}`)) continue;
      const foundExe = exeCandidates.find((c) => fs.existsSync(path.join(dir, c.file)));
      if (!foundExe) continue;
      seenKeys.add(`dir:${normDir}`);

      const readRes = await this.readServerConfigsOnNode({
        installPath: dir,
        gameType: foundExe.gameType,
      }).catch(() => null);
      const imported = readRes?.success ? readRes.data : null;

      let localMods = [];
      try {
        localMods = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isDirectory() && d.name.startsWith('@'))
          .map((d) => d.name);
      } catch {}

      discovered.push({
        source: 'installed_folder',
        running: false,
        pid: null,
        executable: foundExe.file,
        exePath: path.join(dir, foundExe.file),
        commandLine: '',
        installPath: dir,
        modsPath: dir,
        gameType: foundExe.gameType,
        port: Number(imported?.port) || 2302,
        rconPort: Number(imported?.rconPort) || 2306,
        rconPassword: String(imported?.rconPassword || ''),
        hostname: String(imported?.detailedSettings?.serverName || path.basename(dir)),
        maxPlayers: Number(imported?.detailedSettings?.playerLimit) || 64,
        configFile: String(imported?.configFile || 'server.cfg'),
        basicCfgFile: String(imported?.basicCfgFile || 'basic.cfg'),
        profilesPath: String(imported?.profilesPath || 'profiles'),
        bePath: String(imported?.bePath || ''),
        mods: localMods,
        serverMods: [],
        attachedServerId: findAttachedServerId(null, dir),
      });
    }

    return {
      success: true,
      message: `Обнаружено серверов на ноде "${this.nodeId}": ${discovered.length} (запущено: ${discovered.filter((d) => d.running).length}).`,
      data: {
        nodeId: this.nodeId,
        servers: discovered,
      },
    };
  }

  async attachExistingServerOnNode(payload = {}) {
    const serverId = String(payload.serverId || payload.id || '').trim();
    let installPath = String(payload.installPath || '').trim();
    const requestedPid = Number(payload.pid) || 0;
    const targetPort = Number(payload.port) || 0;
    if (!serverId) {
      return { success: false, message: 'Не указан serverId для подключения сервера.', data: null };
    }

    const runningProcs = await this.detectRunningArmaProcessesOnNode();
    const normInstall = installPath.replace(/[\\/]+$/, '').toLowerCase();

    const matchedProc =
      runningProcs.find((p) => requestedPid > 0 && Number(p.pid) === requestedPid) ||
      runningProcs.find((p) => {
        if (normInstall && p.exePath) {
          const procDir = path.dirname(p.exePath).replace(/[\\/]+$/, '').toLowerCase();
          if (procDir === normInstall) {
            if (!targetPort || p.commandLine.toLowerCase().includes(`-port=${targetPort}`)) return true;
          }
        }
        return false;
      }) ||
      runningProcs.find((p) => {
        if (!targetPort) return false;
        if (p.commandLine.toLowerCase().includes(`-port=${targetPort}`)) return true;
        if (Array.isArray(p.listeningPorts) && p.listeningPorts.includes(targetPort)) return true;
        return false;
      }) ||
      null;

    // Если путь не был передан, пробуем автоматически взять его из найденного процесса
    if (!installPath && matchedProc?.exePath) {
      installPath = path.dirname(matchedProc.exePath);
    }

    const attachedPid =
      matchedProc && isProcessAliveByPid(matchedProc.pid)
        ? matchedProc.pid
        : requestedPid > 0 && isProcessAliveByPid(requestedPid)
        ? requestedPid
        : null;

    if (installPath && !fs.existsSync(installPath)) {
      return {
        success: false,
        message: `Папка сервера "${installPath}" не найдена на ноде "${this.nodeId}".`,
        data: null,
      };
    }

    if (!installPath && !attachedPid) {
      return {
        success: false,
        message: `Не указана папка сервера (installPath) и не найден активный процесс PID на ноде "${this.nodeId}".`,
        data: null,
      };
    }

    const parsedCli = matchedProc?.commandLine ? this.parseArmaCommandLine(matchedProc.commandLine) : null;
    const hasExplicitCliPort = Boolean(matchedProc?.commandLine && /-port=\d+/i.test(matchedProc.commandLine));
    const inferredUdpPort = matchedProc ? this.inferPortFromListeningUdp(matchedProc.listeningPorts) : 0;
    const resolvedPort = hasExplicitCliPort
      ? parsedCli.port
      : Number(payload.port) || inferredUdpPort || 2302;

    let readRes = null;
    if (installPath && fs.existsSync(installPath)) {
      readRes = await this.readServerConfigsOnNode({
        ...payload,
        serverId,
        installPath,
        port: resolvedPort,
        configFile: payload.configFile || parsedCli?.configFile || 'server.cfg',
        basicCfgFile: payload.basicCfgFile || parsedCli?.basicCfgFile || 'basic.cfg',
        profilesPath: payload.profilesPath || parsedCli?.profilesPath || 'profiles',
        bePath: payload.bePath || parsedCli?.bePath || '',
      }).catch(() => null);
    }

    const rawGameHint = String(payload.gameType || matchedProc?.name || '').toLowerCase();
    const gameType = rawGameHint.includes('arma2')
      ? 'arma2oa'
      : rawGameHint.includes('reforger')
      ? 'reforger'
      : 'arma3';
    const profile = GAME_PROFILES[gameType] || GAME_PROFILES.arma3;
    const resolvedExe = String(payload.executable || matchedProc?.name || profile.serverExe).trim();

    if (attachedPid) {
      const serverCfgPayload = {
        ...payload,
        serverId,
        installPath,
        modsPath: String(payload.modsPath || installPath || ''),
        gameType,
        executable: resolvedExe,
        port: resolvedPort,
        autoRestart: payload.isAutoStart !== false && Boolean(installPath),
        mods: Array.isArray(payload.mods) && payload.mods.length > 0 ? payload.mods : (parsedCli?.mods || []),
        serverMods: Array.isArray(payload.serverMods) && payload.serverMods.length > 0 ? payload.serverMods : (parsedCli?.serverMods || []),
      };
      this.activeServers.set(serverId, {
        pid: attachedPid,
        child: null,
        installPath,
        modsPath: String(payload.modsPath || installPath || ''),
        gameType,
        port: resolvedPort,
        executable: resolvedExe,
        config: serverCfgPayload,
        payload: serverCfgPayload,
        startedAt: new Date().toISOString(),
        attached: true,
        hcPids: [],
      });
      this.saveRunningServersState();
      this.onStatusChange(this.getSummary());
    }

    return {
      success: true,
      message: attachedPid
        ? installPath
          ? `Работающий сервер (PID ${attachedPid}) успешно подключён к Watchdog ноды "${this.nodeId}" без перезапуска.`
          : `Работающий сервер (PID ${attachedPid}) подключён к ноде "${this.nodeId}" по PID без перезапуска. Для обновления файлов и перезапуска укажите путь к папке сервера в настройках ноды (или запустите Ноду от имени Администратора).`
        : `Установленный сервер в "${installPath}" подключён к ноде "${this.nodeId}" (сейчас не запущен, готов к запуску и обновлению).`,
      data: {
        serverId,
        nodeId: this.nodeId,
        pid: attachedPid,
        running: Boolean(attachedPid),
        executable: resolvedExe,
        installPath,
        port: resolvedPort,
        importedConfig: {
          ...(readRes?.data || {}),
          mods: parsedCli?.mods || [],
          serverMods: parsedCli?.serverMods || [],
        },
      },
    };
  }

  detachServerOnNode(payload = {}) {
    const serverId = String(payload.serverId || payload.id || '').trim();
    const stopProcess = Boolean(payload.stopProcess);
    if (!serverId) {
      return { success: false, message: 'Не указан serverId.', data: null };
    }
    const existing = this.activeServers.get(serverId);
    if (existing) {
      if (stopProcess && existing.pid && isProcessAliveByPid(existing.pid)) {
        try {
          process.kill(existing.pid);
        } catch {}
      }
      this.activeServers.delete(serverId);
      this.saveRunningServersState();
      this.onStatusChange(this.getSummary());
    }
    // СТРОГО: никаких операций удаления файлов/папок на диске!
    return {
      success: true,
      message: `Сервер "${serverId}" отвязан от ноды "${this.nodeId}". Все файлы и конфиги на диске сохранены.`,
      data: { serverId, detached: true, filesDeleted: false },
    };
  }

  async ensureSteamCmdExecutable() {
    const envPath = String(process.env.STEAMCMD_PATH || '').trim();
    const isWin = process.platform === 'win32';
    const baseDataDir = path.dirname(this.stateFilePath || process.cwd());
    const managedDir = path.join(baseDataDir, 'steamcmd');
    const managedExe = path.join(managedDir, isWin ? 'steamcmd.exe' : 'steamcmd.sh');

    const candidates = [
      envPath,
      managedExe,
      ...(isWin
        ? [
            'C:\\steamcmd\\steamcmd.exe',
            'C:\\SteamCMD\\steamcmd.exe',
            'D:\\steamcmd\\steamcmd.exe',
            path.join(process.cwd(), 'steamcmd', 'steamcmd.exe'),
          ]
        : [
            '/usr/games/steamcmd',
            '/usr/bin/steamcmd',
            '/usr/local/bin/steamcmd',
            path.join(os.homedir(), 'steamcmd', 'steamcmd.sh'),
            '/opt/steamcmd/steamcmd.sh',
          ]),
    ].filter(Boolean);

    for (const c of candidates) {
      if (fs.existsSync(c)) {
        return c;
      }
    }

    // Автоматическая установка SteamCMD на ноду
    fs.mkdirSync(managedDir, { recursive: true });
    this.emitNodeEvent({
      event: 'steamcmd_log',
      line: `[SteamCMD] Утилита не найдена — выполняется автоматическая загрузка в ${managedDir}...`,
      percent: 2,
    });

    const downloadUrl = isWin
      ? 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip'
      : 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz';
    const archivePath = path.join(managedDir, isWin ? 'steamcmd.zip' : 'steamcmd_linux.tar.gz');

    await new Promise((resolve, reject) => {
      const download = (urlStr, depth = 0) => {
        if (depth > 5) return reject(new Error('Слишком много перенаправлений при загрузке SteamCMD.'));
        const mod = urlStr.startsWith('https') ? https : http;
        mod
          .get(urlStr, (resp) => {
            if (resp.statusCode >= 300 && resp.statusCode < 400 && resp.headers.location) {
              return download(resp.headers.location, depth + 1);
            }
            if (resp.statusCode !== 200) {
              return reject(new Error(`Ошибка загрузки SteamCMD: HTTP ${resp.statusCode}`));
            }
            const file = fs.createWriteStream(archivePath);
            resp.pipe(file);
            file.on('finish', () => file.close(() => resolve()));
            file.on('error', reject);
          })
          .on('error', reject);
      };
      download(downloadUrl);
    });

    await new Promise((resolve, reject) => {
      if (isWin) {
        execFile(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            `Expand-Archive -Path '${archivePath.replace(/'/g, "''")}' -DestinationPath '${managedDir.replace(/'/g, "''")}' -Force`,
          ],
          { windowsHide: true, timeout: 120000 },
          (err) => (err ? reject(err) : resolve())
        );
      } else {
        execFile('tar', ['-xzf', archivePath, '-C', managedDir], { timeout: 120000 }, (err) =>
          err ? reject(err) : resolve()
        );
      }
    });

    try {
      fs.unlinkSync(archivePath);
    } catch {}
    if (!fs.existsSync(managedExe)) {
      throw new Error(`Не удалось развернуть SteamCMD по пути ${managedExe}.`);
    }
    this.emitNodeEvent({
      event: 'steamcmd_log',
      line: `[SteamCMD] Готово: ${managedExe}`,
      percent: 5,
    });
    return managedExe;
  }

  async runSteamCmdOnNode(args = [], options = {}) {
    const serverId = String(options.serverId || '');
    const steamCmdExe = await this.ensureSteamCmdExecutable();
    const collectedLines = [];

    return await new Promise((resolve, reject) => {
      const child = spawn(steamCmdExe, args, {
        cwd: path.dirname(steamCmdExe),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.activeSteamCmdChild = child;

      const handleChunk = (chunk) => {
        const text = chunk.toString('utf8');
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        for (const line of lines) {
          collectedLines.push(line);
          if (collectedLines.length > 400) collectedLines.shift();

          let percent = undefined;
          const pctMatch = line.match(/progress:\s*(\d+(?:\.\d+)?)/i) || line.match(/(\d+(?:\.\d+)?)%/);
          if (pctMatch) {
            const parsedPct = Math.round(Number(pctMatch[1]));
            if (Number.isFinite(parsedPct) && parsedPct >= 0 && parsedPct <= 100) {
              percent = parsedPct;
            }
          }

          const needsGuard =
            /Steam Guard code|Two-factor code|set_steam_guard_code|Enter the current code/i.test(line);
          this.emitNodeEvent({
            event: needsGuard ? 'steam_guard_required' : 'steamcmd_log',
            serverId,
            line,
            percent,
            guardType: /mobile|two-factor/i.test(line) ? 'mobile' : 'email',
          });
        }
      };

      child.stdout.on('data', handleChunk);
      child.stderr.on('data', handleChunk);
      child.on('error', (err) => {
        if (this.activeSteamCmdChild === child) this.activeSteamCmdChild = null;
        reject(err);
      });
      child.on('close', (code) => {
        if (this.activeSteamCmdChild === child) this.activeSteamCmdChild = null;
        this.emitNodeEvent({
          event: 'steamcmd_log',
          serverId,
          line: `[SteamCMD] Процесс завершён с кодом ${code}.`,
          percent: code === 0 ? 100 : undefined,
        });
        resolve({ exitCode: code, lines: collectedLines });
      });
    });
  }

  syncModKeysOnNode(installPath, modsPath, modFolders = []) {
    const keysDir = installPath ? path.join(installPath, 'keys') : '';
    let copiedCount = 0;
    const copiedKeys = [];
    if (!keysDir || !installPath) return { copiedCount, copiedKeys };
    fs.mkdirSync(keysDir, { recursive: true });

    const scanTargets = [];
    const baseMods = modsPath || installPath;
    if (Array.isArray(modFolders) && modFolders.length > 0) {
      for (const m of modFolders) {
        const clean = String(m || '').trim();
        if (!clean) continue;
        scanTargets.push(path.isAbsolute(clean) ? clean : path.join(baseMods, clean));
      }
    } else if (baseMods && fs.existsSync(baseMods)) {
      for (const entry of fs.readdirSync(baseMods, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('@')) {
          scanTargets.push(path.join(baseMods, entry.name));
        }
      }
    }

    for (const modDir of scanTargets) {
      if (!fs.existsSync(modDir)) continue;
      const keySubDirs = [path.join(modDir, 'keys'), path.join(modDir, 'Keys'), path.join(modDir, 'key'), modDir];
      for (const kd of keySubDirs) {
        if (!fs.existsSync(kd)) continue;
        try {
          for (const entry of fs.readdirSync(kd, { withFileTypes: true })) {
            if (entry.isFile() && /\.bikey$/i.test(entry.name)) {
              const src = path.join(kd, entry.name);
              const dst = path.join(keysDir, entry.name);
              fs.copyFileSync(src, dst);
              copiedCount++;
              copiedKeys.push(entry.name);
            }
          }
        } catch {}
      }
    }
    return { copiedCount, copiedKeys };
  }

  async installCleanServerOnNode(payload = {}) {
    const serverId = String(payload.serverId || `server-clean-${Date.now()}`).trim();
    const installPath = String(payload.installPath || '').trim();
    const modsPath = String(payload.modsPath || installPath).trim();
    const gameType = String(payload.gameType || 'arma3').toLowerCase().includes('arma2') ? 'arma2oa' : 'arma3';
    const profile = GAME_PROFILES[gameType] || GAME_PROFILES.arma3;
    const appId = Number(payload.appId) || profile.steamAppId;
    const steamLogin = String(payload.steamLogin || 'anonymous').trim() || 'anonymous';
    const steamPassword = String(payload.steamPassword || '');
    const branch = String(payload.branch || 'public').trim();
    const branchPassword = String(payload.branchPassword || '').trim();

    if (!installPath) {
      return { success: false, message: 'Не указан путь установки сервера (installPath).', data: null };
    }

    fs.mkdirSync(installPath, { recursive: true });
    if (modsPath) fs.mkdirSync(modsPath, { recursive: true });

    this.emitNodeEvent({
      event: 'steamcmd_log',
      serverId,
      line: `[Установка] Подготовка чистой установки ${gameType} (AppID ${appId}) в "${installPath}"...`,
      percent: 5,
    });

    const args = ['+force_install_dir', installPath];
    if (steamLogin === 'anonymous') {
      args.push('+login', 'anonymous');
    } else if (steamPassword) {
      args.push('+login', steamLogin, steamPassword);
    } else {
      args.push('+login', steamLogin);
    }

    const appUpdateArgs = ['+app_update', String(appId)];
    if (branch && branch !== 'public') {
      appUpdateArgs.push('-beta', branch);
      if (branchPassword) {
        appUpdateArgs.push('-betapassword', branchPassword);
      }
    }
    if (payload.validate !== false) {
      appUpdateArgs.push('validate');
    }
    args.push(...appUpdateArgs, '+quit');

    const steamRes = await this.runSteamCmdOnNode(args, { serverId });
    if (steamRes.exitCode !== 0) {
      const tail = steamRes.lines.slice(-6).join(' | ');
      return {
        success: false,
        message: `SteamCMD завершился с ошибкой (код ${steamRes.exitCode}). ${tail}`,
        data: { exitCode: steamRes.exitCode, lines: steamRes.lines.slice(-40) },
      };
    }

    // Запись базовых конфигов (server.cfg, basic.cfg, BEServer*.cfg, profiles)
    const cfgWrite = this.writeServerConfigsOnNode({
      installPath,
      gameType,
      port: Number(payload.port) || 2302,
      rconPort: Number(payload.rconPort) || 2306,
      rconPassword: String(payload.rconPassword || ''),
      configFile: String(payload.configFile || 'server.cfg'),
      basicCfgFile: String(payload.basicCfgFile || 'basic.cfg'),
      profilesPath: String(payload.profilesPath || 'profiles'),
      bePath: String(payload.bePath || 'battleye'),
      detailedSettings: {
        serverName: String(payload.name || 'Arma Server'),
        playerLimit: Number(payload.maxPlayers) || 64,
        rconPassword: String(payload.rconPassword || ''),
        manageCfgs: true,
      },
    });

    // Опциональная установка начальных модов из Steam Workshop (для Arma 3)
    const installedMods = [];
    const workshopIds = Array.isArray(payload.workshopModIds)
      ? payload.workshopModIds.map((x) => String(x).trim()).filter((x) => /^\d+$/.test(x))
      : [];
    if (workshopIds.length > 0 && gameType === 'arma3' && steamLogin !== 'anonymous') {
      const modRes = await this.updateModsOnNode({
        serverId,
        installPath,
        modsPath,
        workshopIds,
        steamCredentials: { login: steamLogin, password: steamPassword },
      });
      if (modRes.success && Array.isArray(modRes.data?.installedMods)) {
        installedMods.push(...modRes.data.installedMods);
      }
    }

    // Определение реального исполняемого файла после установки
    const exeList =
      gameType === 'arma2oa'
        ? ['arma2oaserver.exe', 'arma2oaserver']
        : process.platform === 'win32'
        ? ['arma3server_x64.exe', 'arma3server.exe']
        : ['arma3server_x64', 'arma3server'];
    const detectedExe = exeList.find((f) => fs.existsSync(path.join(installPath, f))) || profile.serverExe;

    let startedPid = null;
    if (payload.autoStartAfterInstall) {
      const startRes = this.spawnDetachedServerProcess({
        serverId,
        installPath,
        modsPath,
        gameType,
        executable: detectedExe,
        port: Number(payload.port) || 2302,
        configFile: String(payload.configFile || 'server.cfg'),
        basicCfgFile: String(payload.basicCfgFile || 'basic.cfg'),
        profilesPath: String(payload.profilesPath || 'profiles'),
        bePath: String(payload.bePath || 'battleye'),
        mods: installedMods,
      });
      if (startRes?.success) {
        startedPid = startRes.data?.pid || null;
      }
    }

    return {
      success: true,
      message: `Чистая установка ${gameType === 'arma2oa' ? 'Arma 2 OA' : 'Arma 3'} в "${installPath}" завершена успешно.`,
      data: {
        serverId,
        installPath,
        modsPath,
        executable: detectedExe,
        writtenFiles: cfgWrite.writtenFiles || [],
        installedMods,
        startedPid,
      },
    };
  }

  async updateGameOnNode(payload = {}) {
    const serverId = String(payload.serverId || payload.id || '').trim();
    const installPath = String(payload.installPath || '').trim();
    if (!installPath) {
      return { success: false, message: 'Не указан installPath для обновления файлов сервера.', data: null };
    }
    const gameType = String(payload.gameType || 'arma3').toLowerCase().includes('arma2') ? 'arma2oa' : 'arma3';
    const profile = GAME_PROFILES[gameType] || GAME_PROFILES.arma3;
    const appId = Number(payload.appId) || profile.steamAppId;
    const creds = payload.steamCredentials || {};
    const steamLogin = String(payload.steamLogin || creds.login || 'anonymous').trim() || 'anonymous';
    const steamPassword = String(payload.steamPassword || creds.password || '');
    const branch = String(payload.branch || 'public').trim();

    const args = ['+force_install_dir', installPath];
    if (steamLogin === 'anonymous') {
      args.push('+login', 'anonymous');
    } else if (steamPassword) {
      args.push('+login', steamLogin, steamPassword);
    } else {
      args.push('+login', steamLogin);
    }
    args.push('+app_update', String(appId));
    if (branch && branch !== 'public') {
      args.push('-beta', branch);
    }
    if (payload.validate !== false) {
      args.push('validate');
    }
    args.push('+quit');

    const steamRes = await this.runSteamCmdOnNode(args, { serverId });
    if (steamRes.exitCode !== 0) {
      return {
        success: false,
        message: `Ошибка обновления файлов сервера через SteamCMD (код ${steamRes.exitCode}).`,
        data: { exitCode: steamRes.exitCode, lines: steamRes.lines.slice(-30) },
      };
    }
    return {
      success: true,
      message: `Файлы сервера (${gameType}, AppID ${appId}) успешно обновлены в "${installPath}".`,
      data: { serverId, installPath, appId, lines: steamRes.lines.slice(-20) },
    };
  }

  async updateModsOnNode(payload = {}) {
    const serverId = String(payload.serverId || payload.id || '').trim();
    const installPath = String(payload.installPath || '').trim();
    const modsPath = String(payload.modsPath || installPath).trim();
    const creds = payload.steamCredentials || {};
    const steamLogin = String(payload.steamLogin || creds.login || 'anonymous').trim() || 'anonymous';
    const steamPassword = String(payload.steamPassword || creds.password || '');
    const rawIds = Array.isArray(payload.workshopIds)
      ? payload.workshopIds
      : Array.isArray(payload.mods)
      ? payload.mods.map((m) => (typeof m === 'object' ? m.workshopId || m.id : m))
      : [];
    const workshopIds = rawIds.map((x) => String(x || '').trim()).filter((x) => /^\d+$/.test(x));
    if (workshopIds.length === 0) {
      return {
        success: false,
        message: 'Не переданы Steam Workshop ID модов для обновления.',
        data: null,
      };
    }
    if (!modsPath) {
      return { success: false, message: 'Не указан каталог модов (modsPath).', data: null };
    }
    fs.mkdirSync(modsPath, { recursive: true });

    const workshopDir = path.join(modsPath, '_steamcmd_workshop');
    fs.mkdirSync(workshopDir, { recursive: true });
    const args = ['+force_install_dir', workshopDir];
    if (steamLogin === 'anonymous') {
      args.push('+login', 'anonymous');
    } else if (steamPassword) {
      args.push('+login', steamLogin, steamPassword);
    } else {
      args.push('+login', steamLogin);
    }
    for (const id of workshopIds) {
      args.push('+workshop_download_item', '107410', id, 'validate');
    }
    args.push('+quit');

    const steamRes = await this.runSteamCmdOnNode(args, { serverId });
    if (steamRes.exitCode !== 0) {
      return {
        success: false,
        message: `Ошибка загрузки модов через SteamCMD (код ${steamRes.exitCode}).`,
        data: { exitCode: steamRes.exitCode, lines: steamRes.lines.slice(-30) },
      };
    }

    const installedMods = [];
    for (const id of workshopIds) {
      const srcDir = path.join(workshopDir, 'steamapps', 'workshop', 'content', '107410', id);
      if (!fs.existsSync(srcDir)) continue;
      const modFolderName = `@workshop_${id}`;
      const dstDir = path.join(modsPath, modFolderName);
      try {
        if (!fs.existsSync(dstDir)) {
          fs.symlinkSync(srcDir, dstDir, process.platform === 'win32' ? 'junction' : 'dir');
        }
      } catch {
        // Fallback: copy if symlink restricted
        try {
          fs.cpSync(srcDir, dstDir, { recursive: true, force: true });
        } catch {}
      }
      installedMods.push(modFolderName);
    }

    const keysRes = this.syncModKeysOnNode(installPath, modsPath, installedMods);
    return {
      success: true,
      message: `Обновлено модов Steam Workshop: ${installedMods.length} из ${workshopIds.length}. Синхронизировано ключей .bikey: ${keysRes.copiedCount}.`,
      data: {
        serverId,
        workshopIds,
        installedMods,
        copiedKeysCount: keysRes.copiedCount,
      },
    };
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(obj));
      } catch {}
    }
  }

  getSummary() {
    return {
      nodeId: this.nodeId,
      wsUrl: this.wsUrl,
      failoverUrls: this.failoverUrls,
      connected: this.connected,
      activeServersCount: this.activeServers.size,
    };
  }
}

module.exports = { NodeAgent };
