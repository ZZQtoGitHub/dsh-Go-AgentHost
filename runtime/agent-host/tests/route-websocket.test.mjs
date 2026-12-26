import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startAgentHost } from '../lib/server.js';
import { validateCodexBaseUrl } from '../lib/vendor/agent-backends/agent-backends.mjs';

// Loopback only. Use the temporary Host's own handshake, never a user profile or real backend.
async function fixture(t, personalRoutes, routePlanning) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'route-ws-'));
  const clients = [];
  let host;
  t.after(async () => {
    for (const socket of clients) socket.close();
    await host?.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  host = await startAgentHost({ dataRoot, dsh: { home: dataRoot }, hub: {
    personalRoutes, routePlanning,
    gatewayFactory: () => assert.fail('preflight must not start a gateway'),
    load: async () => ({
      ACP_PRESETS: [], claudeBackend: { id: 'claude' }, codexBackend: { id: 'codex' },
      createAcpBackend: () => ({ id: 'acp:dsh' }),
      validateCodexBaseUrl, channelTokenRef: id => id, fileChannelTokens: () => ({ read: () => true }),
    }),
  } });
  const { origin, searchParams } = new URL(host.url);
  const endpoint = origin.replace('http:', 'ws:') + '/dsh-go/v1/agent-backends/channel';
  async function connect() {
    const socket = new WebSocket(endpoint, { headers: { authorization: `Bearer ${searchParams.get('token')}` } });
    clients.push(socket);
    const closed = new AbortController();
    socket.onerror = socket.onclose = () => closed.abort();
    const receive = async () => {
      const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(5000)]);
      const [event] = await once(socket, 'message', { signal });
      return JSON.parse(event.data);
    };
    assert.deepEqual(await receive(), { op: 'ready', v: 1 });
    let seq = 0;
    // One in-flight request per socket; both clients deliberately reuse the same request ids.
    return async (op, fields = {}) => {
      const id = ++seq;
      const reply = receive();
      socket.send(JSON.stringify({ id, op, ...fields }));
      const frame = await reply;
      assert.equal(frame.id, id);
      if (!frame.ok) throw Object.assign(new Error(frame.error.message), { code: frame.error.code });
      return frame.result;
    };
  }
  return { dataRoot, hub: host.hub, connect };
}

const target = { routeId: 'review' };
const route = { ...target, channelId: 'one', model: 'm', backendIds: ['codex'] };

test('default Host keeps the v1 channel unchanged; no request can turn routing on', async t => {
  const { connect, dataRoot, hub } = await fixture(t);
  const send = await connect();
  for (const op of ['routes', 'route-save', 'route-resolve', 'route-remove', 'route-plan', 'route-recheck']) {
    await assert.rejects(send(op, { ...route, personalRoutes: true, routePlanning: true }), { code: 'unknown-op' });
  }
  assert.deepEqual(await send('detach', { key: 'unattached' }), {});
  await assert.rejects(hub.routeStatus(), { code: 'routes-disabled' });
  await assert.rejects(hub.planRoutes({}), { code: 'routes-disabled' });
  assert.ok(!(await readdir(dataRoot)).includes('personal-routes.json'));
});

