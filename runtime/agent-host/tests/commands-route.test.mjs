import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentCommands, runAgentCommand } from '../lib/agents/commands.js';
import { AgentError } from '../lib/agents/errors.js';

const ops = ['routes', 'route-save', 'route-resolve', 'route-remove'];
const planning = ['route-plan', 'route-recheck'];
const save = { id: 'request-7', op: 'route-save', routeId: 'main', channelId: 'shared', model: 'm' };

test('only the explicit Host opt-in registers personal route commands', async () => {
  const ordinary = Object.keys(createAgentCommands({}));
  for (const flag of [undefined, false, 1, 'true']) {
    const commands = createAgentCommands({ personalRoutesEnabled: flag });
    for (const op of ops) {
      const reply = await runAgentCommand(commands, { ...save, op, personalRoutes: true });
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'unknown-op');
    }
  }
  const enabled = createAgentCommands({ personalRoutesEnabled: true });
  assert.deepEqual(Object.keys(enabled).sort(), [...ordinary, ...ops].sort());
});

test('planning and management register independently, and neither accepts client enablement', async () => {
  const ordinary = Object.keys(createAgentCommands({}));
  for (const personalRoutesEnabled of [false, true]) {
    for (const routePlanningEnabled of [false, 1, 'true', true]) {
      const commands = createAgentCommands({ personalRoutesEnabled, routePlanningEnabled });
      const expected = [...ordinary, ...(personalRoutesEnabled ? ops : []), ...(routePlanningEnabled === true ? planning : [])];
      assert.deepEqual(Object.keys(commands).sort(), expected.sort());
      if (routePlanningEnabled !== true) {
        for (const op of planning) {
          const reply = await runAgentCommand(commands, { op, routePlanning: true });
          assert.equal(reply.error.code, 'unknown-op');
        }
      }
    }
  }
});

test('planning commands reject extra inputs without forwarding them or echoing their contents', async () => {
  const commands = createAgentCommands({ routePlanningEnabled: true });
  for (const op of planning) {
    for (const extra of [{ prompt: 'not needed' }, { policy: {} }, { maxCost: 1 }, { target: { kind: 'create' } }]) {
      const reply = await runAgentCommand(commands, { op, criteria: { capabilities: ['code'] }, ...extra });
      assert.deepEqual(reply, { ok: false, error: { code: 'bad-request', message: 'unsupported route planning field' } });
    }
  }
});

test('ordinary v1 create and resume keep their targets and attachment semantics with every pair of flags', async () => {
  for (const [personalRoutesEnabled, routePlanningEnabled] of [[false, false], [true, false], [false, true], [true, true]]) {
    const calls = [];
    const commands = createAgentCommands({
      personalRoutesEnabled, routePlanningEnabled,
      start: async options => { calls.push(options); return 'codex/session'; },
      view: key => ({ key, feed: true }),
      planRoutes: () => assert.fail('ordinary opens must not plan a task'),
      recheckRoute: () => assert.fail('ordinary opens must not inspect a selection'),
      resolveRoute: () => assert.fail('ordinary opens must not resolve a personal route'),
    }, { attach: key => ({ key, attached: true }) });
    const create = { kind: 'create', cwd: '/project' };
    const resume = { kind: 'resume', sessionId: 'session' };
    assert.deepEqual(await runAgentCommand(commands, { op: 'open', backend: 'codex', target: create, lang: 'zh' }),
      { ok: true, result: { key: 'codex/session', attached: true } });
    assert.deepEqual(await runAgentCommand(commands, { op: 'open', backend: 'codex', target: resume, lang: 'en', mode: 'm', feed: true }),
      { ok: true, result: { key: 'codex/session', feed: true } });
    assert.deepEqual(calls, [
      { backendId: 'codex', target: create, locale: 'zh' },
      { backendId: 'codex', target: resume, locale: 'en', mode: 'm' },
    ]);
  }
});

