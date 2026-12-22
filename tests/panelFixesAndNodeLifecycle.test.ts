import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  createDefaultBecConfig,
  createDefaultBecProfile,
} from '../src/types/serverModeration';

const require = createRequire(import.meta.url);
const { NodeAgent } = require('../electron/nodeAgentRuntime.cjs');

test('createDefaultBecProfile & createDefaultBecConfig deep-merge preserves explicit false booleans and nested overrides', () => {
  const profile = createDefaultBecProfile({
    enabled: true,
    badWords: {
      enabled: true,
      maxWarnings: 5,
      autoBanOnMaxWarnings: true,
      protectAdmins: false,
      asciiChatOnly: true,
    } as any,
    floodControl: {
      enabled: true,
      maxMessages: 7,
      windowSeconds: 12,
      protectAdmins: false,
    } as any,
    nickValidation: {
      enabled: false,
      asciiOnly: false,
      protectAdmins: false,
    } as any,
  });

  // Explicit toggles must NOT revert to defaults
  assert.equal(profile.enabled, true);
  assert.equal(profile.badWords.enabled, true);
  assert.equal(profile.badWords.maxWarnings, 5);
  assert.equal(profile.badWords.autoBanOnMaxWarnings, true);
  assert.equal(profile.badWords.protectAdmins, false);
  assert.equal(profile.badWords.asciiChatOnly, true);
  // Untouched nested defaults must still be hydrated
  assert.equal(typeof profile.badWords.warningMessageTemplate, 'string');
  assert.ok(profile.badWords.warningMessageTemplate.length > 0);

  assert.equal(profile.floodControl.enabled, true);
  assert.equal(profile.floodControl.maxMessages, 7);
  assert.equal(profile.floodControl.windowSeconds, 12);
  assert.equal(profile.floodControl.protectAdmins, false);

  assert.equal(profile.nickValidation.enabled, false);
  assert.equal(profile.nickValidation.asciiOnly, false);
  assert.equal(profile.nickValidation.protectAdmins, false);

  const cfg = createDefaultBecConfig({
    global: {
      enabled: true,
      badWords: { enabled: true, maxWarnings: 4 } as any,
      rss: { enabled: true, intervalMinutes: 10 } as any,
    } as any,
    perServerOverrides: {
      srv_2: {
        floodControl: { enabled: true, maxMessages: 9 } as any,
      } as any,
    },
  });

  assert.equal(cfg.global.enabled, true);
  assert.equal(cfg.global.badWords.enabled, true);
  assert.equal(cfg.global.badWords.maxWarnings, 4);
  assert.equal(cfg.global.rss.enabled, true);
  assert.equal(cfg.global.rss.intervalMinutes, 10);
  assert.equal(cfg.perServerOverrides.srv_2?.floodControl?.enabled, true);
  assert.equal(cfg.perServerOverrides.srv_2?.floodControl?.maxMessages, 9);
  assert.equal(typeof cfg.perServerOverrides.srv_2?.badWords?.warningMessageTemplate, 'string');
});

test('NodeAgent.parseArmaCommandLine extracts port, config, profiles, mods, and serverMods with quoted flags', () => {
  const agent = new NodeAgent({ nodeId: 'test-node', wsUrl: 'ws://127.0.0.1:3000/ws/nodes', token: 'tok' });

  const parsedA3 = agent.parseArmaCommandLine(
    '"C:\\Arma3\\arma3server_x64.exe" -port=2312 "-config=server_main.cfg" "-profiles=profiles" "-mod=@CBA_A3;@CUP_Core" "-serverMod=@extDB3" -autoInit'
  );
  assert.equal(parsedA3.port, 2312);
  assert.equal(parsedA3.configFile, 'server_main.cfg');
  assert.equal(parsedA3.profilesPath, 'profiles');
  assert.deepEqual(parsedA3.mods, ['@CBA_A3', '@CUP_Core']);
  assert.deepEqual(parsedA3.serverMods, ['@extDB3']);

  const parsedA2 = agent.parseArmaCommandLine(
    'D:\\Arma2OA\\arma2oaserver.exe -port=2302 -config="dayz_server.cfg" -mod=@DayZ'
  );
  assert.equal(parsedA2.port, 2302);
  assert.equal(parsedA2.configFile, 'dayz_server.cfg');
  assert.deepEqual(parsedA2.mods, ['@DayZ']);
});