test('two v1 clients cannot overwrite, delete or resurrect a route from a stale draft', async t => {
  const { connect, dataRoot, hub } = await fixture(t, true);
  const channels = join(dataRoot, 'model-channels.json');
  const config = JSON.stringify({ channels: [{ id: 'one', models: ['m', 'desktop', 'phone'],
    endpoints: { responses: 'https://example.invalid/v1' }, headers: {}, extraEnv: {} }], bindings: { codex: 'other' } });
  await writeFile(channels, config);
  const [desktop, phone] = await Promise.all([connect(), connect()]);
  await assert.rejects(desktop('route-save', { ...route, routeId: undefined }), { code: 'bad-request' });
  const saved = await desktop('route-save', { ...route, updatedAt: 1, expectedUpdatedAt: null });
  assert.equal(saved.id, 'review');
  assert.ok(saved.updatedAt > 1);
  const [snapshot] = await phone('routes');
  assert.deepEqual(snapshot, { route: saved, ok: true, transport: 'direct', backendIds: ['codex'] });
  assert.deepEqual(await phone('routes', { routeId: 'missing' }), []);
  const edits = await Promise.allSettled([
    desktop('route-save', { ...route, model: 'desktop', expectedUpdatedAt: saved.updatedAt }),
    phone('route-save', { ...route, model: 'phone', expectedUpdatedAt: snapshot.route.updatedAt }),
  ]);
  const winner = edits.findIndex(edit => edit.status === 'fulfilled');
  assert.equal(edits.filter(edit => edit.status === 'fulfilled').length, 1);
  assert.equal(edits[1 - winner].reason.code, 'route-conflict');
  const latest = edits[winner].value;
  assert.equal(latest.model, ['desktop', 'phone'][winner]);
  assert.ok(latest.updatedAt > saved.updatedAt);
  const other = [desktop, phone][1 - winner];
  await assert.rejects(other('route-save', route), { code: 'route-conflict' });
  await assert.rejects(other('route-remove', target), { code: 'bad-request' });
  await assert.rejects(other('route-remove', { ...target, expectedUpdatedAt: saved.updatedAt }), { code: 'route-conflict' });
  await assert.rejects(other('route-save', { ...route, expectedUpdatedAt: String(latest.updatedAt) }), { code: 'bad-request' });
  assert.deepEqual((await other('route-resolve', target)).route, latest);

  // A broken preflight must not hide the version the user needs to review and correct.
  const changed = await other('route-save', { ...route, model: 'unlisted', expectedUpdatedAt: latest.updatedAt });
  await assert.rejects(desktop('route-resolve', target), { code: 'model-unavailable' });
  assert.deepEqual(await desktop('routes', target), [{ route: changed, ok: false, reason: 'model-unavailable' }]);
  assert.deepEqual(await desktop('route-remove', { ...target, expectedUpdatedAt: changed.updatedAt }), { removed: true });
  await assert.rejects(phone('route-save', { ...route, expectedUpdatedAt: changed.updatedAt }), { code: 'route-conflict' });
  assert.deepEqual(await phone('routes', target), []);
  await assert.rejects(phone('route-resolve', target), { code: 'unknown-route' });
  const recreated = await phone('route-save', route);
  assert.ok(recreated.updatedAt > changed.updatedAt);
  await assert.rejects(desktop('route-remove', { ...target, expectedUpdatedAt: changed.updatedAt }), { code: 'route-conflict' });
  assert.deepEqual((await desktop('routes'))[0].route, recreated);
  assert.deepEqual(hub.liveSessions(), []);
  assert.equal(hub.gatewayStatus().running, false);
  assert.equal(await readFile(channels, 'utf8'), config);
});

test('a concurrent delete and save commit exactly once, independently of socket order', async t => {
  const { connect } = await fixture(t, true);
  const [desktop, phone] = await Promise.all([connect(), connect()]);
  const { updatedAt: expectedUpdatedAt } = await desktop('route-save', route);
  const [edit, removal] = await Promise.allSettled([
    desktop('route-save', { ...route, expectedUpdatedAt, model: 'new' }),
    phone('route-remove', { ...target, expectedUpdatedAt }),
  ]);
  const current = await phone('routes', target);
  if (edit.status === 'fulfilled') {
    assert.equal(removal.reason.code, 'route-conflict');
    assert.deepEqual(current, [{ route: edit.value, ok: false, reason: 'unknown-channel' }]);
  } else {
    assert.equal(edit.reason.code, 'route-conflict');
    assert.deepEqual(removal.value, { removed: true });
    assert.deepEqual(current, []);
  }
});

test('the v1 preflight observes endpoint and DSH compatibility changes without rebinding', async t => {
  const { connect, dataRoot, hub } = await fixture(t, true);
  const send = await connect();
  const file = join(dataRoot, 'model-channels.json');
  const set = async (endpoints, authHeader) => {
    const content = JSON.stringify({ channels: [{ id: 'one', models: ['m'], endpoints, authHeader }], bindings: { 'acp:dsh': 'other' } });
    await writeFile(file, content);
    return content;
  };
  const url = 'https://example.invalid/v1';
  await set({ anthropic: url });
  const saved = await send('route-save', route);
  assert.deepEqual(await send('routes', target), [{ route: saved, ok: false, reason: 'channel-unfit' }]);
  await assert.rejects(send('route-resolve', target), { code: 'channel-unfit' });
  const mixed = await send('route-save', { ...route, backendIds: ['acp:dsh', 'codex', 'claude'], expectedUpdatedAt: saved.updatedAt });
  assert.deepEqual((await send('route-resolve', target)).backendIds, ['acp:dsh', 'claude']);
  await set({ responses: url, anthropic: url }, 'x-api-key');
  assert.deepEqual((await send('routes', target))[0].backendIds, ['codex', 'claude']);
  const config = await set({ responses: url }, 'bearer');
  assert.deepEqual(await send('route-resolve', target), { route: mixed, backendIds: ['acp:dsh', 'codex'],
    channel: { id: 'one', models: ['m'], available: true, transport: 'direct' } });
  assert.equal(await readFile(file, 'utf8'), config);
  assert.deepEqual(hub.liveSessions(), []);
  assert.equal(hub.gatewayStatus().running, false);
});

