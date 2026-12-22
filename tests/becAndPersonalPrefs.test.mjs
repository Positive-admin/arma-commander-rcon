import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { BridgeBecModerationRuntime } = require('../electron/modules/becModerationRuntime.cjs');

function createHarness(initialProfileOverrides = {}) {
  const sentCommands = [];
  const auditEntries = [];
  const bansIssued = [];
  let config = {
    global: {
      enabled: true,
      nickValidation: {
        enabled: true,
        minLength: 3,
        maxLength: 20,
        asciiOnly: false,
        disallowChars: '$@#',
        forbiddenPatterns: [{ id: 'f1', pattern: 'cheater', matchType: 'contains', enabled: true }],
        protectAdmins: true,
        kickMessage: 'Запрещённый ник: {reason}',
      },
      badWords: {
        enabled: true,
        maxWarnings: 2,
        warningResetMinutes: 60,
        autoBanOnMaxWarnings: false,
        banDurationMinutes: 60,
        asciiChatOnly: false,
        protectAdmins: true,
        warningMessageTemplate: '{player}, предупреждение {count}/{max}!',
        kickMessage: 'Кик за мат ({count}/{max})',
        rules: [{ id: 'bw1', pattern: 'badword', matchType: 'contains', enabled: true }],
      },
      floodControl: {
        enabled: true,
        maxMessages: 3,
        windowSeconds: 10,
        protectAdmins: true,
        kickMessage: 'Флуд в чате',
      },
      whitelist: {
        enabled: false,
        protectAdmins: true,
        entries: [{ guid: 'aaaa1111bbbb2222cccc3333dddd4444', label: 'Allowed' }],
        kickMessage: 'Только по Whitelist',
      },
      reservedSlots: {
        enabled: true,
        reservedCount: 1,
        protectAdmins: true,
        vipEntries: [{ guid: 'vip11111bbbb2222cccc3333dddd4444', label: 'VIP' }],
        kickMessage: 'Слот зарезервирован для VIP',
      },
      lobbyIdle: {
        enabled: true,
        maxIdleSeconds: 60,
        protectAdmins: true,
        warningMessage: '{player}, займите слот ({left}с)',
        kickMessage: 'Простой в лобби ({seconds}с)',
      },
      commands: [
        {
          id: 'cmd1',
          command: '!players',
          aliases: ['!online'],
          enabled: true,
          minLevel: 99,
          actionType: 'reply_text',
          template: 'Онлайн: {players}/{maxPlayers}',
        },
      ],
      adminOverrides: [{ guid: 'adm11111bbbb2222cccc3333dddd4444', level: 0 }],
      ...initialProfileOverrides,
    },
    perServerOverrides: {},
  };

  const runtime = new BridgeBecModerationRuntime({
    getConfig: () => config,
    sendRcon: async (srv, cmd) => {
      sentCommands.push({ serverId: srv.id, cmd });
      return { success: true };
    },
    getAdminIdentities: () => ({
      guids: new Set(['adm11111bbbb2222cccc3333dddd4444']),
      ips: new Set(),
      nicks: new Set(['masteradmin']),
    }),
    getActiveServers: () => [],
    recordAudit: (entry) => auditEntries.push(entry),
    onWarningBan: async (srv, player, reason, durationMin) => {
      bansIssued.push({ serverId: srv.id, player, reason, durationMin });
    },
  });

  return {
    runtime,
    sentCommands,
    auditEntries,
    bansIssued,
    setConfig: (next) => {
      config = next;
    },
  };
}

test('BEC nickValidation kicks invalid nicknames and protects admins', async () => {
  const { runtime, sentCommands, auditEntries } = createHarness();
  const srv = { id: 'srv-1', name: 'Arma 3 Main', maxPlayers: 64 };

  await runtime.onPlayersPoll({
    server: srv,
    players: [
      { slotId: 1, name: 'ab', guid: '11111111111111111111111111111111' }, // too short (<3)
      { slotId: 2, name: 'Bad$Name', guid: '22222222222222222222222222222222' }, // disallowed char '$'
      { slotId: 3, name: 'ProCheater99', guid: '33333333333333333333333333333333' }, // forbidden pattern
      { slotId: 4, name: 'a', guid: 'adm11111bbbb2222cccc3333dddd4444' }, // protected admin!
    ],
  });

  assert.equal(sentCommands.length, 3);
  assert.ok(sentCommands[0].cmd.startsWith('kick 1 [BattlEye]'));
  assert.ok(sentCommands[1].cmd.startsWith('kick 2 [BattlEye]'));
  assert.ok(sentCommands[2].cmd.startsWith('kick 3 [BattlEye]'));
  assert.equal(auditEntries.length, 3);
});