test('NodeAgent discovers, attaches to an existing installed server, and detaches WITHOUT deleting any disk files', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arma-node-lifecycle-'));
  try {
    const srvDir = path.join(tmpRoot, 'Arma3_Production');
    const beDir = path.join(srvDir, 'battleye');
    const modDir = path.join(srvDir, '@CBA_A3');
    fs.mkdirSync(beDir, { recursive: true });
    fs.mkdirSync(modDir, { recursive: true });

    const exePath = path.join(srvDir, 'arma3server_x64.exe');
    const cfgPath = path.join(srvDir, 'server.cfg');
    const beCfgPath = path.join(beDir, 'BEServer_x64.cfg');

    fs.writeFileSync(exePath, 'MOCK_BINARY', 'utf8');
    fs.writeFileSync(
      cfgPath,
      [
        'hostname = "Arma 3 Production Server";',
        'maxPlayers = 80;',
        'passwordAdmin = "adm123";',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      beCfgPath,
      [
        'RConPassword secret_rcon_pass',
        'RConPort 2306',
        'MaxPing 250',
      ].join('\n'),
      'utf8'
    );

    const agent = new NodeAgent({
      nodeId: 'node-prod-1',
      wsUrl: 'ws://127.0.0.1:3000/ws/nodes',
      token: 'tok',
      userDataPath: tmpRoot,
    });

    // 1. Discover existing server folder on disk
    const disc = await agent.discoverExistingServersOnNode({ scanPaths: [tmpRoot] });
    assert.equal(disc.success, true);
    const found = disc.data.servers.find(
      (item: any) => path.resolve(item.installPath) === path.resolve(srvDir)
    );
    assert.ok(found, 'Existing Arma 3 installation folder should be discovered');
    assert.equal(found.hostname, 'Arma 3 Production Server');
    assert.equal(found.maxPlayers, 80);
    assert.equal(found.rconPort, 2306);
    assert.equal(found.rconPassword, 'secret_rcon_pass');
    assert.equal(found.gameType, 'arma3');
    assert.ok(Array.isArray(found.mods) && found.mods.includes('@CBA_A3'));

    // 2. Attach existing server without restarting or overwriting files
    const attachRes = await agent.attachExistingServerOnNode({
      serverId: 'srv-prod-1',
      installPath: srvDir,
      port: 2302,
      gameType: 'arma3',
      isAutoStart: false,
    });
    assert.equal(attachRes.success, true);
    assert.equal(attachRes.data.serverId, 'srv-prod-1');
    assert.equal(attachRes.data.importedConfig.rconPort, 2306);
    assert.equal(attachRes.data.importedConfig.rconPassword, 'secret_rcon_pass');

    // Simulate active Watchdog registration and verify detach is strictly non-destructive
    agent.activeServers.set('srv-prod-1', {
      pid: null,
      installPath: srvDir,
      modsPath: srvDir,
      gameType: 'arma3',
      port: 2302,
      attached: true,
    });

    // 3. Detach server from Watchdog — MUST NOT delete any files on disk
    const detachRes = agent.detachServerOnNode({
      serverId: 'srv-prod-1',
      stopProcess: false,
    });
    assert.equal(detachRes.success, true);
    assert.equal(detachRes.data.filesDeleted, false);
    assert.equal(agent.activeServers.has('srv-prod-1'), false);

    // Verify every single file on disk is still completely intact
    assert.equal(fs.existsSync(exePath), true, 'Executable must NOT be deleted on detach');
    assert.equal(fs.existsSync(cfgPath), true, 'server.cfg must NOT be deleted on detach');
    assert.equal(fs.existsSync(beCfgPath), true, 'BEServer_x64.cfg must NOT be deleted on detach');
    assert.equal(fs.existsSync(modDir), true, 'Mod directories must NOT be deleted on detach');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('NodeAgent strictly filters out Arma-Commander-Server.exe (AppData) and allows only real Arma game servers', () => {
  const agent = new NodeAgent({ nodeId: 'node-filter-test', wsUrl: 'ws://127.0.0.1:3000/ws/nodes', token: 'tok' });

  // MUST reject management app, node agent, Electron helpers, BEC, etc.
  assert.equal(
    agent.isRealArmaGameServerExecutable(
      'Arma-Commander-Server.exe',
      'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Arma-Commander-Server\\Arma-Commander-Server.exe'
    ),
    false
  );
  assert.equal(
    agent.isRealArmaGameServerExecutable(
      'Arma-Commander-Node.exe',
      'C:\\Users\\Administrator\\AppData\\Local\\Programs\\Arma-Commander-Node\\Arma-Commander-Node.exe'
    ),
    false
  );
  assert.equal(agent.isRealArmaGameServerExecutable('Arma-Commander-RCON.exe', ''), false);
  assert.equal(agent.isRealArmaGameServerExecutable('node.exe', ''), false);
  assert.equal(agent.isRealArmaGameServerExecutable('bec.exe', ''), false);

  // MUST allow genuine Arma dedicated server binaries
  assert.equal(agent.isRealArmaGameServerExecutable('arma3server_x64.exe', ''), true);
  assert.equal(agent.isRealArmaGameServerExecutable('arma3server.exe', 'D:\\Servers\\A3\\arma3server.exe'), true);
  assert.equal(agent.isRealArmaGameServerExecutable('arma2oaserver.exe', ''), true);
  assert.equal(agent.isRealArmaGameServerExecutable('ArmaReforgerServer.exe', ''), true);

  // UDP listening port inference
  assert.equal(agent.inferPortFromListeningUdp([54120, 2308, 2309, 2312]), 2308);
  assert.equal(agent.inferPortFromListeningUdp([2302, 2303, 2306]), 2302);
  assert.equal(agent.inferPortFromListeningUdp([]), 0);
});

test('NodeAgent.attachExistingServerOnNode attaches a live running PID even when Windows UAC hides installPath', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'arma-node-uac-'));
  try {
    const agent = new NodeAgent({
      nodeId: 'node-uac-test',
      wsUrl: 'ws://127.0.0.1:3000/ws/nodes',
      token: 'tok',
      userDataPath: tmpRoot,
    });
    const attachRes = await agent.attachExistingServerOnNode({
      serverId: 'srv-uac-live',
      pid: process.pid,
      installPath: '',
      port: 2308,
      gameType: 'arma3',
    });
    assert.equal(attachRes.success, true);
    assert.equal(attachRes.data.pid, process.pid);
    assert.equal(attachRes.data.running, true);
    assert.equal(agent.activeServers.has('srv-uac-live'), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

