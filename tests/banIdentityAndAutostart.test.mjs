import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isRealBattlEyeGuid,
  extractPlayerIdentity,
  doesBanBelongToPlayer,
  mergeAndDeduplicateBanHistory,
  findVerifiedLiveSlot,
} = require('../electron/modules/banIdentityUtils.cjs');
const {
  resolvePersistentExecutablePath,
  formatWindowsRunCommand,
  getLaunchSettingsState,
  applyLaunchSettingsState,
  getRegistryValueName,
} = require('../electron/modules/launchSettings.cjs');

const GUID_A = 'aaaa1111bbbb2222cccc3333dddd4444';
const GUID_B = '99998888777766665555444433332222';

test('doesBanBelongToPlayer strictly isolates players with different real BattlEye GUIDs even when nickname and IP match', () => {
  assert.equal(isRealBattlEyeGuid(GUID_A), true);
  assert.equal(isRealBattlEyeGuid('a2s-temp-player'), false);
  assert.equal(isRealBattlEyeGuid('ban-guid-12345'), false);
  assert.equal(isRealBattlEyeGuid('connecting-slot-0'), false);

  const playerA = extractPlayerIdentity({
    playerGuid: GUID_A,
    steamId: '76561198000000001',
    currentNickname: 'Alex',
    allNicknames: [{ name: 'Alex' }, { name: 'OldAlex' }],
    lastIp: '198.51.100.30',
    allIps: [{ ip: '198.51.100.30' }],
  });

  const playerB = extractPlayerIdentity({
    playerGuid: GUID_B,
    steamId: '76561198000000002',
    currentNickname: 'Alex',
    allNicknames: [{ name: 'Alex' }],
    lastIp: '198.51.100.30',
    allIps: [{ ip: '198.51.100.30' }],
  });

  const banForA = {
    id: 'ban-100',
    playerName: 'Alex',
    playerGuid: GUID_A,
    targetGuid: GUID_A,
    targetIp: '198.51.100.30',
    reason: 'TK',
  };

  assert.equal(doesBanBelongToPlayer(banForA, playerA), true);
  assert.equal(
    doesBanBelongToPlayer(banForA, playerB),
    false,
    'Ban belonging to GUID_A must NEVER leak into GUID_B dossier even with identical nickname & IP'
  );
});