test('BEC badWords warning system warns first, then kicks (or bans) on maxWarnings', async () => {
  const { runtime, sentCommands, bansIssued } = createHarness();
  const srv = { id: 'srv-1', name: 'Arma 3 Main', maxPlayers: 64 };
  const players = [{ slotId: 5, name: 'ToxicPlayer', guid: '55555555555555555555555555555555' }];

  // 1st offense -> warning 1/2
  await runtime.onChatMessage({
    server: srv,
    message: 'you are a badword!',
    senderName: 'ToxicPlayer',
    senderGuid: '55555555555555555555555555555555',
    slotId: 5,
    players,
  });
  assert.equal(sentCommands.length, 1);
  assert.equal(sentCommands[0].cmd, 'say 5 ToxicPlayer, предупреждение 1/2!');

  // 2nd offense -> reaches maxWarnings=2 -> kick
  await runtime.onChatMessage({
    server: srv,
    message: 'another badword here',
    senderName: 'ToxicPlayer',
    senderGuid: '55555555555555555555555555555555',
    slotId: 5,
    players,
  });
  assert.equal(sentCommands.length, 2);
  assert.ok(sentCommands[1].cmd.startsWith('kick 5 [BattlEye] Кик за мат (2/2)'));
  assert.equal(bansIssued.length, 0);
});

test('BEC floodControl kicks player spamming above maxMessages inside windowSeconds', async () => {
  const { runtime, sentCommands } = createHarness();
  const srv = { id: 'srv-1', name: 'Arma 3 Main', maxPlayers: 64 };
  const players = [{ slotId: 7, name: 'Spammer', guid: '77777777777777777777777777777777' }];

  for (let i = 0; i < 4; i++) {
    await runtime.onChatMessage({
      server: srv,
      message: `hello ${i}`,
      senderName: 'Spammer',
      senderGuid: '77777777777777777777777777777777',
      slotId: 7,
      players,
    });
  }
  assert.equal(sentCommands.length, 1);
  assert.ok(sentCommands[0].cmd.startsWith('kick 7 [BattlEye] Флуд в чате'));
});

test('BEC reservedSlots kicks newest non-VIP when server exceeds publicCap, protecting VIPs & admins', async () => {
  const { runtime, sentCommands } = createHarness();
  const srv = { id: 'srv-1', name: 'Arma 3 Main', maxPlayers: 3 }; // reservedCount=1 -> publicCap=2

  // First two join (VIP + RegularOld)
  await runtime.onPlayersPoll({
    server: srv,
    players: [
      { slotId: 1, name: 'VipGuy', guid: 'vip11111bbbb2222cccc3333dddd4444' },
      { slotId: 2, name: 'RegularOld', guid: '88888888888888888888888888888888' },
    ],
  });
  assert.equal(sentCommands.length, 0);

  // Small delay so newest player has higher firstSeenMs
  await new Promise((r) => setTimeout(r, 15));

  // Third player (RegularNew) overflows reserved slot -> RegularNew must be kicked, not VIP or RegularOld
  await runtime.onPlayersPoll({
    server: srv,
    players: [
      { slotId: 1, name: 'VipGuy', guid: 'vip11111bbbb2222cccc3333dddd4444' },
      { slotId: 2, name: 'RegularOld', guid: '88888888888888888888888888888888' },
      { slotId: 3, name: 'RegularNew', guid: '99999999999999999999999999999999' },
    ],
  });
  assert.equal(sentCommands.length, 1);
  assert.ok(sentCommands[0].cmd.startsWith('kick 3 [BattlEye] Слот зарезервирован для VIP'));
});

test('BEC chat commands (!players / !online) respond with live online count', async () => {
  const { runtime, sentCommands } = createHarness();
  const srv = { id: 'srv-1', name: 'Arma 3 Main', maxPlayers: 64 };
  const players = [
    { slotId: 1, name: 'PlayerOne', guid: '11111111111111111111111111111111' },
    { slotId: 2, name: 'PlayerTwo', guid: '22222222222222222222222222222222' },
  ];

  await runtime.onChatMessage({
    server: srv,
    message: '!online',
    senderName: 'PlayerOne',
    senderGuid: '11111111111111111111111111111111',
    slotId: 1,
    players,
  });

  assert.equal(sentCommands.length, 1);
  assert.equal(sentCommands[0].cmd, 'say 1 Онлайн: 2/64');
});

test('BEC lobbyIdle warns and kicks players staying in lobby beyond maxIdleSeconds', async () => {
  const { runtime, sentCommands } = createHarness();
  const srv = { id: 'srv-1', name: 'Arma 3 Main', maxPlayers: 64 };
  const player = { slotId: 4, name: 'AfkLobby', guid: '44444444444444444444444444444444', inLobby: true };

  await runtime.onPlayersPoll({ server: srv, players: [player] });
  assert.equal(sentCommands.length, 0);

  // Backdate lobby firstSeenMs by 65 seconds to trigger timeout kick
  const key = 'srv-1:44444444444444444444444444444444';
  runtime.lobbyFirstSeenByKey.set(key, { firstSeenMs: Date.now() - 65000, warned: true });

  await runtime.onPlayersPoll({ server: srv, players: [player] });
  assert.equal(sentCommands.length, 1);
  assert.ok(sentCommands[0].cmd.startsWith('kick 4 [BattlEye] Простой в лобби'));
});
