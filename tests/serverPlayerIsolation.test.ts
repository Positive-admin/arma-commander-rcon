import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findStrictTargetServerForEvent,
  findStrictRconSessionForServer,
} from '../src/utils/serverSessionMatch';

test('findStrictRconSessionForServer isolates 4 servers sharing one IP when rconPort is masked (0)', () => {
  const servers = [
    { id: 'srv-arma2', name: 'Arma 2' },
    { id: 'srv-cup-backup', name: 'Arma 3 CUP&RHS backup server' },
    { id: 'srv-cup-main', name: 'Arma 3 CUP&RHS' },
    { id: 'srv-lite', name: 'Arma 3 Lite' },
  ];

  // Exactly reproduces the real production scenario:
  // peekRconLiveEvents returns masked rconPort: 0 and identical IP for all 4 servers,
  // with srv-cup-main appearing FIRST in the sessions list before srv-arma2.
  const sessions = [
    {
      key: 'srv-cup-main',
      serverId: 'srv-cup-main',
      serverName: 'Arma 3 CUP&RHS',
      ip: '198.51.100.10',
      rconPort: 0,
      players: [{ name: 'PlayerCup1' }, { name: 'PlayerCup2' }],
    },
    {
      key: 'srv-arma2',
      serverId: 'srv-arma2',
      serverName: 'Arma 2',
      ip: '198.51.100.10',
      rconPort: 0,
      players: [{ name: 'PlayerArma2A' }],
    },
  ];

  // Arma 2 MUST match ONLY srv-arma2, NEVER srv-cup-main
  const matchArma2 = findStrictRconSessionForServer(sessions, servers[0], '198.51.100.10', 0);
  assert.equal(matchArma2?.serverId, 'srv-arma2');

  // Arma 3 CUP&RHS MUST match srv-cup-main
  const matchCup = findStrictRconSessionForServer(sessions, servers[2], '198.51.100.10', 0);
  assert.equal(matchCup?.serverId, 'srv-cup-main');

  // Arma 3 Lite (currently has no active RCON session) MUST return null — NEVER borrow srv-cup-main's players!
  const matchLite = findStrictRconSessionForServer(sessions, servers[3], '198.51.100.10', 0);
  assert.equal(matchLite, null);

  // Backup server (no active session) MUST ALSO return null
  const matchBackup = findStrictRconSessionForServer(sessions, servers[1], '198.51.100.10', 0);
  assert.equal(matchBackup, null);
});

test('findStrictTargetServerForEvent never falls back to active server on unknown or mismatched serverId', () => {
  const servers = [
    { id: 'srv-arma2', name: 'Arma 2' },
    { id: 'srv-cup-main', name: 'Arma 3 CUP&RHS' },
  ];

  assert.equal(findStrictTargetServerForEvent(servers, 'srv-cup-main', 'Arma 3 CUP&RHS')?.id, 'srv-cup-main');
  assert.equal(findStrictTargetServerForEvent(servers, 'srv-arma2', 'Arma 2')?.id, 'srv-arma2');
  // Unknown serverId must return null instead of contaminating currently viewed server
  assert.equal(findStrictTargetServerForEvent(servers, 'srv-other-999', 'Arma 2'), null);
  assert.equal(findStrictTargetServerForEvent(servers, '', ''), null);
  // When serverId is absent, unique exact name matches safely
  assert.equal(findStrictTargetServerForEvent(servers, '', 'Arma 2')?.id, 'srv-arma2');
});
