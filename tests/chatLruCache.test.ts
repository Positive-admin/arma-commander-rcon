import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatMessageLruCache } from '../src/services/chatLruCache.ts';
import type { ChatMessage } from '../src/types/arma.ts';

function makeMsg(idx: number): ChatMessage {
  const ts = 1_700_000_000_000 + idx * 1000;
  return {
    id: `msg-${idx}`,
    serverId: 'srv-1',
    serverName: 'Arma 2',
    channel: 'global',
    senderName: `Player${idx}`,
    senderGuid: `guid-${idx}`,
    message: `Hello #${idx}`,
    timestamp: ts,
    createdAt: new Date(ts).toISOString(),
  };
}

test('ChatMessageLruCache preserves contiguous viewport window and evicts cold off-screen messages', () => {
  const cache = new ChatMessageLruCache(100);
  const messages = Array.from({ length: 260 }, (_, i) => makeMsg(i));

  // User is viewing messages 110..140
  cache.touchVisibleWindow(messages, 110, 140, 10);

  const res = cache.evictContiguousOutsideViewport(messages, 125, 100, {
    minRawIdx: 110,
    maxRawIdx: 140,
  });

  assert.equal(res.kept.length, 100);
  assert.equal(res.evictedIds.length, 160);
  assert.ok(res.keepStart <= 110, 'Protected viewport start must be retained');
  assert.ok(res.keepEnd > 140, 'Protected viewport end must be retained');

  // Verify contiguity (no gaps inside kept slice)
  const firstIdx = Number(res.kept[0].id.replace('msg-', ''));
  for (let i = 0; i < res.kept.length; i++) {
    assert.equal(res.kept[i].id, `msg-${firstIdx + i}`);
  }

  const stats = cache.getStats();
  assert.equal(stats.size, 100);
  assert.equal(stats.totalEvicted, 160);
});

test('ChatMessageLruCache keeps all messages when count <= capacity', () => {
  const cache = new ChatMessageLruCache(150);
  const messages = Array.from({ length: 80 }, (_, i) => makeMsg(i));
  const res = cache.evictContiguousOutsideViewport(messages, 40, 150);
  assert.equal(res.kept.length, 80);
  assert.equal(res.evictedIds.length, 0);
});