test('shared unary commands return the same version conflict without retrying the mutation', async () => {
  let calls = 0;
  const commands = createAgentCommands({
    personalRoutesEnabled: true,
    saveRoute: async (route, version) => {
      calls++;
      assert.equal(route.id, 'main');
      assert.equal(version, 17);
      throw new AgentError('route-conflict', 'reload');
    },
  });
  const reply = await runAgentCommand(commands, { ...save, expectedUpdatedAt: 17 });
  assert.deepEqual(reply, { ok: false, error: { code: 'route-conflict', message: 'reload' } });
  assert.equal(calls, 1);
});

test('resource id and expected version are distinct from the envelope and editable fields', async () => {
  const calls = [];
  const commands = createAgentCommands({
    personalRoutesEnabled: true,
    saveRoute: async (route, expected) => { calls.push([route, expected]); return { ...route, version: 1, updatedAt: 42 }; },
    routeStatus: async id => id === undefined ? [] : [{ route: { id } }],
    resolveRoute: async id => ({ id }),
    removeRoute: async (id, expected) => id === 'main' && expected === 42,
  });
  const saved = await commands['route-save']({ ...save, routeId: ' main ', backendIds: ['codex', 'codex'],
    policy: { maxLatency: 0, key: 'discard' }, key: 'discard', version: 9, updatedAt: 99, expectedUpdatedAt: 41 });
  assert.equal(saved.updatedAt, 42);
  assert.deepEqual(calls, [[{ id: 'main', channelId: 'shared', model: 'm', backendIds: ['codex'],
    capabilities: [], policy: { maxLatency: 0 } }, 41]]);
  assert.deepEqual(await commands.routes(), []);
  assert.deepEqual(await commands.routes({ routeId: ' main ' }), [{ route: { id: 'main' } }]);
  assert.deepEqual(await commands['route-resolve']({ id: 8, routeId: 'main' }), { id: 'main' });
  assert.deepEqual(await commands['route-remove']({ id: 9, routeId: 'main', expectedUpdatedAt: 42 }), { removed: true });
});

test('bad metadata fails before the Hub; request id alone never selects a route', async () => {
  const commands = createAgentCommands({ personalRoutesEnabled: true });
  for (const op of ops.slice(1)) {
    await assert.rejects(commands[op]({ ...save, routeId: undefined }),
      error => error instanceof AgentError && error.code === 'bad-request' && error.message === 'routeId is required');
  }
  await assert.rejects(commands.routes({ routeId: null }), { code: 'bad-request' });
  for (const fields of [
    { routeId: '\nmain' }, { routeId: 'x'.repeat(257) }, { channelId: ' ' }, { model: 'x'.repeat(257) },
    { backendIds: 'codex' }, { capabilities: Array(65).fill('coding') }, { capabilities: [''] },
    { policy: [] }, { policy: null }, { policy: { maxCost: -1 } }, { policy: { maxLatency: '1' } },
    { policy: { fallback: 42 } }, { policy: { contextWindow: 0 } }, { policy: { contextWindow: 1.5 } },
  ]) {
    const reply = await runAgentCommand(commands, { ...save, ...fields });
    assert.equal(reply.ok, false);
    assert.equal(reply.error.code, 'bad-request');
  }
});

test('inspection reports oversized UTF-8 replies as protocol errors', async () => {
  const data = '测'.repeat(1_400_000);
  const commands = createAgentCommands({ personalRoutesEnabled: true, routePlanningEnabled: true,
    routeStatus: () => [data], resolveRoute: () => data, planRoutes: () => [data], recheckRoute: () => data });
  await assert.rejects(commands.routes(), { code: 'routes-too-large' });
  await assert.rejects(commands['route-resolve']({ routeId: 'main' }), { code: 'route-too-large' });
  await assert.rejects(commands['route-plan']({}), { code: 'routes-too-large' });
  await assert.rejects(commands['route-recheck']({}), { code: 'route-too-large' });
});
