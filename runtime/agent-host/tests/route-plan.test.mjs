import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentHub } from '../lib/agents/hub.js';
import { createAgentCommands, runAgentCommand } from '../lib/agents/commands.js';
import { normalizeRoute, resolveRoute } from '../lib/agents/route-model.js';
import { planRoutes, recheckRoute } from '../lib/agents/route-plan.js';
import { RouteStore } from '../lib/agents/route-store.js';
import { validateCodexBaseUrl } from '../lib/vendor/agent-backends/agent-backends.mjs';

const criteria = { capabilities: ['审查', 'code'], minContextWindow: 128000 };
const row = (id, fields = {}) => normalizeRoute({ id, channelId: 'one', model: 'm', updatedAt: 17,
  backendIds: ['codex', 'claude'], capabilities: ['code', '审查', 'extra'],
  policy: { fallback: 'other', maxCost: 0, maxLatency: 1, contextWindow: 128000 }, ...fields });
const context = { channels: [{ id: 'one', transport: 'direct', available: true, models: ['m', 'unrelated'], fits: ['claude', 'codex'] }],
  backendIds: ['claude', 'codex'] };
const resolverFor = async () => route => resolveRoute(route, context);
const selection = { routeId: 'first', expectedUpdatedAt: 17, backendId: 'codex', transport: 'direct' };
const unexpected = () => assert.fail('unrelated state must not be consulted');

test('plans respect the explicit order and all filters, inspecting only exact matches once', async () => {
  const list = [row('second'), row('small', { policy: { contextWindow: 127999 } }), row('first'),
    row('partial', { capabilities: ['审查'] }), row('none', { policy: {} }), row('other'),
    row('broken', { channelId: 'missing' })];
  let reads = 0;
  const plan = await planRoutes({ list: async () => list }, {
    ...criteria, routeIds: ['gone', ' none ', 'small', 'broken', 'first', ' first ', 'partial', 'second'],
  }, async routes => {
    reads++;
    assert.deepEqual(routes.map(r => r.id), ['broken', 'first', 'second']);
    return resolverFor();
  });
  const expected = routeId => ({ routeId, updatedAt: 17, channelId: 'one', model: 'm', transport: 'direct',
    backendIds: ['codex', 'claude'], contextWindow: 128000 });
  assert.equal(reads, 1);
  assert.deepEqual(plan, {
    order: 'requested', recommended: selection, candidates: [expected('first'), expected('second')],
    excluded: [
      { routeId: 'gone', reason: 'unknown-route' }, { routeId: 'none', reason: 'context-unknown' },
      { routeId: 'small', reason: 'context-insufficient' }, { routeId: 'broken', reason: 'unknown-channel' },
      { routeId: 'partial', reason: 'capability-mismatch' },
    ],
  });
  plan.candidates[0].backendIds.reverse();
  assert.deepEqual(list[2].backendIds, ['codex', 'claude']);
});

test('tag discovery keeps stored order, never exposes unrelated uses or follows fallback', async () => {
  const store = { list: async () => [row('other', { capabilities: ['Code', '审查'] }),
    row('z', { policy: { maxCost: 500 } }), row('a', { backendIds: [] })] };
  const plan = await planRoutes(store, { capabilities: [' code ', 'code'] }, resolverFor);
  assert.equal(plan.order, 'stored');
  assert.deepEqual(plan.candidates.map(r => r.routeId), ['z', 'a']);
  assert.equal(plan.candidates[0].contextWindow, null);
  assert.deepEqual(plan.candidates[1].backendIds, ['claude', 'codex']);
  assert.equal(plan.recommended.routeId, 'z');
  assert.deepEqual(plan.excluded, []);
  assert.deepEqual(await planRoutes(store, { capabilities: ['other'] }, unexpected),
    { order: 'stored', recommended: null, candidates: [], excluded: [] });
  assert.deepEqual(await planRoutes(store, { ...criteria, routeIds: ['z'] }, unexpected),
    { order: 'requested', recommended: null, candidates: [], excluded: [{ routeId: 'z', reason: 'context-unknown' }] });
});

test('unsupported constraints, malformed choices and empty restrictions cannot widen a plan', async () => {
  const store = { list: unexpected, get: unexpected };
  for (const value of [undefined, null, [], {}, { capabilities: [] }, { capabilities: [''] },
    { capabilities: Array(65).fill('code') }, { capabilities: ['x'.repeat(129)] },
    { ...criteria, routeIds: [] }, { ...criteria, routeIds: [null] }, { ...criteria, routeIds: ['a\nb'] },
    { ...criteria, routeIds: ['x'.repeat(257)] }, { ...criteria, routeIds: 'first' },
    { ...criteria, sort: 'cost' }, { ...criteria, maxCost: 1 }, { ...criteria, minContextWindow: 0 },
    { ...criteria, minContextWindow: '128000' }, { ...criteria, minContextWindow: 1.5 }]) {
    await assert.rejects(planRoutes(store, value, unexpected), { code: 'bad-request' });
    await assert.rejects(recheckRoute(store, value, selection, unexpected), { code: 'bad-request' });
  }
  for (const change of [{ routeId: ' ' }, { backendId: ['x'] }, { backendId: '' }, { transport: 'local' },
    { expectedUpdatedAt: '17' }, { expectedUpdatedAt: null }, { expectedUpdatedAt: -1 }, { extra: true }]) {
    await assert.rejects(recheckRoute(store, criteria, { ...selection, ...change }, unexpected), { code: 'bad-request' });
  }
  await assert.rejects(recheckRoute(store, { ...criteria, routeIds: ['other'] }, selection, unexpected), { code: 'bad-request' });
});