test('mergeAndDeduplicateBanHistory binds all bans across multiple nicknames to one player profile without double counting', () => {
  const identity = extractPlayerIdentity({
    playerGuid: GUID_A,
    steamId: '76561198000000001',
    currentNickname: 'NewNick',
    allNicknames: [{ name: 'OldNick' }, { name: 'MidNick' }, { name: 'NewNick' }],
    lastIp: '203.0.113.10',
    allIps: [{ ip: '203.0.113.10' }, { ip: '203.0.113.11' }],
  });

  const ban1 = {
    id: 'ban-1',
    playerName: 'OldNick',
    playerGuid: GUID_A,
    targetGuid: GUID_A,
    reason: 'Тимкилл',
    duration: '1 час',
    bannedBy: 'Admin1',
    bannedAt: '2026-01-10T10:00:00.000Z',
    expiresAt: '2026-01-10T11:00:00.000Z',
    serverId: 'srv-1',
    active: false,
  };
  const ban2 = {
    id: 'ban-2',
    playerName: 'MidNick',
    playerGuid: GUID_A,
    targetGuid: GUID_A,
    reason: 'Оскорбления',
    duration: '24 часа',
    bannedBy: 'Admin2',
    bannedAt: '2026-02-15T12:00:00.000Z',
    expiresAt: '2026-02-16T12:00:00.000Z',
    serverId: 'srv-2',
    active: false,
  };
  // Legacy IP-only ban under OldNick without GUID -> should still attach to playerA
  const legacyBan3 = {
    id: 'ban-3',
    playerName: 'OldNick',
    playerGuid: '',
    targetGuid: '',
    targetIp: '203.0.113.11',
    reason: 'Спам',
    duration: '30 минут',
    bannedBy: 'Admin1',
    bannedAt: '2026-03-01T15:00:00.000Z',
    expiresAt: '2026-03-01T15:30:00.000Z',
    serverId: 'srv-1',
    active: false,
  };

  // Duplicate of ban1 stored in ban_history_json under a legacy synthetic id
  const storedHistory = [
    {
      id: '2026-01-10T10:00:00.000Z-Тимкилл',
      reason: 'Тимкилл',
      duration: '1 час',
      bannedBy: 'Admin1',
      bannedAt: '2026-01-10T10:00:00.000Z',
      expiresAt: '2026-01-10T11:00:00.000Z',
      active: false,
    },
    // Contaminated entry from another real GUID -> must be stripped
    {
      id: 'ban-wrong-player',
      targetGuid: GUID_B,
      reason: 'Wrong Player Ban',
      duration: 'Навсегда',
      bannedBy: 'Admin1',
      bannedAt: '2026-03-05T10:00:00.000Z',
      expiresAt: 'PERMANENT',
      active: true,
    },
  ];

  const matched = [ban1, ban2, legacyBan3].filter((b) => doesBanBelongToPlayer(b, identity));
  assert.equal(matched.length, 3);

  const serverNames = new Map([
    ['srv-1', 'Arma 3 Main'],
    ['srv-2', 'Arma 3 Event'],
  ]);

  const merged = mergeAndDeduplicateBanHistory({
    storedHistory,
    matchedBans: matched,
    nowMs: new Date('2026-04-01T00:00:00.000Z').getTime(),
    serverNameById: serverNames,
    playerIdentity: identity,
  });

  assert.equal(merged.length, 3, 'Duplicate ban1 and wrong-GUID ban must be collapsed/dropped');
  assert.equal(merged[0].id, 'ban-3');
  assert.equal(merged[0].playerName, 'OldNick');
  assert.equal(merged[0].serverName, 'Arma 3 Main');
  assert.equal(merged[1].id, 'ban-2');
  assert.equal(merged[1].playerName, 'MidNick');
  assert.equal(merged[1].serverName, 'Arma 3 Event');
  assert.equal(merged[2].id, 'ban-1');
  assert.equal(merged[2].playerName, 'OldNick');
  assert.equal(merged[2].unbanType, 'expired');

  // Verify banCountResetAt filters inactive bans before reset from BOTH storedHistory and matchedBans
  const afterReset = mergeAndDeduplicateBanHistory({
    storedHistory,
    matchedBans: matched,
    resetAtIso: '2026-02-20T00:00:00.000Z',
    nowMs: new Date('2026-04-01T00:00:00.000Z').getTime(),
    serverNameById: serverNames,
    playerIdentity: identity,
  });
  assert.equal(afterReset.length, 1);
  assert.equal(afterReset[0].id, 'ban-3');
});

test('findVerifiedLiveSlot never returns a slot occupied by a different real BattlEye GUID', () => {
  const livePlayers = [
    { slotId: 0, guid: GUID_B, name: 'Alex', ipAddress: '198.51.100.30' },
    { slotId: 4, guid: '11112222333344445555666677778888', name: 'Other', ipAddress: '10.1.1.1' },
  ];

  // Player A (GUID_A) is offline, while Player B (GUID_B) sits in slot #0 with same nick & IP!
  const slotWhenOffline = findVerifiedLiveSlot(livePlayers, {
    guid: GUID_A,
    name: 'Alex',
    ipAddress: '198.51.100.30',
  });
  assert.equal(
    slotWhenOffline,
    null,
    'MUST return null when GUID_A is offline; MUST NEVER return slot #0 belonging to GUID_B'
  );

  // When Player A joins slot #7, exact GUID match returns 7
  const liveWithA = [
    ...livePlayers,
    { slotId: 7, guid: GUID_A, name: 'RenamedAlex', ipAddress: '198.51.100.99' },
  ];
  const slotWhenOnline = findVerifiedLiveSlot(liveWithA, {
    guid: GUID_A,
    name: 'Alex',
    ipAddress: '198.51.100.30',
  });
  assert.equal(slotWhenOnline, 7);
});

