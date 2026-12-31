import assert from 'node:assert/strict';
import test from 'node:test';
import { asBuffer, RtcChunkCodec } from '../lib/gateway/p2p.js';

test('transport uses only the visible bytes of a view', () => {
  const bytes = Uint8Array.of(9, 8, 1, 2, 3, 4, 7, 6);
  const codec = new RtcChunkCodec();
  for (const view of [new DataView(bytes.buffer, 2, 4), new Uint16Array(bytes.buffer, 2, 2)]) {
    const expected = Buffer.from([1, 2, 3, 4]);
    assert.deepEqual(asBuffer(view), expected);
    assert.deepEqual(codec.encode(view), [expected]);
  }
});

test('transport preserves buffers, shares raw bytes and encodes strings as UTF-8', () => {
  const buffer = Buffer.from([42]);
  assert.equal(asBuffer(buffer), buffer);
  const bytes = Uint8Array.of(1, 2);
  const result = asBuffer(bytes.buffer);
  bytes[0] = 3;
  assert.deepEqual(result, Buffer.from([3, 2]));
  assert.deepEqual(asBuffer('消息'), Buffer.from('消息', 'utf8'));
  assert.deepEqual(asBuffer(null), Buffer.alloc(0));
});
