import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  decodeBattlEyeTextPayload,
  reassembleServerBroadcast0x02,
  parseIncomingRconChatLine,
  splitBattlEyeSayCommand,
  isReforgerServerDescriptor,
  isReforgerOrSystemNoiseMessage,
} = require('../electron/modules/rconChatUtils.cjs');

function makePacket0x02(seq, payloadBuf) {
  const header = Buffer.from([0x42, 0x45, 0x00, 0x00, 0x00, 0x00, 0xff, 0x02, seq & 0xff]);
  return Buffer.concat([header, payloadBuf]);
}

function makeMultiPacket0x02(seq, total, idx, chunkBuf) {
  const header = Buffer.from([
    0x42, 0x45, 0x00, 0x00, 0x00, 0x00,
    0xff, 0x02, seq & 0xff,
    0x00, total & 0xff, idx & 0xff,
  ]);
  return Buffer.concat([header, chunkBuf]);
}

test('decodeBattlEyeTextPayload trims incomplete trailing multi-byte UTF-8 Cyrillic character cleanly without U+FFFD', () => {
  const full = '(Global) Игрок: Привет всем на сервере Арма 3';
  const fullBuf = Buffer.from(full, 'utf8');
  // Cut in the middle of a 2-byte Cyrillic letter ("П" or "р" or last letter)
  // Find a 2-byte Cyrillic byte pair and slice right after its lead byte
  let cutPos = fullBuf.length - 1;
  while (cutPos > 10 && (fullBuf[cutPos] & 0xc0) !== 0x80) {
    cutPos -= 1;
  }
  const truncatedMidChar = fullBuf.subarray(0, cutPos);
  const decoded = decodeBattlEyeTextPayload(truncatedMidChar);

  assert.equal(decoded.includes('\uFFFD'), false, 'Decoded text must NOT end with broken U+FFFD replacement char');
  assert.ok(decoded.startsWith('(Global) Игрок: Привет'));

  // Trailing NUL bytes are also stripped cleanly
  const withNulls = Buffer.concat([Buffer.from('(Side) Alex: тест', 'utf8'), Buffer.from([0x00, 0x00])]);
  assert.equal(decodeBattlEyeTextPayload(withNulls), '(Side) Alex: тест');
});

test('reassembleServerBroadcast0x02 handles single-packet and out-of-order multi-packet 0x02 with UTF-8 split across fragments', () => {
  const session = {};

  // Single-packet 0x02
  const singlePkt = makePacket0x02(1, Buffer.from('(Global) Player1: Тест одного пакета', 'utf8'));
  const singleRes = reassembleServerBroadcast0x02(session, singlePkt);
  assert.equal(singleRes.ready, true);
  assert.equal(singleRes.text, '(Global) Player1: Тест одного пакета');

  // Multi-packet 0x02 where a 2-byte Cyrillic character is split right across fragment 0 and fragment 1!
  const longText = '(Global) Player1: Очень длинное сообщение на русском языке, разделённое на два UDP-фрагмента';
  const fullBytes = Buffer.from(longText, 'utf8');
  // Deliberately split inside a 2-byte Cyrillic char
  let splitIdx = Math.floor(fullBytes.length / 2);
  if ((fullBytes[splitIdx] & 0xc0) !== 0x80) splitIdx += 1;

  const part0 = fullBytes.subarray(0, splitIdx);
  const part1 = fullBytes.subarray(splitIdx);

  // Arrive out of order: fragment 1 first, then fragment 0
  const r1 = reassembleServerBroadcast0x02(session, makeMultiPacket0x02(2, 2, 1, part1));
  assert.equal(r1.ready, false);

  const r2 = reassembleServerBroadcast0x02(session, makeMultiPacket0x02(3, 2, 0, part0));
  assert.equal(r2.ready, true);
  assert.equal(r2.text, longText, 'Split Cyrillic character across UDP fragments must reassemble losslessly');
});