test('Windows launchSettings resolves PORTABLE_EXECUTABLE_FILE and persists HKCU Run registry state accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arma-launch-test-'));
  // Mock Windows Registry in-memory store for reg.exe invocations
  const regStore = new Map();
  const mockExecSync = (_cmd, args) => {
    const sub = String(args[0] || '').toLowerCase();
    const key = String(args[1] || '');
    const vIdx = args.indexOf('/v');
    const valName = vIdx >= 0 ? String(args[vIdx + 1]) : '';
    const fullKey = `${key}\\${valName}`;

    if (sub === 'add') {
      const dIdx = args.indexOf('/d');
      const data = dIdx >= 0 ? String(args[dIdx + 1]) : '';
      regStore.set(fullKey, data);
      return 'The operation completed successfully.\r\n';
    }
    if (sub === 'delete') {
      if (!regStore.has(fullKey)) throw new Error('ERROR: The system was unable to find the specified registry key or value.');
      regStore.delete(fullKey);
      return 'The operation completed successfully.\r\n';
    }
    if (sub === 'query') {
      if (!regStore.has(fullKey)) throw new Error('ERROR: The system was unable to find the specified registry key or value.');
      return `\r\n${key}\r\n    ${valName}    REG_SZ    ${regStore.get(fullKey)}\r\n`;
    }
    throw new Error(`Unexpected reg.exe subcommand: ${sub}`);
  };

  try {
    const portablePath = 'D:\\Games\\ArmaCommander\\Arma-Commander-Portable-0.4.5.exe';
    const tempExtractedExecPath = 'C:\\Users\\User\\AppData\\Local\\Temp\\2abc\\Arma Commander RCON.exe';

    const resolvedExe = resolvePersistentExecutablePath(
      { PORTABLE_EXECUTABLE_FILE: portablePath },
      tempExtractedExecPath
    );
    assert.equal(resolvedExe, path.resolve(portablePath));
    assert.equal(formatWindowsRunCommand(resolvedExe, ['--hidden']), `"${path.resolve(portablePath)}" --hidden`);
    assert.equal(getRegistryValueName('client'), 'ArmaCommanderRCON');
    assert.equal(getRegistryValueName('server'), 'ArmaCommanderServer');
    assert.equal(getRegistryValueName('node'), 'ArmaCommanderNode');

    const baseOpts = {
      platform: 'win32',
      userDataDir: tmpDir,
      role: 'client',
      hasPackagedRoleMarker: false,
      env: { PORTABLE_EXECUTABLE_FILE: portablePath },
      execPath: tempExtractedExecPath,
      execSyncImpl: mockExecSync,
    };

    // Initially disabled
    const init = getLaunchSettingsState(baseOpts);
    assert.equal(init.openAtLogin, false);
    assert.equal(init.startMinimized, false);

    // Enable openAtLogin + startMinimized
    const enabledRes = applyLaunchSettingsState({ openAtLogin: true, startMinimized: true }, baseOpts);
    assert.equal(enabledRes.success, true);
    assert.equal(enabledRes.openAtLogin, true);
    assert.equal(enabledRes.startMinimized, true);
    assert.ok(enabledRes.command.includes(path.resolve(portablePath)));
    assert.ok(enabledRes.command.includes('--hidden'));

    // Re-read state (simulating reopening Settings modal or rebooting app) -> MUST stay checked!
    const reread = getLaunchSettingsState(baseOpts);
    assert.equal(reread.openAtLogin, true);
    assert.equal(reread.startMinimized, true);

    // Disable startMinimized only -> openAtLogin stays checked
    const noHiddenRes = applyLaunchSettingsState({ openAtLogin: true, startMinimized: false }, baseOpts);
    assert.equal(noHiddenRes.success, true);
    assert.equal(noHiddenRes.openAtLogin, true);
    assert.equal(noHiddenRes.startMinimized, false);
    assert.equal(noHiddenRes.command.includes('--hidden'), false);

    // Disable auto-start completely
    const disabledRes = applyLaunchSettingsState({ openAtLogin: false, startMinimized: false }, baseOpts);
    assert.equal(disabledRes.success, true);
    assert.equal(disabledRes.openAtLogin, false);
    assert.equal(disabledRes.startMinimized, false);
    assert.equal(getLaunchSettingsState(baseOpts).openAtLogin, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
