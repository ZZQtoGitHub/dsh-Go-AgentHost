import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentHub } from '../lib/agents/hub.js';
import { ModelChannels, targetIdsOf } from '../lib/agents/channels.js';
import { resolveRoute } from '../lib/agents/route-model.js';
import { RouteStore } from '../lib/agents/route-store.js';
import { validateCodexBaseUrl } from '../lib/vendor/agent-backends/agent-backends.mjs';

async function fixture(t, read = id => !id.endsWith('-empty')) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hub-routes-'));
  const hub = new AgentHub({ dataRoot, personalRoutes: true, gatewayFactory: () => assert.fail('unexpected gateway startup'),
    load: async () => ({ ACP_PRESETS: [], claudeBackend: { id: 'claude' }, codexBackend: { id: 'codex' },
      validateCodexBaseUrl, channelTokenRef: id => id, fileChannelTokens: () => ({ read }) }) });
  t.after(async () => { await hub.dispose(); await rm(dataRoot, { recursive: true, force: true }); });
  return { hub, dataRoot, store: new RouteStore(dataRoot) };
}

test('empty route inspection creates no stores', async t => {
  const { hub, dataRoot } = await fixture(t);
  assert.deepEqual(await hub.routeStatus(), []);
  await assert.rejects(hub.resolveRoute('absent'), { code: 'unknown-route' });
  assert.deepEqual(await readdir(dataRoot), []);
});

test('Hub preflight isolates failures, returns detached metadata and observes channel changes', async t => {
  const { hub, dataRoot, store } = await fixture(t);
  const file = join(dataRoot, 'model-channels.json');
  await writeFile(file, JSON.stringify({ channels: [
    { id: 'one', models: [], modelSlots: { default: 'm' }, headers: {}, extraEnv: {}, endpoints: { responses: 'https://example.invalid/v1' } },
    { id: 'empty', models: ['m'] }, { id: 'gw', models: ['m'], transport: 'gateway' },
  ] }));
  const base = { id: 'main', channelId: 'one', model: 'm', backendIds: ['codex', 'other'], capabilities: ['coding'] };
  const saved = await store.save(base);
  saved.backendIds.length = 0;
  const cases = [ ['unknown-channel', { channelId: 'gone' }], ['missing-key', { channelId: 'empty' }],
    ['gateway-unavailable', { channelId: 'gw' }], ['model-unavailable', { model: 'other' }],
    ['backend-unavailable', { backendIds: ['other'] }], ['channel-unfit', { backendIds: ['claude'] }] ];
  for (const [id, fields] of cases) await store.save({ ...base, id, ...fields });
  const [first, ...failed] = await hub.routeStatus();
  assert.equal(first.ok, true);
  assert.deepEqual(first.backendIds, ['codex']);
  first.route.capabilities.length = 0;
  const result = await hub.resolveRoute('main');
  assert.deepEqual(result.route.capabilities, ['coding']);
  assert.deepEqual(result.channel, { id: 'one', transport: 'direct', models: ['m'], available: true });
  assert.deepEqual(failed.map(row => row.reason), cases.map(([id]) => id));
  for (const [code] of cases) await assert.rejects(hub.resolveRoute(code), { code });
  await writeFile(file, JSON.stringify({ channels: [] }));
  await assert.rejects(hub.resolveRoute('main'), { code: 'unknown-channel' });
});

test('targeted refresh skips unrelated lookups and isolates invalid or unreadable channels', async t => {
  let reads = 0;
  const { hub, dataRoot } = await fixture(t, id => {
    reads++;
    if (id.endsWith('-broken')) throw new Error('private diagnostic');
    return true;
  });
  const file = join(dataRoot, 'model-channels.json');
  const valid = { id: 'one', models: ['m'], endpoints: { anthropic: 'https://example.invalid' } };
  await writeFile(file, JSON.stringify({ channels: [null, valid,
    { ...valid, id: 'bad-model', models: ['m', { unexpected: true }] },
    { ...valid, id: 'bad-endpoint', endpoints: { responses: { unexpected: true } } },
    { ...valid, id: 'bad-transport', transport: 'unknown' },
    { ...valid, id: 'duplicate' }, { ...valid, id: 'duplicate' }, { ...valid, id: 'broken' },
  ] }));
  const route = await hub.saveRoute({ id: 'main', channelId: 'one', model: 'm' });
  for (const id of ['bad-model', 'bad-endpoint', 'bad-transport', 'duplicate', 'broken']) {
    await hub.saveRoute({ id, channelId: id, model: 'm' });
  }
  assert.deepEqual(await hub.routeStatus('missing'), []);
  assert.equal(reads, 0);
  assert.deepEqual(await hub.routeStatus('main'), [{ route, ok: true, transport: 'direct', backendIds: ['claude'] }]);
  assert.equal(reads, 1);
  const [healthy, ...failed] = await hub.routeStatus();
  assert.equal(healthy.ok, true);
  assert.equal(failed.length, 5);
  for (const row of failed) {
    assert.equal(row.reason, 'channel-inspection-failed');
    await assert.rejects(hub.resolveRoute(row.route.id), {
      code: 'channel-inspection-failed', message: 'could not inspect the route channel',
    });
  }
  await writeFile(file, 'unreadable channel store');
  assert.deepEqual(await hub.routeStatus('main'), [{ route, ok: false, reason: 'channel-inspection-failed' }]);
  await assert.rejects(hub.resolveRoute('main'), { code: 'channel-inspection-failed' });
});

