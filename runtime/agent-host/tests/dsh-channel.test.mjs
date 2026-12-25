import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { ModelChannels, targetIdsOf } from '../lib/agents/channels.js';
import { channelHomeDir, retainChannelHome, syncAcpChannelFiles } from '../lib/agents/acp-env.js';
import { DSH_CHANNEL_KEY_ENV, DSH_CHANNEL_PROVIDER, dshChannelOverlay, ensureDshChannelModel, peerSetupDefaults, prepareDshChannel } from '../lib/agents/dsh-channel.js';

const channel = (overrides = {}) => ({ id: 'shared', name: 'Shared', endpoints: { responses: 'https://model.example/v1' }, models: ['model-one', 'model-two'], ...overrides });
const gateway = { v1Url: 'http://127.0.0.1:12345/gw/dsh/v1', rootUrl: 'http://127.0.0.1:12345/gw/dsh', token: 'test-loopback-token' };
async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-shared-test-'));
  t.after(async () => {
    assert.ok(resolve(root).startsWith(join(resolve(tmpdir()), 'dsh-shared-test-')));
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

for (const [protocol, api, url, expected] of [
  ['responses', 'openai-responses', 'https://model.example/v1', 'https://model.example/v1'],
  ['openai', 'openai-completions', 'https://model.example/v1', 'https://model.example/v1'],
  ['anthropic', 'anthropic-messages', 'https://model.example/v1', 'https://model.example'],
  ['gemini', 'google-generative-ai', 'https://model.example', 'https://model.example/v1beta'],
]) {
  test(`direct ${protocol} maps protocol and base URL without replacing the provider dictionary`, () => {
    const patch = dshChannelOverlay(channel({ endpoints: { [protocol]: url } }));
    const row = patch[0].insert[0];
    assert.equal(row.name, '@deepseek-ai/dsh-llm-pi-ai/provider');
    assert.equal(row.config.api, api);
    assert.equal(row.config.baseURL, expected);
    assert.deepEqual(patch[1], { id: 'acp', config: { provider: DSH_CHANNEL_PROVIDER, model: 'model-one' } });
    assert.ok(!JSON.stringify(patch).includes('deepseek-official'));
    assert.ok(!patch.some(row => row.id === 'llm-pi-ai'));
  });
}

test('model slot wins, context tags are removed and model ids are unique', () => {
  const patch = dshChannelOverlay(channel({ models: ['claude[1m]', 'claude'], modelSlots: { default: 'preferred[1m]' } }));
  assert.equal(patch[1].config.model, 'preferred');
  assert.deepEqual(patch[0].insert[0].config.models, [{ id: 'preferred' }, { id: 'claude' }]);
});

test('gateway overlay uses only the server loopback endpoint and environment token reference', async t => {
  const root = await temporary(t);
  const route = prepareDshChannel({ directory: root, channel: channel({ transport: 'gateway', headers: { authorization: 'upstream-header-secret' }, extraEnv: { [DSH_CHANNEL_KEY_ENV]: 'conflicting-value' } }), key: 'upstream-real-secret', gatewayEndpoint: gateway });
  const text = await readFile(route.patchFile, 'utf8');
  const profile = JSON.parse(text)[0].insert[0].config;
  assert.equal(profile.api, 'openai-completions');
  assert.equal(profile.baseURL, gateway.v1Url);
  assert.equal(profile.apiKeyEnv, DSH_CHANNEL_KEY_ENV);
  assert.equal(profile.headers, undefined);
  assert.equal(route.env[DSH_CHANNEL_KEY_ENV], gateway.token);
  for (const secret of ['upstream-real-secret', gateway.token, 'upstream-header-secret', 'conflicting-value']) assert.ok(!text.includes(secret));
  assert.equal((await stat(route.patchFile)).mode & 0o777, 0o600);
});

test('direct key is child-only; channel changes get separate immutable overlays', async t => {
  const root = await temporary(t);
  const first = prepareDshChannel({ directory: root, channel: channel(), key: 'direct-test-secret' });
  const before = await readFile(first.patchFile, 'utf8');
  const second = prepareDshChannel({ directory: root, channel: channel({ models: ['new-model'] }), key: 'different-test-secret' });
  assert.equal(first.env[DSH_CHANNEL_KEY_ENV], 'direct-test-secret');
  assert.ok(!before.includes('direct-test-secret'));
  assert.notEqual(first.patchFile, second.patchFile);
  assert.equal(await readFile(first.patchFile, 'utf8'), before);
});

test('switching channels keeps old IDs resolvable for resume but selects only current-channel models', async t => {
  const root = await temporary(t);
  prepareDshChannel({ directory: root, channel: channel(), key: 'old-channel-key' });
  const next = prepareDshChannel({ directory: root, channel: channel({ id: 'next', models: ['new-model'] }), key: 'new-channel-key' });
  const overlay = JSON.parse(await readFile(next.patchFile, 'utf8'));
  assert.deepEqual(overlay[0].insert[0].config.models.map(each => each.id), ['model-one', 'model-two', 'new-model']);
  assert.deepEqual(next.models, ['new-model']);
});

test('missing gateway, key or model fails instead of falling back to official', async t => {
  const root = await temporary(t);
  assert.throws(() => prepareDshChannel({ directory: root, channel: channel({ transport: 'gateway' }), key: 'upstream' }), { code: 'gateway-unavailable' });
  assert.throws(() => prepareDshChannel({ directory: root, channel: channel() }), { code: 'missing-key' });
  assert.throws(() => dshChannelOverlay(channel({ models: [] })), { code: 'channel-model-required' });
  assert.throws(() => dshChannelOverlay(channel({ authHeader: 'x-api-key' })), { code: 'channel-unfit' });
});

test('unbinding removes only the managed DSH channel home', async t => {
  const root = await temporary(t);
  const directory = channelHomeDir(root, 'acp:dsh');
  const route = prepareDshChannel({ directory, channel: channel(), key: 'dummy' });
  const sentinel = join(root, 'unrelated-profile.json');
  await writeFile(sentinel, 'keep');
  syncAcpChannelFiles(root, 'acp:dsh', null);
  await assert.rejects(stat(route.patchFile), { code: 'ENOENT' });
  assert.equal(await readFile(sentinel, 'utf8'), 'keep');
});

test('unbinding defers DSH home cleanup until the launch lease is released', async t => {
  const root = await temporary(t);
  const directory = channelHomeDir(root, 'acp:dsh');
  const route = prepareDshChannel({ directory, channel: channel(), key: 'dummy' });
  const release = retainChannelHome(root, 'acp:dsh');
  syncAcpChannelFiles(root, 'acp:dsh', null);
  assert.equal(await readFile(route.patchFile, 'utf8').then(Boolean), true);
  release();
  await assert.rejects(stat(route.patchFile), { code: 'ENOENT' });
});

test('rebinding cancels cleanup queued by an earlier unbind', async t => {
  const root = await temporary(t);
  const directory = channelHomeDir(root, 'acp:dsh');
  const route = prepareDshChannel({ directory, channel: channel(), key: 'dummy' });
  const release = retainChannelHome(root, 'acp:dsh');
  syncAcpChannelFiles(root, 'acp:dsh', null);
  syncAcpChannelFiles(root, 'acp:dsh', channel());
  release();
  assert.equal(await readFile(route.patchFile, 'utf8').then(Boolean), true);
});

test('resume reconciles an official selection through the exact ACP model tuple', async () => {
  let current = JSON.stringify(['deepseek-official', 'deepseek-v4-flash']);
  const desired = JSON.stringify([DSH_CHANNEL_PROVIDER, 'model-one']);
  let picked;
  const session = { capabilities: { models: { current: () => ({ model: current }), list: async () => [{ id: desired }], set: async ref => { picked = ref; current = ref.model; return { kind: 'switched' }; } } } };
  await ensureDshChannelModel(session, { provider: DSH_CHANNEL_PROVIDER, model: 'model-one', models: ['model-one', 'model-two'] });
  assert.deepEqual(picked, { model: desired });
});

test('a user-selected model within the bound channel survives resume', async () => {
  const session = { capabilities: { models: { current: () => ({ model: JSON.stringify([DSH_CHANNEL_PROVIDER, 'model-two']) }), set: () => assert.fail('must not reset an allowed selection') } } };
  await ensureDshChannelModel(session, { provider: DSH_CHANNEL_PROVIDER, model: 'model-one', models: ['model-one', 'model-two'] });
});

test('room peer defaults cannot switch a freshly opened DSH channel session to the official model', () => {
  const defaults = { model: 'deepseek-official/deepseek-v4-flash', effort: 'high', mode: 'plan' };
  assert.deepEqual(peerSetupDefaults(defaults, true), { effort: 'high', mode: 'plan' });
  assert.equal(peerSetupDefaults(defaults, false), defaults);
  assert.deepEqual(peerSetupDefaults({ effort: 'high' }, true), { effort: 'high' });
});

test('a refused or unavailable resumed-model switch fails closed', async () => {
  const route = { provider: DSH_CHANNEL_PROVIDER, model: 'model-one', models: ['model-one'] };
  await assert.rejects(ensureDshChannelModel({ capabilities: {} }, route), { code: 'channel-model-unavailable' });
  const id = JSON.stringify([route.provider, route.model]);
  const session = { capabilities: { models: { current: () => ({ model: 'old' }), list: async () => [{ id }], set: async () => ({ kind: 'refused', reason: 'no' }) } } };
  await assert.rejects(ensureDshChannelModel(session, route), { code: 'channel-model-unavailable' });
});

async function registry(t) {
  const root = await temporary(t), tokens = new Map();
  const emptyStore = () => ({ read: () => ({ active: null, channels: [] }) });
  const module = {
    fileChannelTokens: () => ({ read: id => tokens.get(id), write: (id, key) => tokens.set(id, key), erase: id => tokens.delete(id) }),
    channelTokenRef: id => `TOKEN_${id}`,
    channelProfileSlug: name => name.toLowerCase().replace(/[^a-z0-9-]/g, '-'),
    validateCodexBaseUrl: url => url,
    fileClaudeChannels: emptyStore,
    fileCodexChannels: emptyStore,
    fileClaudePrefs: () => ({}),
    fileCodexPrefs: () => ({}),
  };
  const file = join(root, 'model-channels.json');
  return { root, file, tokens, channels: new ModelChannels({ module, file, dataRoot: root, dirOf: id => join(root, 'backends', id), login: {} }) };
}

test('DSH ACP is advertised independently of native DSH and unrelated backends', () => {
  assert.deepEqual(targetIdsOf(new Map([['acp:dsh', {}], ['codex', {}], ['dsh', {}]])), ['codex', 'acp:dsh']);
});

test('registry binds, edits and unbinds DSH without changing native DSH association', async t => {
  const { channels } = await registry(t);
  const saved = await channels.save({ name: 'Test', endpoints: { responses: 'https://model.example/v1' }, models: ['one'], key: 'dummy-key' });
  assert.ok(saved.channel.fits.includes('acp:dsh'));
  assert.ok(saved.channel.fits.includes('codex'));
  assert.ok(!saved.channel.fits.includes('claude'));
  await channels.dsh(saved.channel.id, 'existing-web-route');
  await channels.use(saved.channel.id, 'acp:dsh', true);
  assert.equal(channels.resolveForBackend('acp:dsh', { strict: true }).channel.id, saved.channel.id);
  assert.equal(channels.resolveForBackend('codex'), null);
  await channels.save({ channelId: saved.channel.id, name: 'Updated', endpoints: { responses: 'https://other.example/v1' }, models: ['two'] });
  assert.equal(channels.resolveForBackend('acp:dsh', { strict: true }).channel.models[0], 'two');
  await channels.use(null, 'acp:dsh', false);
  assert.equal(channels.resolveForBackend('acp:dsh', { strict: true }), null);
  assert.equal((await channels.list()).find(row => row.id === saved.channel.id).dsh, 'existing-web-route');
});

test('registry requires models for DSH, while other gateway agents retain their behavior', async t => {
  const { channels } = await registry(t);
  const { channel: saved } = await channels.save({ name: 'No models', endpoints: { openai: 'https://model.example/v1' }, models: [], key: 'dummy', transport: 'gateway' });
  assert.ok(!saved.fits.includes('acp:dsh'));
  assert.ok(saved.fits.includes('claude'));
  await assert.rejects(channels.use(saved.id, 'acp:dsh', true), { code: 'channel-unfit' });
});

test('strict DSH resolution distinguishes unbound, missing key and dangling binding', async t => {
  const { channels, tokens, file } = await registry(t);
  assert.equal(channels.resolveForBackend('acp:dsh', { strict: true }), null);
  const { channel: saved } = await channels.save({ name: 'Test', endpoints: { openai: 'https://model.example/v1' }, models: ['one'], key: 'dummy' });
  await channels.use(saved.id, 'acp:dsh', true);
  tokens.clear();
  assert.equal(channels.resolveForBackend('acp:dsh'), null);
  assert.throws(() => channels.resolveForBackend('acp:dsh', { strict: true }), { code: 'missing-key' });
  await writeFile(file, JSON.stringify({ channels: [], bindings: { 'acp:dsh': 'gone' } }));
  assert.throws(() => channels.resolveForBackend('acp:dsh', { strict: true }), { code: 'unknown-channel' });
});

test('removing a shared channel clears its DSH binding', async t => {
  const { channels } = await registry(t);
  const { channel: saved } = await channels.save({ name: 'Test', endpoints: { openai: 'https://model.example/v1' }, models: ['one'], key: 'dummy' });
  await channels.use(saved.id, 'acp:dsh', true);
  await channels.remove(saved.id);
  assert.equal(channels.resolveForBackend('acp:dsh', { strict: true }), null);
});
