import type {
  ArmaBasicCfgSettings,
  ArmaCliFlags,
  ArmaDifficultyProfileSettings,
  ArmaMissionEntry,
  ArmaServerDetailedSettings,
} from '../types/node-protocol';

function formatArrayEntries(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('"')) return trimmed;
  return trimmed
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => `"${s.replace(/"/g, '\\"')}"`)
    .join(', ');
}

function escapeCfgString(val: string): string {
  return String(val || '').replace(/"/g, '\\"');
}

/**
 * Генерирует содержимое файла server.cfg для выделенного сервера Arma 3 / Arma 2 OA
 * на основе полной конфигурации Старшего администратора + ротации миссий FASTER.
 */
export function generateServerCfgContent(
  s: ArmaServerDetailedSettings,
  missions?: ArmaMissionEntry[]
): string {
  const lines: string[] = [
    '// Сгенерировано автоматически панелью управления Arma Commander',
    `hostname = "${escapeCfgString(s.serverName)}";`,
    `password = "${escapeCfgString(s.serverPassword)}";`,
    `passwordAdmin = "${escapeCfgString(s.adminPassword)}";`,
    `serverCommandPassword = "${escapeCfgString(s.commandPassword)}";`,
    '',
    `admins[] = {${formatArrayEntries(s.serverAdmins)}};`,
    `motd[] = {${formatArrayEntries(s.motd)}};`,
    `motdInterval = ${Number(s.motdInterval) || 300};`,
    '',
    `maxPlayers = ${Number(s.playerLimit) || 64};`,
    `kickDuplicate = ${s.disallowDuplicateGameIds ? 1 : 0};`,
    `verifySignatures = ${s.addonSignatureVerification ? 2 : 0};`,
    `allowedFilePatching = ${Number(s.allowClientFilePatching) || 0};`,
    `filePatchingExceptions[] = {${formatArrayEntries(s.clientFilePatchingExceptions)}};`,
    ...(s.minimumClientVersion.trim()
      ? [`requiredBuild = ${s.minimumClientVersion.trim()};`]
      : []),
    `loopback = ${s.forceLanMode ? 'true' : 'false'};`,
    `upnp = ${s.enableUpnp ? 1 : 0};`,
    '',
    '// Headless Client & Connectivity',
    `headlessClients[] = {${formatArrayEntries(s.headlessClientIps)}};`,
    `localClient[] = {${formatArrayEntries(s.localHeadlessClientIps)}};`,
    '',
    '// Gameplay & Voice',
    `skipLobby = ${s.skipLobby ? 1 : 0};`,
    `voteMissionPlayers = ${Number(s.minPlayersForMissionSelection) || 1};`,
    `voteThreshold = ${Number(s.minVotingThreshold) || 0.33};`,
    `forceRotorLibSimulation = ${Number(s.advancedFlightModel)};`,
    `disableVoN = ${s.disableVoiceChat ? 1 : 0};`,
    `vonCodec = ${Number(s.voiceChatCodec)};`,
    `vonCodecQuality = ${Number(s.voiceChatQuality) || 30};`,
    `persistent = ${s.persistentMission ? 1 : 0};`,
    `autoSelectMission = ${s.enableAutomaticMissionSelection ? 'true' : 'false'};`,
    `randomMissionOrder = ${s.enableRandomMissionOrder ? 'true' : 'false'};`,
    `drawingInMap = ${s.enableMapLinesMarkers ? 'true' : 'false'};`,
    `allowProfileGlasses = ${s.allowProfileGlasses ? 'true' : 'false'};`,
    `difficulty = "${escapeCfgString(s.enforceDifficulty)}";`,
    '',
    '// Miscellaneous & Scripting Security',
    `statisticsEnabled = ${s.enableStatistics ? 1 : 0};`,
    `allowedLoadFileExtensions[] = {${formatArrayEntries(s.allowedFileExtensions)}};`,
    `allowedPreprocessFileExtensions[] = {${formatArrayEntries(s.allowedPreprocessFileExtensions)}};`,
    `allowedHTMLLoadExtensions[] = {${formatArrayEntries(s.allowedHtmlExtensions)}};`,
    `timeStampFormat = "${s.logTimeStampFormat || 'none'}";`,
    `logPlayerInfo = ${s.logPlayerInfo ? 1 : 0};`,
    `zeusCompositionScriptLevel = ${Number(s.compositionScriptLevel)};`,
    `steamProtocolMaxDataSize = ${Number(s.steamQueryPacketSize) || 1024};`,
    `callExtReportLimit = ${Number(s.callExtensionReportLimit) || 1000};`,
    `logObjectNotFound = ${s.logObjectNotFound ? 'true' : 'false'};`,
    `skipDescriptionParsing = ${s.skipDescriptionParsing ? 'true' : 'false'};`,
    `ignoreMissionLoadErrors = ${s.ignoreMissionLoadErrors ? 'true' : 'false'};`,
    `guaranteedMessageQueueThreshold = ${Number(s.messageQueueSizeThreshold) || 1000000};`,
    ...(s.runScriptOnUserConnected ? [`onUserConnected = "${escapeCfgString(s.runScriptOnUserConnected)}";`] : []),
    ...(s.runScriptOnUserDisconnected ? [`onUserDisconnected = "${escapeCfgString(s.runScriptOnUserDisconnected)}";`] : []),
    ...(s.runScriptOnDoubleIdDetected ? [`doubleIdDetected = "${escapeCfgString(s.runScriptOnDoubleIdDetected)}";`] : []),
    ...(s.runScriptOnUserKicked ? [`onUserKicked = "${escapeCfgString(s.runScriptOnUserKicked)}";`] : []),
    ...(s.runScriptOnUnsignedData ? [`onUnsignedData = "${escapeCfgString(s.runScriptOnUnsignedData)}";`] : []),
    ...(s.runScriptOnHackedData ? [`onHackedData = "${escapeCfgString(s.runScriptOnHackedData)}";`] : []),
    ...(s.runScriptOnDifferentData ? [`onDifferentData = "${escapeCfgString(s.runScriptOnDifferentData)}";`] : []),
    '',
    '// Limits & Timeouts',
    `disconnectTimeout = ${Number(s.disconnectTimeout) || 90};`,
    `kickClientsOnSlowNetwork[] = {${s.kickOnDisconnectTimeout ? 1 : 0}, ${s.kickOnMaximumDesync ? 1 : 0}, ${s.kickOnMaximumPing ? 1 : 0}, ${s.kickOnMaximumPacketLoss ? 1 : 0}};`,
    `maxDesync = ${Number(s.maximumDesync) || 150};`,
    `maxPing = ${Number(s.maximumPing) || 300};`,
    `maxPacketLoss = ${Number(s.maximumPacketLoss) || 50};`,
    `manualKickWaittime = ${Number(s.manualKickWaittime)};`,
    `connectivityKickWaittime = ${Number(s.connectivityKickWaittime)};`,
    `battlEyeKickWaittime = ${Number(s.battlEyeKickWaittime)};`,
    `harmlessKickWaittime = ${Number(s.harmlessKickWaittime)};`,
    `votingTimeOut[] = {${s.votingTimeout || '60,90'}};`,
    `roleTimeOut[] = {${s.roleSelectionTimeout || '90,120'}};`,
    `briefingTimeOut[] = {${s.briefingTimeout || '60,90'}};`,
    `debriefingTimeOut[] = {${s.debriefingTimeout || '60,60'}};`,
    `lobbyIdleTimeout = ${Number(s.lobbyIdleTimeout) || 300};`,
    `armaUnitsTimeout = ${Number(s.armaUnitsDataTimeout) || 30};`,
  ];

  const activeMissions = Array.isArray(missions)
    ? missions.filter((m) => m.enabled !== false && m.template.trim())
    : [];

  if (activeMissions.length > 0) {
    lines.push('', '// Missions Rotation (FASTER)', 'class Missions {');
    activeMissions.forEach((m, index) => {
      lines.push(`  class Mission${index + 1} {`);
      lines.push(`    template = "${escapeCfgString(m.template.trim())}";`);
      lines.push(`    difficulty = "${escapeCfgString(m.difficulty || 'Regular')}";`);
      const validParams = Array.isArray(m.params)
        ? m.params.filter((p) => p.key.trim())
        : [];
      if (validParams.length > 0) {
        lines.push('    class Params {');
        for (const p of validParams) {
          const val = String(p.value ?? '').trim();
          const formattedVal = /^-?\d+(\.\d+)?$/.test(val)
            ? val
            : `"${escapeCfgString(val)}"`;
          lines.push(`      ${p.key.trim()} = ${formattedVal};`);
        }
        lines.push('    };');
      }
      lines.push('  };');
    });
    lines.push('};');
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Генерирует содержимое BEServer_x64.cfg / BEServer.cfg для BattlEye RCON.
 */
export function generateBeServerCfgContent(options: {
  rconPassword: string;
  rconPort: number;
  rconIp?: string;
}): string {
  const lines = [
    `RConPassword ${options.rconPassword || ''}`,
    `RConPort ${Number(options.rconPort) || 2306}`,
  ];
  if (options.rconIp && options.rconIp.trim()) {
    lines.push(`RConIP ${options.rconIp.trim()}`);
  }
  lines.push('MaxPing 300');
  return `${lines.join('\n')}\n`;
}

/**
 * Вычисляет дополнительные аргументы запуска EXE на основе подробной конфигурации сервера.
 */
export function buildStartupArgsFromDetailedSettings(
  s: ArmaServerDetailedSettings,
  bindIp?: string
): string[] {
  const args: string[] = [];
  if (s.startMissionImmediately) args.push('-autoInit');
  if (Number(s.fpsLimit) > 0) args.push(`-limitFPS=${Number(s.fpsLimit)}`);
  if (s.serverRconIpBinding && bindIp && bindIp.trim()) {
    args.push(`-ip=${bindIp.trim()}`);
  }
  if (s.skipLobby) args.push('-skipLobby');
  if (s.ignoreMissionLoadErrors) args.push('-ignoreMissionLoadErrors');
  if (s.additionalServerStartupParams && s.additionalServerStartupParams.trim()) {
    args.push(
      ...s.additionalServerStartupParams
        .split(/\s+/)
        .map((x) => x.trim())
        .filter(Boolean)
    );
  }
  return Array.from(new Set(args));
}

/**
 * Генерирует содержимое сетевого конфига basic.cfg (FASTER Basic Config).
 */
export function generateBasicCfgContent(b: ArmaBasicCfgSettings): string {
  const lines = [
    '// Сетевые и производительные параметры basic.cfg (FASTER / Arma Commander)',
    `language = "${escapeCfgString(b.language || 'Russian')}";`,
    `adapter = ${Number(b.adapter ?? -1)};`,
    `3D_Performance = ${Number(b.performance3D ?? 1.0)};`,
    `Resolution_W = ${Number(b.resolutionW ?? 800)};`,
    `Resolution_H = ${Number(b.resolutionH ?? 600)};`,
    `Resolution_Bpp = ${Number(b.resolutionBpp ?? 32)};`,
    `Windowed = ${Number(b.windowed ?? 1)};`,
    '',
    `MinBandwidth = ${Number(b.minBandwidth ?? 10000000)};`,
    `MaxBandwidth = ${Number(b.maxBandwidth ?? 100000000)};`,
    `MaxMsgSend = ${Number(b.maxMsgSend ?? 256)};`,
    `MaxSizeGuaranteed = ${Number(b.maxSizeGuaranteed ?? 512)};`,
    `MaxSizeNonguaranteed = ${Number(b.maxSizeNonguaranteed ?? 256)};`,
    `MinErrorToSend = ${Number(b.minErrorToSend ?? 0.002)};`,
    `MinErrorToSendNear = ${Number(b.minErrorToSendNear ?? 0.02)};`,
    `MaxCustomFileSize = ${Number(b.maxCustomFileSize ?? 160000)};`,
    '',
    'class sockets {',
    `  maxPacketSize = ${Number(b.maxPacketSize ?? 1400)};`,
    '};',
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Генерирует файл профиля сложности <ProfileName>.Arma3Profile (FASTER CustomDifficulty).
 */
export function generateArmaProfileContent(d: ArmaDifficultyProfileSettings): string {
  const boolVal = (v: boolean) => (v ? 1 : 0);
  const lines = [
    `// Профиль сложности Arma 3: ${d.profileName || 'Arma3Server'}`,
    'difficulty = "Custom";',
    'class DifficultyPresets {',
    '  class CustomDifficulty {',
    '    class Options {',
    `      reducedDamage = ${boolVal(d.reducedDamage)};`,
    `      groupIndicators = ${Number(d.groupIndicators)};`,
    `      friendlyTags = ${Number(d.friendlyTags)};`,
    `      enemyTags = ${Number(d.enemyTags)};`,
    `      detectedMines = ${Number(d.detectedMines)};`,
    `      commands = ${Number(d.commands)};`,
    `      waypoints = ${Number(d.waypoints)};`,
    `      tacticalPing = ${Number(d.tacticalPing)};`,
    `      weaponInfo = ${Number(d.weaponInfo)};`,
    `      stanceIndicator = ${Number(d.stanceIndicator)};`,
    `      staminaBar = ${boolVal(d.staminaBar)};`,
    `      weaponCrosshair = ${boolVal(d.weaponCrosshair)};`,
    `      visionAid = ${boolVal(d.visionAid)};`,
    `      thirdPersonView = ${Number(d.thirdPersonView)};`,
    `      cameraShake = ${boolVal(d.cameraShake)};`,
    `      scoreTable = ${boolVal(d.scoreTable)};`,
    `      deathMessages = ${boolVal(d.deathMessages)};`,
    `      vonID = ${boolVal(d.vonID)};`,
    `      mapContent = ${boolVal(d.mapContent)};`,
    `      mapContentFriendly = ${boolVal(d.mapContentFriendly)};`,
    `      mapContentEnemy = ${boolVal(d.mapContentEnemy)};`,
    `      mapContentMines = ${boolVal(d.mapContentMines)};`,
    `      autoReport = ${boolVal(d.autoReport)};`,
    `      multipleSaves = ${boolVal(d.multipleSaves)};`,
    `      squadRadar = ${boolVal(d.squadRadar)};`,
    '    };',
    '    aiLevelPreset = 3;',
    '  };',
    '  class CustomAILevel {',
    `    skillAI = ${Number(d.skillAI ?? 0.65).toFixed(2)};`,
    `    precisionAI = ${Number(d.precisionAI ?? 0.45).toFixed(2)};`,
    '  };',
    '};',
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * Формирует интерактивные CLI-флаги запуска Arma 3 (FASTER Parameters)
 */
export function buildCliFlagsFromFasterOptions(
  cli?: ArmaCliFlags,
  profileName?: string
): string[] {
  const args: string[] = [];
  if (profileName && profileName.trim()) {
    args.push(`-name=${profileName.trim()}`);
  }
  if (!cli) return args;

  if (cli.hugePages) args.push('-hugePages');
  if (cli.enableHT) args.push('-enableHT');
  if (cli.filePatching) args.push('-filePatching');
  if (cli.loadMissionToMemory) args.push('-loadMissionToMemory');
  if (cli.netlog) args.push('-netlog');
  if (cli.noSound) args.push('-noSound');
  if (cli.worldEmpty) args.push('-world=empty');
  if (cli.malloc && cli.malloc.trim()) args.push(`-malloc=${cli.malloc.trim()}`);
  if (Number(cli.cpuCount) > 0) args.push(`-cpuCount=${Number(cli.cpuCount)}`);
  if (Number(cli.exThreads) > 0) args.push(`-exThreads=${Number(cli.exThreads)}`);
  if (Number(cli.maxMem) > 0) args.push(`-maxMem=${Number(cli.maxMem)}`);
  if (cli.rankingFile && cli.rankingFile.trim()) {
    args.push(`-ranking=${cli.rankingFile.trim()}`);
  }

  return Array.from(new Set(args));
}

export interface ParsedLauncherPresetMod {
  name: string;
  folderName: string;
  workshopId: string;
}

/**
 * Парсит HTML-файл пресета модов официального Arma 3 Launcher (FASTER Preset Import).
 */
export function parseArmaLauncherPresetHtml(html: string): {
  presetName: string;
  mods: ParsedLauncherPresetMod[];
} {
  const titleMatch = html.match(
    /<meta[^>]*name=["']arma:PresetName["'][^>]*content=["']([^"']+)["']/i
  );
  const presetName = titleMatch?.[1]?.trim() || 'Imported Preset';
  const mods: ParsedLauncherPresetMod[] = [];
  const seenIds = new Set<string>();

  const rowRegex = /<tr[^>]*data-type=["']ModContainer["'][^>]*>([\s\S]*?)<\/tr>/gi;
  let match: RegExpExecArray | null;
  while ((match = rowRegex.exec(html)) !== null) {
    const rowHtml = match[1];
    const nameMatch = rowHtml.match(
      /<td[^>]*data-type=["']DisplayName["'][^>]*>([\s\S]*?)<\/td>/i
    );
    const linkMatch = rowHtml.match(/filedetails\/\?id=(\d+)/i);
    if (!linkMatch) continue;

    const workshopId = linkMatch[1].trim();
    if (seenIds.has(workshopId)) continue;
    seenIds.add(workshopId);

    const rawName = (nameMatch?.[1] || `Mod_${workshopId}`)
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .trim();

    const safeFolder =
      '@' +
      rawName
        .replace(/[<>:"/\\|?*]+/g, '')
        .replace(/\s+/g, '_')
        .replace(/^@+/, '');

    mods.push({
      name: rawName,
      folderName: safeFolder || `@mod_${workshopId}`,
      workshopId,
    });
  }

  return { presetName, mods };
}

/**
 * Экспортирует список модов в формат Arma 3 Launcher .html Preset (FASTER Preset Export).
 */
export function exportArmaLauncherPresetHtml(
  presetName: string,
  mods: Array<{ name: string; workshopId?: string }>
): string {
  const rows = mods
    .filter((m) => m.workshopId)
    .map(
      (m) => `        <tr data-type="ModContainer">
          <td data-type="DisplayName">${escapeCfgString(m.name)}</td>
          <td><span class="from-steam">Steam</span></td>
          <td><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=${m.workshopId}" data-type="Link">https://steamcommunity.com/sharedfiles/filedetails/?id=${m.workshopId}</a></td>
        </tr>`
    )
    .join('\n');

  return `<?xml version="1.0" encoding="utf-8"?>
<html>
  <head>
    <meta name="arma:Type" content="preset" />
    <meta name="arma:PresetName" content="${escapeCfgString(presetName)}" />
    <title>Arma 3 Mod Preset - ${escapeCfgString(presetName)}</title>
  </head>
  <body>
    <h1>Arma 3 Preset: ${escapeCfgString(presetName)}</h1>
    <div class="mod-list">
      <table>
${rows}
      </table>
    </div>
  </body>
</html>
`;
}

/**
 * Объединяет список модов с включенными Creator DLC (gm, vn, ws, spe, csla, rf, ef) без дублей.
 */
export function mergeModsWithCreatorDlcs(
  mods: string[],
  creatorDlcs?: string[]
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  if (Array.isArray(creatorDlcs)) {
    for (const dlc of creatorDlcs) {
      const clean = String(dlc || '').trim();
      if (clean && !seen.has(clean.toLowerCase())) {
        seen.add(clean.toLowerCase());
        result.push(clean);
      }
    }
  }

  for (const mod of mods) {
    const clean = String(mod || '').trim();
    if (clean && !seen.has(clean.toLowerCase())) {
      seen.add(clean.toLowerCase());
      result.push(clean);
    }
  }

  return result;
}

/**
 * Извлекает числовой ID из ссылки или строки Steam Workshop (коллекция или мод).
 */
export function extractWorkshopId(input: string): string {
  const raw = String(input || '').trim();
  if (/^\d+$/.test(raw)) return raw;
  const match = raw.match(/[?&]id=(\d+)/i) || raw.match(/(\d{7,12})/);
  return match ? match[1] : '';
}

function stripArmaCfgComments(text: string): string {
  let out = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      } else if (ch === '\n') {
        out += '\n';
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\' && next === '"') {
        out += next;
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function splitTopLevelCfgAssignments(cleaned: string): Record<string, string> {
  const result: Record<string, string> = {};
  let depth = 0;
  let inString = false;
  let tokenStart = 0;

  const processStatement = (stmt: string) => {
    const eqIdx = stmt.indexOf('=');
    if (eqIdx <= 0) return;
    const rawKey = stmt.slice(0, eqIdx).trim().replace(/\[\]$/, '').toLowerCase();
    const rawVal = stmt.slice(eqIdx + 1).trim();
    if (rawKey) {
      result[rawKey] = rawVal;
    }
  };

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];
    if (inString) {
      if (ch === '\\' && next === '"') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      if (depth === 0) {
        tokenStart = i + 1;
      }
    } else if (ch === ';' && depth === 0) {
      const stmt = cleaned.slice(tokenStart, i).trim();
      tokenStart = i + 1;
      if (!/^class\s+/i.test(stmt)) {
        processStatement(stmt);
      }
    }
  }
  return result;
}

function unquoteCfgString(rawVal?: string): string {
  if (!rawVal) return '';
  const t = rawVal.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1).replace(/\\"/g, '"');
  }
  return t;
}

function extractCfgArrayContent(rawVal?: string): string {
  if (!rawVal) return '';
  const t = rawVal.trim();
  const braceMatch = t.match(/^\{([\s\S]*)\}$/);
  return (braceMatch ? braceMatch[1] : t).trim();
}

function parseCfgArrayItems(rawVal?: string): string[] {
  const inner = extractCfgArrayContent(rawVal);
  if (!inner) return [];
  const items: string[] = [];
  let inString = false;
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    const next = inner[i + 1];
    if (inString) {
      if (ch === '\\' && next === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inString = false;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === ',') {
      if (cur.trim()) items.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

function extractNamedCfgBlock(cleaned: string, blockName: string): string | null {
  const regex = new RegExp(`class\\s+${blockName}\\s*\\{`, 'i');
  const match = regex.exec(cleaned);
  if (!match) return null;
  const startBrace = match.index + match[0].length - 1;
  let depth = 0;
  let inString = false;
  for (let i = startBrace; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const next = cleaned[i + 1];
    if (inString) {
      if (ch === '\\' && next === '"') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return cleaned.slice(startBrace + 1, i);
      }
    }
  }
  return null;
}

function parseBoolCfg(rawVal: string | undefined, fallback: boolean): boolean {
  if (rawVal === undefined) return fallback;
  const norm = unquoteCfgString(rawVal).trim().toLowerCase();
  if (norm === '1' || norm === 'true') return true;
  if (norm === '0' || norm === 'false') return false;
  const num = Number(norm);
  return Number.isFinite(num) ? num !== 0 : fallback;
}

function parseNumberCfg(rawVal: string | undefined, fallback: number): number {
  if (rawVal === undefined) return fallback;
  const num = Number(unquoteCfgString(rawVal).trim());
  return Number.isFinite(num) ? num : fallback;
}

export function parseServerCfgContent(text: string): {
  detailedPartial: Partial<ArmaServerDetailedSettings>;
  missions: ArmaMissionEntry[];
  maxPlayers?: number;
} {
  const cleaned = stripArmaCfgComments(String(text || ''));
  const kv = splitTopLevelCfgAssignments(cleaned);
  const detailed: Partial<ArmaServerDetailedSettings> = {};

  if (kv.hostname !== undefined) detailed.serverName = unquoteCfgString(kv.hostname);
  if (kv.password !== undefined) detailed.serverPassword = unquoteCfgString(kv.password);
  if (kv.passwordadmin !== undefined) detailed.adminPassword = unquoteCfgString(kv.passwordadmin);
  if (kv.servercommandpassword !== undefined) {
    detailed.commandPassword = unquoteCfgString(kv.servercommandpassword);
  }
  if (kv.admins !== undefined) detailed.serverAdmins = extractCfgArrayContent(kv.admins);
  if (kv.motd !== undefined) detailed.motd = extractCfgArrayContent(kv.motd);
  if (kv.motdinterval !== undefined) {
    detailed.motdInterval = parseNumberCfg(kv.motdinterval, 300);
  }
  let maxPlayers: number | undefined;
  if (kv.maxplayers !== undefined) {
    maxPlayers = parseNumberCfg(kv.maxplayers, 64);
    detailed.playerLimit = maxPlayers;
  }
  if (kv.kickduplicate !== undefined) {
    detailed.disallowDuplicateGameIds = parseBoolCfg(kv.kickduplicate, true);
  }
  if (kv.verifysignatures !== undefined) {
    detailed.addonSignatureVerification = parseNumberCfg(kv.verifysignatures, 2) > 0;
  }
  if (kv.allowedfilepatching !== undefined) {
    const v = String(parseNumberCfg(kv.allowedfilepatching, 0));
    detailed.allowClientFilePatching = v === '1' || v === '2' ? v : '0';
  }
  if (kv.filepatchingexceptions !== undefined) {
    detailed.clientFilePatchingExceptions = extractCfgArrayContent(kv.filepatchingexceptions);
  }
  if (kv.requiredbuild !== undefined) {
    detailed.minimumClientVersion = unquoteCfgString(kv.requiredbuild);
  }
  if (kv.loopback !== undefined) detailed.forceLanMode = parseBoolCfg(kv.loopback, false);
  if (kv.upnp !== undefined) detailed.enableUpnp = parseBoolCfg(kv.upnp, true);
  if (kv.headlessclients !== undefined) {
    detailed.headlessClientIps = extractCfgArrayContent(kv.headlessclients);
  }
  if (kv.localclient !== undefined) {
    detailed.localHeadlessClientIps = extractCfgArrayContent(kv.localclient);
  }

  if (kv.skiplobby !== undefined) detailed.skipLobby = parseBoolCfg(kv.skiplobby, false);
  if (kv.votemissionplayers !== undefined) {
    detailed.minPlayersForMissionSelection = parseNumberCfg(kv.votemissionplayers, 1);
  }
  if (kv.votethreshold !== undefined) {
    detailed.minVotingThreshold = parseNumberCfg(kv.votethreshold, 0.33);
  }
  if (kv.forcerotorlibsimulation !== undefined) {
    const v = String(parseNumberCfg(kv.forcerotorlibsimulation, -1));
    detailed.advancedFlightModel = v === '1' || v === '2' ? v : '-1';
  }
  if (kv.disablevon !== undefined) detailed.disableVoiceChat = parseBoolCfg(kv.disablevon, false);
  if (kv.voncodec !== undefined) {
    detailed.voiceChatCodec = String(parseNumberCfg(kv.voncodec, 1)) === '0' ? '0' : '1';
  }
  if (kv.voncodecquality !== undefined) {
    detailed.voiceChatQuality = parseNumberCfg(kv.voncodecquality, 30);
  }
  if (kv.persistent !== undefined) detailed.persistentMission = parseBoolCfg(kv.persistent, true);
  if (kv.autoselectmission !== undefined) {
    detailed.enableAutomaticMissionSelection = parseBoolCfg(kv.autoselectmission, true);
  }
  if (kv.randommissionorder !== undefined) {
    detailed.enableRandomMissionOrder = parseBoolCfg(kv.randommissionorder, false);
  }
  if (kv.drawinginmap !== undefined) {
    detailed.enableMapLinesMarkers = parseBoolCfg(kv.drawinginmap, true);
  }
  if (kv.allowprofileglasses !== undefined) {
    detailed.allowProfileGlasses = parseBoolCfg(kv.allowprofileglasses, true);
  }
  if (kv.difficulty !== undefined) {
    const d = unquoteCfgString(kv.difficulty);
    if (d === 'Recruit' || d === 'Regular' || d === 'Veteran' || d === 'Custom') {
      detailed.enforceDifficulty = d;
    }
  }

  if (kv.statisticsenabled !== undefined) {
    detailed.enableStatistics = parseBoolCfg(kv.statisticsenabled, true);
  }
  if (kv.allowedloadfileextensions !== undefined) {
    detailed.allowedFileExtensions = extractCfgArrayContent(kv.allowedloadfileextensions);
  }
  if (kv.allowedpreprocessfileextensions !== undefined) {
    detailed.allowedPreprocessFileExtensions = extractCfgArrayContent(
      kv.allowedpreprocessfileextensions
    );
  }
  if (kv.allowedhtmlloadextensions !== undefined) {
    detailed.allowedHtmlExtensions = extractCfgArrayContent(kv.allowedhtmlloadextensions);
  }
  if (kv.timestampformat !== undefined) {
    const tsFmt = unquoteCfgString(kv.timestampformat).toLowerCase();
    if (tsFmt === 'none' || tsFmt === 'short' || tsFmt === 'full') {
      detailed.logTimeStampFormat = tsFmt;
    }
  }
  if (kv.logplayerinfo !== undefined) {
    detailed.logPlayerInfo = parseBoolCfg(kv.logplayerinfo, true);
  }
  if (kv.zeuscompositionscriptlevel !== undefined) {
    const v = String(parseNumberCfg(kv.zeuscompositionscriptlevel, 1));
    detailed.compositionScriptLevel = v === '0' || v === '2' ? v : '1';
  }
  if (kv.steamprotocolmaxdatasize !== undefined) {
    detailed.steamQueryPacketSize = parseNumberCfg(kv.steamprotocolmaxdatasize, 1024);
  }
  if (kv.callextreportlimit !== undefined) {
    detailed.callExtensionReportLimit = parseNumberCfg(kv.callextreportlimit, 1000);
  }
  if (kv.logobjectnotfound !== undefined) {
    detailed.logObjectNotFound = parseBoolCfg(kv.logobjectnotfound, true);
  }
  if (kv.skipdescriptionparsing !== undefined) {
    detailed.skipDescriptionParsing = parseBoolCfg(kv.skipdescriptionparsing, false);
  }
  if (kv.ignoremissionloaderrors !== undefined) {
    detailed.ignoreMissionLoadErrors = parseBoolCfg(kv.ignoremissionloaderrors, false);
  }
  if (kv.guaranteedmessagequeuethreshold !== undefined) {
    detailed.messageQueueSizeThreshold = parseNumberCfg(
      kv.guaranteedmessagequeuethreshold,
      1000000
    );
  }
  if (kv.onuserconnected !== undefined) {
    detailed.runScriptOnUserConnected = unquoteCfgString(kv.onuserconnected);
  }
  if (kv.onuserdisconnected !== undefined) {
    detailed.runScriptOnUserDisconnected = unquoteCfgString(kv.onuserdisconnected);
  }
  if (kv.doubleiddetected !== undefined) {
    detailed.runScriptOnDoubleIdDetected = unquoteCfgString(kv.doubleiddetected);
  }
  if (kv.onuserkicked !== undefined) {
    detailed.runScriptOnUserKicked = unquoteCfgString(kv.onuserkicked);
  }
  if (kv.onunsigneddata !== undefined) {
    detailed.runScriptOnUnsignedData = unquoteCfgString(kv.onunsigneddata);
  }
  if (kv.onhackeddata !== undefined) {
    detailed.runScriptOnHackedData = unquoteCfgString(kv.onhackeddata);
  }
  if (kv.ondifferentdata !== undefined) {
    detailed.runScriptOnDifferentData = unquoteCfgString(kv.ondifferentdata);
  }

  if (kv.disconnecttimeout !== undefined) {
    detailed.disconnectTimeout = parseNumberCfg(kv.disconnecttimeout, 90);
  }
  if (kv.kickclientsonslownetwork !== undefined) {
    const arr = parseCfgArrayItems(kv.kickclientsonslownetwork);
    if (arr.length >= 4) {
      detailed.kickOnDisconnectTimeout = parseBoolCfg(arr[0], true);
      detailed.kickOnMaximumDesync = parseBoolCfg(arr[1], true);
      detailed.kickOnMaximumPing = parseBoolCfg(arr[2], true);
      detailed.kickOnMaximumPacketLoss = parseBoolCfg(arr[3], true);
    }
  }
  if (kv.maxdesync !== undefined) detailed.maximumDesync = parseNumberCfg(kv.maxdesync, 150);
  if (kv.maxping !== undefined) detailed.maximumPing = parseNumberCfg(kv.maxping, 300);
  if (kv.maxpacketloss !== undefined) {
    detailed.maximumPacketLoss = parseNumberCfg(kv.maxpacketloss, 50);
  }
  if (kv.manualkickwaittime !== undefined) {
    detailed.manualKickWaittime = parseNumberCfg(kv.manualkickwaittime, -1);
  }
  if (kv.connectivitykickwaittime !== undefined) {
    detailed.connectivityKickWaittime = parseNumberCfg(kv.connectivitykickwaittime, 180);
  }
  if (kv.battleyekickwaittime !== undefined) {
    detailed.battlEyeKickWaittime = parseNumberCfg(kv.battleyekickwaittime, 180);
  }
  if (kv.harmlesskickwaittime !== undefined) {
    detailed.harmlessKickWaittime = parseNumberCfg(kv.harmlesskickwaittime, 180);
  }
  if (kv.votingtimeout !== undefined) {
    detailed.votingTimeout = extractCfgArrayContent(kv.votingtimeout).replace(/\s+/g, '');
  }
  if (kv.roletimeout !== undefined) {
    detailed.roleSelectionTimeout = extractCfgArrayContent(kv.roletimeout).replace(/\s+/g, '');
  }
  if (kv.briefingtimeout !== undefined) {
    detailed.briefingTimeout = extractCfgArrayContent(kv.briefingtimeout).replace(/\s+/g, '');
  }
  if (kv.debriefingtimeout !== undefined) {
    detailed.debriefingTimeout = extractCfgArrayContent(kv.debriefingtimeout).replace(/\s+/g, '');
  }
  if (kv.lobbyidletimeout !== undefined) {
    detailed.lobbyIdleTimeout = parseNumberCfg(kv.lobbyidletimeout, 300);
  }
  if (kv.armaunitstimeout !== undefined) {
    detailed.armaUnitsDataTimeout = parseNumberCfg(kv.armaunitstimeout, 30);
  }

  const missions: ArmaMissionEntry[] = [];
  const missionsBody = extractNamedCfgBlock(cleaned, 'Missions');
  if (missionsBody) {
    const classRegex = /class\s+([A-Za-z0-9_]+)\s*\{/gi;
    let mMatch: RegExpExecArray | null;
    while ((mMatch = classRegex.exec(missionsBody)) !== null) {
      const mBlock = extractNamedCfgBlock(missionsBody.slice(mMatch.index), mMatch[1]);
      if (!mBlock) continue;
      const mKv = splitTopLevelCfgAssignments(mBlock);
      const tpl = unquoteCfgString(mKv.template);
      if (!tpl) continue;
      const diffRaw = unquoteCfgString(mKv.difficulty) || 'Regular';
      const difficulty: ArmaMissionEntry['difficulty'] =
        diffRaw === 'Recruit' || diffRaw === 'Veteran' || diffRaw === 'Custom'
          ? diffRaw
          : 'Regular';
      const params: Array<{ key: string; value: string }> = [];
      const paramsBody = extractNamedCfgBlock(mBlock, 'Params');
      if (paramsBody) {
        const pKv = splitTopLevelCfgAssignments(paramsBody);
        for (const [k, v] of Object.entries(pKv)) {
          params.push({ key: k, value: unquoteCfgString(v) });
        }
      }
      missions.push({
        id: `mission-imported-${missions.length + 1}`,
        template: tpl,
        difficulty,
        enabled: true,
        params,
      });
    }
  }

  return { detailedPartial: detailed, missions, maxPlayers };
}

export function parseBasicCfgContent(text: string): Partial<ArmaBasicCfgSettings> {
  const cleaned = stripArmaCfgComments(String(text || ''));
  const kv = splitTopLevelCfgAssignments(cleaned);
  const out: Partial<ArmaBasicCfgSettings> = {};

  if (kv.language !== undefined) out.language = unquoteCfgString(kv.language);
  if (kv.adapter !== undefined) out.adapter = parseNumberCfg(kv.adapter, -1);
  if (kv['3d_performance'] !== undefined) {
    out.performance3D = parseNumberCfg(kv['3d_performance'], 1.0);
  }
  if (kv.resolution_w !== undefined) out.resolutionW = parseNumberCfg(kv.resolution_w, 800);
  if (kv.resolution_h !== undefined) out.resolutionH = parseNumberCfg(kv.resolution_h, 600);
  if (kv.resolution_bpp !== undefined) out.resolutionBpp = parseNumberCfg(kv.resolution_bpp, 32);
  if (kv.windowed !== undefined) out.windowed = parseNumberCfg(kv.windowed, 1);
  if (kv.minbandwidth !== undefined) {
    out.minBandwidth = parseNumberCfg(kv.minbandwidth, 10000000);
  }
  if (kv.maxbandwidth !== undefined) {
    out.maxBandwidth = parseNumberCfg(kv.maxbandwidth, 100000000);
  }
  if (kv.maxmsgsend !== undefined) out.maxMsgSend = parseNumberCfg(kv.maxmsgsend, 256);
  if (kv.maxsizeguaranteed !== undefined) {
    out.maxSizeGuaranteed = parseNumberCfg(kv.maxsizeguaranteed, 512);
  }
  if (kv.maxsizenonguaranteed !== undefined) {
    out.maxSizeNonguaranteed = parseNumberCfg(kv.maxsizenonguaranteed, 256);
  }
  if (kv.minerrortosend !== undefined) {
    out.minErrorToSend = parseNumberCfg(kv.minerrortosend, 0.002);
  }
  if (kv.minerrortosendnear !== undefined) {
    out.minErrorToSendNear = parseNumberCfg(kv.minerrortosendnear, 0.02);
  }
  if (kv.maxcustomfilesize !== undefined) {
    out.maxCustomFileSize = parseNumberCfg(kv.maxcustomfilesize, 160000);
  }
  const socketsBody = extractNamedCfgBlock(cleaned, 'sockets');
  if (socketsBody) {
    const sKv = splitTopLevelCfgAssignments(socketsBody);
    if (sKv.maxpacketsize !== undefined) {
      out.maxPacketSize = parseNumberCfg(sKv.maxpacketsize, 1400);
    }
  } else if (kv.maxpacketsize !== undefined) {
    out.maxPacketSize = parseNumberCfg(kv.maxpacketsize, 1400);
  }

  return out;
}

export function parseBeServerCfgContent(text: string): {
  rconPassword?: string;
  rconPort?: number;
  rconIp?: string;
} {
  const out: { rconPassword?: string; rconPort?: number; rconIp?: string } = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;
    const passMatch = line.match(/^RConPassword\s+(.+)$/i);
    if (passMatch) {
      out.rconPassword = passMatch[1].trim();
      continue;
    }
    const portMatch = line.match(/^RConPort\s+(\d+)/i);
    if (portMatch) {
      out.rconPort = Number(portMatch[1]);
      continue;
    }
    const ipMatch = line.match(/^RConIP\s+([^\s]+)/i);
    if (ipMatch) {
      out.rconIp = ipMatch[1].trim();
    }
  }
  return out;
}

export function parseProcessCmdLineArgs(cmdLine: string): {
  port?: number;
  configFile?: string;
  basicCfgFile?: string;
  profilesPath?: string;
  bePath?: string;
  mods?: string[];
  serverMods?: string[];
  profileName?: string;
  fpsLimit?: number;
  ip?: string;
  cliPartial: Partial<ArmaCliFlags>;
  startMissionImmediately?: boolean;
  skipLobby?: boolean;
  ignoreMissionLoadErrors?: boolean;
  extraArgs: string[];
} {
  const args: string[] = [];
  const raw = String(cmdLine || '').trim();
  const tokenRegex = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(raw)) !== null) {
    args.push(m[1] ?? m[2]);
  }
  const out: ReturnType<typeof parseProcessCmdLineArgs> = {
    cliPartial: {},
    extraArgs: [],
  };
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    const lower = a.toLowerCase();
    if (lower.startsWith('-port=')) {
      const p = Number(a.slice(6));
      if (Number.isFinite(p) && p > 0) out.port = p;
    } else if (lower.startsWith('-config=')) {
      out.configFile = a.slice(8).replace(/^"|"$/g, '').trim();
    } else if (lower.startsWith('-cfg=')) {
      out.basicCfgFile = a.slice(5).replace(/^"|"$/g, '').trim();
    } else if (lower.startsWith('-profiles=')) {
      out.profilesPath = a.slice(10).replace(/^"|"$/g, '').trim();
    } else if (lower.startsWith('-bepath=')) {
      out.bePath = a.slice(8).replace(/^"|"$/g, '').trim();
    } else if (lower.startsWith('-mod=')) {
      out.mods = a
        .slice(5)
        .replace(/^"|"$/g, '')
        .split(';')
        .map((x) => x.trim())
        .filter(Boolean);
    } else if (lower.startsWith('-servermod=')) {
      out.serverMods = a
        .slice(11)
        .replace(/^"|"$/g, '')
        .split(';')
        .map((x) => x.trim())
        .filter(Boolean);
    } else if (lower.startsWith('-name=')) {
      out.profileName = a.slice(6).replace(/^"|"$/g, '').trim();
    } else if (lower.startsWith('-limitfps=')) {
      const fps = Number(a.slice(10));
      if (Number.isFinite(fps) && fps > 0) out.fpsLimit = fps;
    } else if (lower.startsWith('-ip=')) {
      out.ip = a.slice(4).trim();
    } else if (lower === '-autoinit') {
      out.startMissionImmediately = true;
    } else if (lower === '-skiplobby') {
      out.skipLobby = true;
    } else if (lower === '-ignoremissionloaderrors') {
      out.ignoreMissionLoadErrors = true;
    } else if (lower === '-hugepages') {
      out.cliPartial.hugePages = true;
    } else if (lower === '-enableht') {
      out.cliPartial.enableHT = true;
    } else if (lower === '-filepatching') {
      out.cliPartial.filePatching = true;
    } else if (lower === '-loadmissiontomemory') {
      out.cliPartial.loadMissionToMemory = true;
    } else if (lower === '-netlog') {
      out.cliPartial.netlog = true;
    } else if (lower === '-nosound') {
      out.cliPartial.noSound = true;
    } else if (lower === '-world=empty') {
      out.cliPartial.worldEmpty = true;
    } else if (lower.startsWith('-malloc=')) {
      out.cliPartial.malloc = a.slice(8).trim();
    } else if (lower.startsWith('-cpucount=')) {
      out.cliPartial.cpuCount = Number(a.slice(10)) || 0;
    } else if (lower.startsWith('-exthreads=')) {
      out.cliPartial.exThreads = Number(a.slice(11)) || 0;
    } else if (lower.startsWith('-maxmem=')) {
      out.cliPartial.maxMem = Number(a.slice(8)) || 0;
    } else if (lower.startsWith('-ranking=')) {
      out.cliPartial.rankingFile = a.slice(9).trim();
    } else {
      out.extraArgs.push(a);
    }
  }
  return out;
}


