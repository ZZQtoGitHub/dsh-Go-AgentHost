import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentError } from '../lib/agents/errors.js';
import { normalizeRoute, resolveRoute } from '../lib/agents/route-model.js';

test('normalizes a non-secret route and removes unknown policy fields', () => {
  const route = normalizeRoute({ id: 'main', channelId: 'openai', model: 'gpt-5', backendIds: ['acp:dsh', 'acp:dsh'], capabilities: ['coding'], policy: { maxLatency: 10, token: 'never-persist' } }, 123);
  assert.deepEqual(route, {
    version: 1, id: 'main', backendIds: ['acp:dsh'], channelId: 'openai', model: 'gpt-5', capabilities: ['coding'],
    policy: { maxLatency: 10 }, updatedAt: 123,
  });
  assert.equal('token' in route.policy, false);
});

test('resolves a route only against its bound channel and model', () => {
  const channel = { id: 'openai', models: ['gpt-5'], available: true, fits: ['acp:dsh'], headers: { internal: 'discard' },
    extraEnv: { INTERNAL: 'discard' }, endpoints: { responses: 'discard' }, bindings: ['other'] };
  const result = resolveRoute({ id: 'main', channelId: 'openai', model: 'gpt-5', backendIds: ['acp:dsh'] }, {
    channels: [channel], backendIds: ['acp:dsh'],
  });
  assert.deepEqual(result.channel, { id: 'openai', transport: 'direct', models: ['gpt-5'], available: true });
  result.channel.models.length = 0;
  assert.deepEqual(channel.models, ['gpt-5']);
  assert.deepEqual(result.backendIds, ['acp:dsh']);
});

test('matches the ordered intersection of requested, registered and channel-compatible backends', () => {
  const base = { id: 'r', channelId: 'c', model: 'm' };
  const channel = { id: 'c', models: ['m'], available: true, fits: ['codex', 'acp:dsh', 'absent'] };
  const context = { backendIds: ['claude', 'codex', 'acp:dsh'], channels: [channel] };
  const check = backendIds => resolveRoute({ ...base, backendIds }, context);
  assert.deepEqual(check(['acp:dsh', 'absent', 'claude', 'codex']).backendIds, ['acp:dsh', 'codex']);
  assert.deepEqual(check([]).backendIds, ['codex', 'acp:dsh']);
  assert.throws(() => check(['absent']), { code: 'backend-unavailable' });
  assert.throws(() => check(['absent', 'claude']), { code: 'channel-unfit' });
  channel.fits = [];
  assert.throws(() => check([]), { code: 'channel-unfit' });
});

test('returns structured failures instead of falling back', () => {
  for (const [input, expected] of [
    [{ id: 'r', channelId: 'nope', model: 'x' }, 'unknown-channel'],
    [{ id: 'r', channelId: 'c', model: 'x' }, 'missing-key'],
    [{ id: 'r', channelId: 'c', model: 'x' }, 'model-unavailable'],
  ]) {
    assert.throws(() => resolveRoute(input, { channels: expected === 'missing-key' ? [{ id: 'c', models: ['x'], available: false }] : [{ id: 'c', models: ['y'], available: true }] }), error => error instanceof AgentError && error.code === expected);
  }
  assert.throws(() => resolveRoute({ id: 'r', channelId: 'c', model: 'x' }, { channels: [{ id: 'c', transport: 'gateway', models: ['x'], available: true }], gatewayAvailable: false }), error => error.code === 'gateway-unavailable');
});