test('Hub route management persists metadata without starting sessions or gateways', async t => {
  const { hub, dataRoot } = await fixture(t);
  const saved = await hub.saveRoute({ id: 'review', channelId: 'shared', model: 'm', backendIds: ['codex'] });
  assert.equal(saved.id, 'review');
  assert.deepEqual(await hub.routeStatus(), [{ route: saved, ok: false, reason: 'unknown-channel' }]);
  await assert.rejects(hub.removeRoute('review'), { code: 'bad-request' });
  assert.equal(await hub.removeRoute('review', saved.updatedAt), true);
  await assert.rejects(hub.removeRoute('review', saved.updatedAt), { code: 'route-conflict' });
  assert.deepEqual(await hub.routeStatus(), []);
  assert.deepEqual(await readdir(dataRoot), ['personal-routes.json']);
});

test('damaged endpoint strings and auth settings cannot masquerade as compatible channels', async t => {
  let reads = 0;
  const { hub, dataRoot } = await fixture(t, () => { reads++; return true; });
  const valid = { id: 'ok', models: ['m'], endpoints: { responses: 'https://example.invalid/v1' } };
  const channels = [valid, { ...valid, id: 'blank', endpoints: { responses: '' } },
    { ...valid, id: 'malformed', endpoints: { responses: 'not an endpoint' } },
    { ...valid, id: 'header', authHeader: 'unknown' }, { ...valid, id: 'slots', modelSlots: [] }];
  await writeFile(join(dataRoot, 'model-channels.json'), JSON.stringify({ channels }));
  for (const { id } of channels) await hub.saveRoute({ id, channelId: id, backendIds: ['codex'], model: 'm' });
  const [healthy, ...rest] = await hub.routeStatus();
  assert.equal(healthy.ok, true);
  assert.deepEqual(rest.map(r => r.reason), Array(4).fill('channel-inspection-failed'));
  assert.equal(reads, 1);
});

test('preflight reuses endpoint rules for direct, gateway and custom targets without probing Pi', async t => {
  const { dataRoot } = await fixture(t);
  const file = join(dataRoot, 'model-channels.json');
  const registry = new ModelChannels({ dataRoot, file, module: {
    validateCodexBaseUrl, fileChannelTokens: () => ({ read: () => true }), channelTokenRef: id => id,
  } });
  const backendIds = ['codex', 'claude', 'acp:agy', 'acp:gemini', 'acp:qwen', 'acp:pi', 'acp:opencode', 'acp:custom-a', 'acp:dsh', 'other'];
  const targets = targetIdsOf(new Map(backendIds.map(id => [id, {}])));
  const url = 'https://example.invalid/v1';
  const rows = [
    { id: 'gemini', endpoints: { gemini: '' } }, { id: 'chat', endpoints: { openai: url } },
    { id: 'gateway', transport: 'gateway', endpoints: { openai: '' }, authHeader: 'x-api-key' },
    { id: 'provider-only', endpoints: {}, piProvider: 'example' }, { id: 'empty', endpoints: {} },
  ];
  await writeFile(file, JSON.stringify({ channels: rows.map(row => ({ ...row, models: ['m'] })) }));
  const channels = registry.routeMetadata(new Set(rows.map(row => row.id)), targets);
  const check = (channelId, gatewayAvailable = false) => resolveRoute({ id: 'route', channelId, model: 'm' },
    { channels, backendIds, gatewayAvailable }).backendIds;
  const multi = ['acp:pi', 'acp:opencode', 'acp:custom-a', 'acp:dsh'];
  assert.deepEqual(check('gemini'), ['acp:agy', 'acp:gemini', ...multi]);
  assert.deepEqual(check('chat'), ['acp:qwen', ...multi]);
  assert.throws(() => check('gateway'), { code: 'gateway-unavailable' });
  assert.deepEqual(check('gateway', true), backendIds.filter(id => id !== 'other'));
  for (const id of ['empty', 'provider-only']) assert.throws(() => check(id), { code: 'channel-unfit' });
  assert.deepEqual(await readdir(dataRoot), ['model-channels.json']);
});

test('shutdown finishes accepted route writes and refuses later operations', async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hub-routes-stop-'));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const hub = new AgentHub({ dataRoot, personalRoutes: true });
  const pending = Promise.all(['one', 'two'].map(id => hub.saveRoute({ id, channelId: 'shared', model: 'm' })));
  await hub.dispose();
  const rows = await new RouteStore(dataRoot).list();
  assert.deepEqual(rows, await pending);
  await assert.rejects(hub.saveRoute(rows[0], rows[0].updatedAt), { code: 'disposed' });
  await assert.rejects(hub.removeRoute('two', rows[1].updatedAt), { code: 'disposed' });
  await assert.rejects(hub.routeStatus(), { code: 'disposed' });
});