test('parseIncomingRconChatLine supports multiline messages and nicknames with colons', () => {
  const multi = parseIncomingRconChatLine('(Side) Sniper: Первая строка\nВторая строка сообщения');
  assert.ok(multi);
  assert.equal(multi.channel, 'side');
  assert.equal(multi.senderName, 'Sniper');
  assert.equal(multi.message, 'Первая строка\nВторая строка сообщения');

  const colonNick = parseIncomingRconChatLine('(Global) RU:Alex: Всем привет!', ['RU:Alex', 'Other']);
  assert.ok(colonNick);
  assert.equal(colonNick.channel, 'global');
  assert.equal(colonNick.senderName, 'RU:Alex');
  assert.equal(colonNick.message, 'Всем привет!');

  const playerFmt = parseIncomingRconChatLine('Player #4 Pilot (Group): Нужна эвакуация на севере');
  assert.ok(playerFmt);
  assert.equal(playerFmt.channel, 'group');
  assert.equal(playerFmt.senderName, 'Pilot');
  assert.equal(playerFmt.message, 'Нужна эвакуация на севере');
});

test('isReforgerOrSystemNoiseMessage filters Arma Reforger RCON command & mission dump spam while preserving real chat', () => {
  assert.equal(
    isReforgerOrSystemNoiseMessage("unknown command 'say -1 [ОБЪЯВЛЕНИЕ]: тест'"),
    true
  );
  assert.equal(
    isReforgerOrSystemNoiseMessage('Found 37 mission(s) matching filter "":'),
    true
  );
  assert.equal(
    isReforgerOrSystemNoiseMessage(
      '{C47A1A6245A13B26}Missions/SP01_ReginaV2.conf\n{0648CDB32D6B02B3}Missions/SP02_AirSupport.conf'
    ),
    true
  );
  assert.equal(isReforgerOrSystemNoiseMessage('Привет всем на сервере!'), false);

  assert.equal(isReforgerServerDescriptor({ gameType: 'Arma Reforger', name: 'Server 5' }), true);
  assert.equal(isReforgerServerDescriptor({ gameType: 'Arma 3', name: 'Arma 3 CUP&RHS' }), false);
});

test('splitBattlEyeSayCommand splits long Russian say commands into <=120-byte UTF-8 chunks on word boundaries', () => {
  // Short command passes through unchanged
  const shortCmd = 'say -1 [Админ Admin]: Привет всем!';
  assert.deepEqual(splitBattlEyeSayCommand(shortCmd, 120), [shortCmd]);

  // Non-say commands pass through unchanged
  assert.deepEqual(splitBattlEyeSayCommand('players', 120), ['players']);

  // Long Russian admin broadcast (> 260 bytes UTF-8)
  const longCmd =
    'say -1 [Админ Admin]: Внимание игрокам! Через 10 минут состоится плановая перезагрузка сервера Arma 3, просьба завершить выполнение задач и занять безопасные позиции.';
  assert.ok(Buffer.byteLength(longCmd, 'utf8') > 250);

  const chunks = splitBattlEyeSayCommand(longCmd, 120);
  assert.ok(chunks.length >= 3, `Expected >= 3 chunks, got ${chunks.length}`);

  for (const ch of chunks) {
    const byteLen = Buffer.byteLength(ch, 'utf8');
    assert.ok(byteLen <= 120, `Chunk exceeded 120 UTF-8 bytes (${byteLen}): ${ch}`);
    assert.ok(ch.startsWith('say -1 '), `Every chunk must start with "say -1 ": ${ch}`);
    assert.equal(ch.includes('\uFFFD'), false, 'No broken UTF-8 characters allowed');
  }

  // Verify no words were lost across chunks
  const reconstructedBody = chunks
    .map((c) => c.replace(/^say\s+-1\s+(?:\[Админ Admin\]:\s*|\.\.\.\s*)?/, ''))
    .join(' ');
  assert.equal(
    reconstructedBody,
    'Внимание игрокам! Через 10 минут состоится плановая перезагрузка сервера Arma 3, просьба завершить выполнение задач и занять безопасные позиции.'
  );

  // Single unbroken giant Cyrillic word splits safely on UTF-8 codepoint boundaries
  const giantWordCmd = `say 5 ${'А'.repeat(80)}`;
  const giantChunks = splitBattlEyeSayCommand(giantWordCmd, 120);
  assert.ok(giantChunks.length >= 2);
  for (const ch of giantChunks) {
    assert.ok(Buffer.byteLength(ch, 'utf8') <= 120);
    assert.ok(ch.startsWith('say 5 '));
  }
  const rebuiltA = giantChunks.map((c) => c.replace(/^say 5 /, '')).join('');
  assert.equal(rebuiltA, 'А'.repeat(80));
});