test('v1 planning and recheck are an independent read-only opt-in', async t => {
  const { connect, dataRoot, hub } = await fixture(t, false, true);
  const send = await connect();
  const criteria = { capabilities: ['审查'] };
  const query = { criteria };
  assert.deepEqual(await send('route-plan', query), { order: 'stored', candidates: [], excluded: [], recommended: null });
  assert.ok(!(await readdir(dataRoot)).includes('personal-routes.json'));
  await assert.rejects(send('route-save', { ...route, personalRoutes: true }), { code: 'unknown-op' });
  await assert.rejects(send('route-recheck', query), { code: 'bad-request' });
  await assert.rejects(send('route-plan', { ...query, criteria: { ...criteria, sort: 'latency' } }), { code: 'bad-request' });
  assert.deepEqual(hub.liveSessions(), []);
});

test('phone recommendations stop on backend loss, edits and same-name recreation without falling back', async t => {
  const { connect, dataRoot, hub } = await fixture(t, true, true);
  const [desktop, phone] = await Promise.all([connect(), connect()]);
  const file = join(dataRoot, 'model-channels.json');
  const store = join(dataRoot, 'personal-routes.json');
  const url = 'https://example.invalid/v1';
  async function channels(endpoints) {
    const text = JSON.stringify({ channels: [
      { id: 'one', models: ['m', 'n', 'not-selected'], endpoints, extraEnv: { unrelated: 'omit' } },
      { id: 'two', models: ['n'], endpoints: { responses: url } },
    ], bindings: { 'acp:dsh': 'two' } });
    await writeFile(file, text);
    return text;
  }
  const original = await channels({ responses: url, anthropic: url });
  const criteria = { routeIds: ['missing', 'review', 'backup'], capabilities: ['审查'] };
  const requested = { ...route, capabilities: ['审查'], backendIds: ['codex', 'claude'], policy: { fallback: 'backup' } };
  await desktop('route-save', { ...requested, routeId: 'backup', channelId: 'two', model: 'n' });
  const saved = await desktop('route-save', requested);
  const before = await readFile(store, 'utf8');
  const plan = await phone('route-plan', { criteria });
  assert.deepEqual(plan.excluded, [{ routeId: 'missing', reason: 'unknown-route' }]);
  assert.deepEqual(plan.candidates.map(c => [c.routeId, c.backendIds]), [['review', ['codex', 'claude']], ['backup', ['codex']]]);
  const selection = { ...plan.recommended };
  assert.deepEqual(selection, { routeId: 'review', expectedUpdatedAt: saved.updatedAt, backendId: 'codex', transport: 'direct' });
  assert.deepEqual(await phone('route-recheck', { criteria, selection }), {
    routeId: 'review', updatedAt: saved.updatedAt, channelId: 'one', model: 'm', transport: 'direct', backendId: 'codex', contextWindow: null,
  });
  assert.equal(await readFile(file, 'utf8'), original);
  await channels({ anthropic: url });
  await assert.rejects(phone('route-recheck', { criteria, selection }), { code: 'channel-unfit' });
  assert.equal((await phone('route-plan', { criteria })).recommended.backendId, 'claude');
  const changed = await channels({});
  const next = await phone('route-plan', { criteria });
  assert.equal(next.recommended.routeId, 'backup');
  assert.equal(next.excluded[1].reason, 'channel-unfit');
  await assert.rejects(phone('route-recheck', { criteria, selection }), { code: 'channel-unfit' });
  assert.equal(await readFile(store, 'utf8'), before);
  assert.equal(await readFile(file, 'utf8'), changed);
  await channels({ responses: url });
  const edit = await desktop('route-save', { ...requested, expectedUpdatedAt: saved.updatedAt, model: 'n' });
  await assert.rejects(phone('route-recheck', { criteria, selection }), { code: 'route-conflict' });
  await desktop('route-remove', { ...target, expectedUpdatedAt: edit.updatedAt });
  await desktop('route-save', requested);
  await assert.rejects(phone('route-recheck', { criteria, selection }), { code: 'route-conflict' });
  const fresh = await phone('route-plan', { criteria });
  assert.ok(fresh.recommended.expectedUpdatedAt > edit.updatedAt);
  assert.equal((await phone('route-recheck', { criteria, selection: fresh.recommended })).model, 'm');
  assert.deepEqual(hub.liveSessions(), []);
  assert.equal(hub.gatewayStatus().running, false);
});