test('recheck validates only the reviewed backend, transport, version and criteria, never the next candidate', async () => {
  const check = (route, choice = selection, resolver = unexpected) => recheckRoute({ get: async () => route }, criteria, choice, resolver);
  for (const [route, code] of [[null, 'route-conflict'], [row('first', { updatedAt: 18 }), 'route-conflict'],
    [row('first', { capabilities: [] }), 'capability-mismatch'], [row('first', { policy: {} }), 'context-unknown'],
    [row('first', { backendIds: ['claude'] }), 'backend-not-allowed']]) {
    await assert.rejects(check(route), { code });
  }
  const first = row('first');
  for (const [changes, code] of [[{ backendIds: ['claude'] }, 'backend-unavailable'],
    [{ channels: [{ ...context.channels[0], fits: ['claude'] }] }, 'channel-unfit'],
    [{ channels: [{ ...context.channels[0], transport: 'gateway' }] }, 'transport-changed']]) {
    await assert.rejects(check(first, selection, async () => r => resolveRoute(r, { ...context, ...changes })), { code });
  }
  assert.deepEqual(await check(first, { ...selection, backendId: 'claude' }, resolverFor), {
    routeId: 'first', updatedAt: 17, channelId: 'one', model: 'm', transport: 'direct', backendId: 'claude', contextWindow: 128000,
  });
});

async function fixture(t, options) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'route-plan-'));
  const hub = new AgentHub({ dataRoot, gatewayFactory: unexpected, ...options });
  t.after(async () => { await hub.dispose(); await rm(dataRoot, { recursive: true, force: true }); });
  return { dataRoot, hub };
}

test('a planning-only Hub never enables writes, starts a session or loads a backend without a match', async t => {
  let loads = 0;
  const { dataRoot, hub } = await fixture(t, { routePlanning: true, load: async () => { loads++; throw new Error('local-only detail'); } });
  const commands = createAgentCommands(hub);
  assert.equal(hub.personalRoutesEnabled, false);
  assert.equal((await hub.planRoutes(criteria)).recommended, null);
  assert.deepEqual(await readdir(dataRoot), []);
  const saved = await new RouteStore(dataRoot).save(row('first'));
  await assert.rejects(hub.saveRoute(saved, saved.updatedAt), { code: 'routes-disabled' });
  await assert.rejects(hub.removeRoute(saved.id, saved.updatedAt), { code: 'routes-disabled' });
  await assert.rejects(hub.resolveRoute(saved.id), { code: 'routes-disabled' });
  for (const op of ['routes', 'route-save', 'route-remove', 'route-resolve']) {
    assert.equal((await runAgentCommand(commands, { op, personalRoutes: true })).error.code, 'unknown-op');
  }
  assert.deepEqual((await hub.planRoutes({ capabilities: ['unrelated'] })).candidates, []);
  assert.equal(loads, 0);
  assert.deepEqual(await runAgentCommand(commands, { op: 'route-plan', criteria }), { ok: true, result: {
    order: 'stored', candidates: [], recommended: null, excluded: [{ routeId: 'first', reason: 'channel-inspection-failed' }],
  } });
  assert.equal(loads, 1);
  assert.deepEqual(hub.liveSessions(), []);
  await hub.dispose();
  await assert.rejects(hub.planRoutes(criteria), { code: 'disposed' });
  await assert.rejects(hub.recheckRoute(criteria, selection), { code: 'disposed' });
});

test('a concurrent edit during slow registry loading invalidates the reviewed result', async t => {
  const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
  const { dataRoot, hub } = await fixture(t, { personalRoutes: true, routePlanning: true, load: async () => {
    entered.resolve();
    await proceed.promise;
    return { ACP_PRESETS: [], claudeBackend: { id: 'claude' }, codexBackend: { id: 'codex' },
      validateCodexBaseUrl, channelTokenRef: id => id, fileChannelTokens: () => ({ read: () => true }) };
  } });
  await writeFile(join(dataRoot, 'model-channels.json'), JSON.stringify({ channels: [
    { id: 'one', models: ['m'], endpoints: { responses: 'https://example.invalid/v1' } },
  ] }));
  const saved = await hub.saveRoute(row('first'));
  const result = hub.recheckRoute(criteria, { ...selection, expectedUpdatedAt: saved.updatedAt });
  await entered.promise;
  try { await hub.saveRoute({ ...saved, model: 'changed' }, saved.updatedAt); }
  finally { proceed.resolve(); }
  await assert.rejects(result, { code: 'route-conflict' });
});
