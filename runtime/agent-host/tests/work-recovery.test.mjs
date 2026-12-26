import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startAgentHost } from '../lib/server.js';
import { AgentHub } from '../lib/agents/hub.js';
import { createAgentCommands, runAgentCommand } from '../lib/agents/commands.js';
import { WorkRecovery } from '../lib/agents/work-recovery.js';
import { personalOptions } from '../lib/personal-cli.js';
import { validateCodexBaseUrl } from '../lib/vendor/agent-backends/agent-backends.mjs';

const request = ({ workId, action, checkId }) => ({ workId, checkId, action, confirm: true });
const ref = ({ key, instanceId }) => ({ key, instanceId });
const ops = ['work-list', 'work-track', 'work-check', 'work-recover', 'work-forget'];
const conflict = { code: 'work-conflict' };
const bad = { code: 'bad-request' };

// One durable test history, independent of temporary Host lifetimes. No live CLI,
// real MCP servers, provider, profile or gateway is used by these sessions.
async function fixture(t, overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), 'work-recovery-'));
  const index = join(root, 'work-index.json');
  const row = { backendId: 'codex', id: 's1', cwd: root, title: { text: 'private title' }, updatedAt: 101, createdAt: 19 };
  const calls = { opened: [], disposed: 0, queried: 0, submitted: 0 };
  const backend = {
    id: 'codex', catalog: {
      async info(id) { assert.equal(id, row.id); calls.queried++; return { ...row }; },
      preview() { assert.fail('must not preview'); },
    },
    async open(target) {
      calls.opened.push({ ...target });
      return {
        cwd: target.cwd, ref: { sessionId: target.sessionId ?? 's1' }, status: 'idle', capabilities: {},
        subscribe() { return () => {}; },
        async history() { return [{ type: 'user.message', id: 'old', text: 'private history' }]; },
        async submit() { calls.submitted++; return { accepted: true }; },
        async dispose() { calls.disposed++; },
      };
    },
  };
  const options = {
    dataRoot: root, workRecovery: true, peers: undefined, mcpServers: undefined,
    cliEnv: { resolve: async () => ({ env: {} }), cachedEnv: () => ({}) },
    load: async () => ({ ACP_PRESETS: [], claudeBackend: { id: 'claude' }, codexBackend: backend }),
    ...overrides,
  };
  const create = { backend: 'codex', target: { kind: 'create', cwd: root } };
  const hosts = new Set();
  async function start(ws = false) {
    const host = ws ? await startAgentHost({ dataRoot: root, dsh: { home: root }, hub: options }) : { hub: new AgentHub(options) };
    const { hub } = host, commands = createAgentCommands(hub);
    const stop = async () => {
      if (!hosts.delete(stop)) return;
      if (ws) await host.close(); else await hub.dispose();
    };
    hosts.add(stop);
    const call = async (op, fields = {}) => {
      const answer = await runAgentCommand(commands, { op, ...fields });
      if (!answer.ok) throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
      return answer.result;
    };
    const track = async () => {
      const view = await call('open', create);
      const saved = await call('work-track', ref(view));
      return { view, saved, id: { workId: saved.workId } };
    };
    return { host, hub, stop, call, track };
  }
  t.after(async () => {
    for (const stop of hosts) await stop();
    await rm(root, { recursive: true, force: true });
  });
  return { start, root, index, row, backend, calls, create, options };
}

async function connect(host) {
  const { origin, searchParams } = new URL(host.url);
  const socket = new WebSocket(origin.replace('http:', 'ws:') + '/dsh-go/v1/agent-backends/channel', {
    headers: { authorization: `Bearer ${searchParams.get('token')}` },
  });
  let seq = 0;
  const pending = new Map();
  const ready = Promise.withResolvers();
  socket.onmessage = event => {
    const frame = JSON.parse(event.data);
    if (frame.op === 'ready') ready.resolve(frame);
    const reply = pending.get(frame.id);
    if (!reply) return;
    pending.delete(frame.id);
    if (frame.ok) reply.resolve(frame.result);
    else reply.reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
  };
  assert.deepEqual(await ready.promise, { op: 'ready', v: 1 });
  return {
    async close() { const done = once(socket, 'close'); socket.close(); await done; },
    async call(op, fields = {}) {
      const id = ++seq, waiter = Promise.withResolvers();
      pending.set(id, waiter);
      socket.send(JSON.stringify({ id, op, ...fields }));
      return waiter.promise;
    },
  };
}

test('recovery is a separate, boolean-only Host opt-in; ordinary v1 opens never create bookmarks', async t => {
  const { start, root, options, create } = await fixture(t);
  const ordinary = Object.keys(createAgentCommands({})).sort();
  for (const flag of [undefined, false, 1, 'true', true]) {
    options.workRecovery = flag;
    const { hub, stop, call } = await start();
    assert.deepEqual(Object.keys(createAgentCommands(hub)).sort(), flag === true ? [...ordinary, ...ops].sort() : ordinary);
    if (flag !== true) for (const op of ops) await assert.rejects(call(op, { workRecovery: true }), { code: 'unknown-op' });
    await call('open', create);
    if (flag === true) assert.deepEqual(await call('work-list'), []);
    await stop();
    assert.ok(!(await readdir(root)).includes('work-index.json'));
  }
});

test('two loopback clients reattach after disconnect, then resume after Host restart exactly once without resubmitting', { timeout: 15000 }, async t => {
  const { start, calls, create, root, index } = await fixture(t);
  const first = await start(true), phone = await connect(first.host);
  const view = await phone.call('open', create);
  await phone.call('submit', { key: view.key, input: { clientMessageId: 'once', text: 'private task' } });
  const saved = await phone.call('work-track', ref(view));
  const id = { workId: saved.workId };
  assert.deepEqual(await phone.call('work-track', ref(view)), saved);
  await phone.close();
  const desktop = await connect(first.host);
  const check = await desktop.call('work-check', id);
  assert.equal(check.action, 'attach');
  const attached = await desktop.call('work-recover', request(check));
  assert.equal(attached.instanceId, view.instanceId);
  assert.equal(attached.submissions[0].clientMessageId, 'once');
  await assert.rejects(desktop.call('work-recover', request(check)), conflict);
  assert.equal(calls.queried, 0);
  assert.equal(calls.opened.length, 1);
  const expired = await desktop.call('work-check', id);
  await desktop.close(); await first.stop();
  const second = await start(true), a = await connect(second.host), b = await connect(second.host);
  const [offline] = await a.call('work-list');
  assert.equal(offline.state, 'offline');
  assert.equal(offline.workId, id.workId);
  await assert.rejects(a.call('work-recover', request(expired)), conflict);
  assert.equal(calls.queried, 0);
  const stale = await a.call('work-check', id), latest = await b.call('work-check', id);
  assert.equal(latest.action, 'resume');
  await assert.rejects(a.call('work-recover', request(stale)), conflict);
  const results = await Promise.allSettled([a, b].map(c => c.call('work-recover', request(latest))));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'work-conflict');
  const resumed = results.find(r => r.status === 'fulfilled').value;
  assert.notEqual(resumed.instanceId, view.instanceId);
  assert.equal(resumed.key, view.key);
  assert.deepEqual(resumed.submissions, []);
  assert.deepEqual(calls.opened, [create.target, { kind: 'resume', sessionId: 's1', cwd: root }]);
  assert.equal(calls.submitted, 1);
  assert.equal(calls.queried, 3);
  const content = await readFile(index, 'utf8');
  assert.ok(!content.includes(root) && !content.includes('private') && !content.includes('once'));
  assert.ok(!JSON.stringify([offline, check, latest]).includes(root));
  assert.ok(!JSON.stringify([offline, check, latest]).includes('private'));
  if (process.platform !== 'win32') assert.equal((await stat(index)).mode & 0o777, 0o600);
  assert.deepEqual(await b.call('work-forget', { ...id, confirm: true }), { removed: true });
  assert.equal(second.hub.liveSessions().length, 1);
  assert.deepEqual(await a.call('work-list'), []);
  await a.close(); await b.close(); await second.stop();
});

test('strict commands reject input, mode, target, stale instance, implicit confirmation and same-key recreation', async t => {
  const { start, calls } = await fixture(t);
  const { track, call, hub } = await start();
  const { id, view } = await track();
  await assert.rejects(call('work-track', { ...ref(view), instanceId: randomUUID() }), conflict);
  const check = await call('work-check', id);
  for (const extra of [{ confirm: false }, { input: {} }, { mode: 'other' }, { target: { kind: 'create' } }, { cwd: 'other' }]) {
    await assert.rejects(call('work-recover', { ...request(check), ...extra }), bad);
  }
  await assert.rejects(call('work-recover', { ...request(check), action: 'resume' }), conflict);
  await assert.rejects(call('work-forget', id), bad);
  await call('work-forget', { ...id, confirm: true });
  const again = await call('work-track', ref(view));
  assert.notEqual(again.workId, id.workId);
  await assert.rejects(call('work-recover', request(check)), conflict);
  const next = await call('work-check', { workId: again.workId });
  const feed = await call('work-recover', { ...request(next), feed: true });
  assert.ok(feed.feed && !feed.events);
  await assert.rejects(hub.view(view.key, randomUUID()), conflict);
  await assert.rejects(hub.prepareAttachment(view.key, randomUUID()), conflict);
  assert.equal(calls.opened.length, 1);
});

test('a checked live instance ending cannot turn attach into resume or attach a replacement', async t => {
  const { start, create, calls } = await fixture(t);
  const { call, track } = await start();
  const { view, id } = await track();
  const check = await call('work-check', id);
  await call('close', { key: view.key });
  const replacement = await call('open', create);
  assert.notEqual(replacement.instanceId, view.instanceId);
  await assert.rejects(call('work-recover', request(check)), conflict);
  assert.equal(calls.opened.length, 2);
  assert.equal(calls.queried, 0);
});

test('unsupported, absent, unreadable and mismatched history are different from successful verification', async t => {
  const { start, backend, row, calls } = await fixture(t);
  const { track, call } = await start();
  const { view, id } = await track();
  await call('close', { key: view.key });
  for (const [catalog, reason] of [
    [undefined, 'recovery-unsupported'], [{ info: () => null }, 'history-not-found'],
    [{ info() { throw new Error('private diagnostics'); } }, 'catalog-unavailable'],
    [{ info: () => ({ ...row, id: 'other' }) }, 'history-mismatch'],
    [{ info: () => ({ ...row, backendId: 'other' }) }, 'history-mismatch'],
    [{ info: () => ({ ...row, cwd: tmpdir() }) }, 'history-mismatch'],
    [{ info: () => ({ ...row, updatedAt: 0 }) }, 'history-unverified'],
  ]) {
    backend.catalog = catalog;
    const result = await call('work-check', id);
    assert.equal(result.reason, reason);
    assert.equal(result.checkId, undefined);
    assert.equal(result.action, null);
    assert.ok(!JSON.stringify(result).includes('private'));
  }
  assert.equal(calls.opened.length, 1);
});

test('history change, failed resume, backend substitution and retries fail closed', async t => {
  const { start, backend, row, calls } = await fixture(t);
  const { track, call, hub } = await start();
  const { view, id } = await track();
  await call('close', { key: view.key });
  const check = () => call('work-check', id).then(request);
  const stale = await check();
  row.updatedAt++;
  await assert.rejects(call('work-recover', stale), conflict);
  assert.equal(calls.opened.length, 1);
  const open = backend.open;
  backend.open = async () => { throw new Error('private backend error'); };
  const rejected = await check();
  await assert.rejects(call('work-recover', rejected), e => e.code === 'recovery-failed' && !e.message.includes('private'));
  await assert.rejects(call('work-recover', rejected), conflict);
  backend.open = target => open({ ...target, sessionId: 'substituted' });
  await assert.rejects(call('work-recover', await check()), conflict);
  assert.equal(calls.disposed, 2);
  assert.deepEqual(hub.liveSessions(), []);
  assert.equal(calls.submitted, 0);
});

test('forget while confirmation awaits catalog prevents launch, without leaking the bookmark back', async t => {
  const { start, backend, row, calls } = await fixture(t);
  const { track, call } = await start();
  const { view, id } = await track();
  await call('close', { key: view.key });
  const check = await call('work-check', id);
  const latch = Promise.withResolvers(), entered = Promise.withResolvers();
  backend.catalog.info = () => { entered.resolve(); return latch.promise; };
  const pending = call('work-recover', request(check));
  await entered.promise;
  await assert.rejects(call('work-check', id), { code: 'work-busy' });
  await call('work-forget', { ...id, confirm: true });
  latch.resolve(row);
  await assert.rejects(pending, conflict);
  assert.equal(calls.opened.length, 1);
  assert.deepEqual(await call('work-list'), []);
});

test('a full Host does not evict an idle session to recover another one', async t => {
  const { start, root, calls } = await fixture(t, { maxLive: 1 });
  const { track, call, hub } = await start();
  const { view, id } = await track();
  await call('close', { key: view.key });
  const check = await call('work-check', id);
  await call('open', { backend: 'codex', target: { kind: 'resume', sessionId: 'other', cwd: root } });
  await assert.rejects(call('work-recover', request(check)), { code: 'too-many-sessions' });
  assert.deepEqual(hub.liveSessions().map(s => s.key), ['codex/other']);
  assert.equal(calls.disposed, 1);
});

test('malformed index is never treated as empty, overwritten or echoed; ordinary close still works', async t => {
  const { start, index } = await fixture(t);
  const { track, call, hub } = await start();
  const { view } = await track();
  const parsed = JSON.parse(await readFile(index, 'utf8'));
  for (const content of ['private corrupt file', JSON.stringify({ ...parsed, version: 2 }), JSON.stringify({ ...parsed, work: [...parsed.work, ...parsed.work] })]) {
    await writeFile(index, content);
    for (const op of ['work-list', 'work-track']) await assert.rejects(call(op, op === 'work-list' ? {} : ref(view)),
      { code: 'work-store-failed', message: 'could not read or update the work index' });
    assert.equal(await readFile(index, 'utf8'), content);
  }
  await call('close', { key: view.key });
  assert.deepEqual(hub.liveSessions(), []);
});

test('a DSH list is not a resume guarantee; changed or unreadable bindings, ambiguous history and expired checks stop', async t => {
  const { root, row } = await fixture(t);
  const live = { backendId: 'acp:dsh', key: 'acp:dsh/s1', instanceId: randomUUID(), lastActive: 10,
    workChannel: { id: 'one', transport: 'gateway', source: 'shared' }, session: { cwd: root, ref: { sessionId: 's1' } } };
  let active = live, binding = live.workChannel, now = 0, queried = 0;
  const entry = { ...row, backendId: live.backendId };
  let rows = [entry, entry];
  const work = new WorkRecovery(root, {
    assertOpen() {}, now: () => now, live: () => active, binding: () => binding,
    backend: async () => ({ open() {}, catalog: { async list() { queried++; return rows; } } }),
    query: run => run(), resume: () => assert.fail('unexpected resume'),
  });
  const { workId } = work.track(live.key, live.instanceId);
  active = undefined;
  for (binding of [null, { ...live.workChannel, id: 'other' }, { ...live.workChannel, transport: 'direct' }]) {
    assert.equal((await work.check(workId)).reason, 'channel-changed');
  }
  binding = { id: 'invalid reference' };
  assert.equal((await work.check(workId)).reason, 'channel-unverified');
  assert.equal(queried, 0);
  binding = live.workChannel;
  assert.equal((await work.check(workId)).reason, 'history-ambiguous');
  rows = [entry];
  const result = await work.check(workId);
  assert.equal(result.action, 'resume');
  now += result.validForMs;
  await assert.rejects(work.recover(workId, result.checkId, result.action), conflict);
});

test('channel checks use the launch binding, reject changes at confirm and fail closed on unreadable metadata', async t => {
  const { root, options, calls, start } = await fixture(t);
  const load = options.load;
  let available = true;
  options.load = async () => ({ ...await load(), validateCodexBaseUrl, channelTokenRef: id => id,
    fileChannelTokens: () => ({ read: () => available }) });
  const dir = join(root, 'backends', 'codex');
  await mkdir(dir, { recursive: true });
  const bind = active => writeFile(join(dir, 'channels.json'), JSON.stringify({ active, channels: [{ id: 'a' }, { id: 'b' }] }));
  const file = join(root, 'model-channels.json');
  const config = JSON.stringify({ channels: ['a', 'b'].map(id => ({ id, models: ['m'], endpoints: { responses: 'https://example.invalid/v1' } })) });
  await writeFile(file, config);
  await bind('a');
  const { track, call } = await start();
  const { view, saved, id } = await track();
  assert.deepEqual(saved.channel, { id: 'a', source: 'shared', transport: 'direct' });
  await bind('b');
  assert.equal((await call('work-track', ref(view))).channel.id, 'a');
  await call('close', { key: view.key });
  const changed = await call('work-check', id);
  assert.equal(changed.reason, 'channel-changed');
  assert.equal(changed.currentChannel.id, 'b');
  assert.equal(calls.queried, 0);
  await bind('a');
  const check = await call('work-check', id);
  await bind('b');
  await assert.rejects(call('work-recover', request(check)), conflict);
  await bind('a');
  await writeFile(file, 'corrupt');
  assert.equal((await call('work-check', id)).reason, 'channel-unverified');
  await writeFile(file, config);
  available = false;
  await assert.rejects(call('work-recover', request(await call('work-check', id))), conflict);
  assert.equal(calls.opened.length, 1);
  available = true;
  assert.equal((await call('work-recover', request(await call('work-check', id)))).key, view.key);
  assert.equal(calls.opened.length, 2);
  assert.equal(await readFile(file, 'utf8'), config);
});

test('an intervening ordinary open and close invalidates a checked resume even if the catalog is unchanged', async t => {
  const { start, calls, root } = await fixture(t);
  const { track, call } = await start();
  const { view, id } = await track();
  await call('close', { key: view.key });
  const check = await call('work-check', id);
  await call('open', { backend: 'codex', target: { kind: 'resume', cwd: root, sessionId: 's1' } });
  await call('close', { key: view.key });
  await assert.rejects(call('work-recover', request(check)), conflict);
  assert.equal(calls.opened.length, 2);
});

const stock = { ...personalOptions('serve', {}), workRecovery: false };

test('stock v1 reconnect, offline attach and concurrent explicit wakes never retry a submission', { timeout: 15000 }, async t => {
  const { start, calls, root, index, create } = await fixture(t, stock);
  const first = await start(true), phone = await connect(first.host);
  const view = await phone.call('open', create);
  const { key, instanceId, sessionId } = view;
  const wake = { backend: 'codex', target: { kind: 'resume', sessionId, cwd: root } };
  for (const op of [...ops, 'routes', 'route-plan', 'workbench', 'review-changes']) {
    await assert.rejects(phone.call(op), { code: 'unknown-op' });
  }
  await phone.call('submit', { key, input: { clientMessageId: 'one-only', text: 'private task' } });
  await phone.close();
  const tablet = await connect(first.host);
  const attached = await tablet.call('attach', { key });
  assert.equal(attached.instanceId, instanceId);
  assert.equal(attached.submissions[0].clientMessageId, 'one-only');
  assert.equal((await tablet.call('open', wake)).instanceId, instanceId);
  assert.equal(calls.queried, 0);
  await tablet.close(); await first.stop();
  const recent = join(root, 'recent-work.json');
  const body = await readFile(recent, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(body).entries[0]).sort(), ['binding', 'key', 'project']);
  for (const value of [root, 'private', 'one-only', 'codex', sessionId]) assert.ok(!body.includes(value));
  if (process.platform !== 'win32') assert.equal((await stat(recent)).mode & 0o777, 0o600);
  await assert.rejects(stat(index), { code: 'ENOENT' });
  const second = await start(true), a = await connect(second.host), b = await connect(second.host);
  await assert.rejects(a.call('attach', { key }), { code: 'not-live' });
  assert.equal(calls.opened.length, 1);
  assert.equal(calls.queried, 0);
  const [fresh, feed] = await Promise.all([a.call('open', wake), b.call('open', { ...wake, feed: true })]);
  assert.equal(fresh.key, key);
  assert.notEqual(fresh.instanceId, instanceId);
  assert.equal(fresh.instanceId, feed.instanceId);
  assert.ok(feed.feed && !feed.events);
  assert.deepEqual(fresh.submissions, []);
  assert.equal(calls.queried, 2);
  assert.equal(calls.submitted, 1);
  assert.deepEqual(calls.opened, [create.target, wake.target]);
  await a.close(); await b.close(); await second.stop();
});

test('stock C refuses a moved folder, stale catalog, wrong backend result or changed channel before publishing', async t => {
  const { start, create, root, row, calls, backend } = await fixture(t, stock);
  const { call, hub } = await start();
  const view = await call('open', create);
  const wake = (cwd = root) => call('open', { backend: 'codex', target: { kind: 'resume', sessionId: row.id, cwd } });
  await assert.rejects(wake(tmpdir()), conflict);
  await call('close', { key: view.key });
  await assert.rejects(wake(tmpdir()), conflict);
  assert.equal(calls.queried, 0);
  const info = backend.catalog.info;
  backend.catalog.info = () => ({ ...row, cwd: tmpdir() });
  await assert.rejects(wake(), { code: 'history-mismatch' });
  backend.catalog.info = () => null;
  await assert.rejects(wake(), { code: 'history-not-found' });
  backend.catalog.info = () => ({ ...row, updatedAt: ++row.updatedAt });
  await assert.rejects(wake(), conflict);
  const dir = join(root, 'backends', 'codex');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'channels.json'), JSON.stringify({ active: 'b', channels: [{ id: 'b' }] }));
  await assert.rejects(wake(), { code: 'channel-changed' });
  assert.equal(calls.opened.length, 1);
  await writeFile(join(dir, 'channels.json'), JSON.stringify({ active: null, channels: [] }));
  backend.catalog.info = info;
  const open = backend.open;
  backend.open = target => open({ ...target, sessionId: 'replacement' });
  await assert.rejects(wake(), conflict);
  assert.equal(calls.disposed, 2);
  assert.deepEqual(hub.liveSessions(), []);
  backend.open = open;
  assert.equal((await wake('')).cwd, root); // Older clients omit the folder entirely.
  assert.equal(calls.submitted, 0);
});

test('stock C respects legacy history, isolates a damaged recent index and leaves explicit bookmarks alone', async t => {
  const { start, root, create, calls } = await fixture(t, { ...stock, workRecovery: true });
  const { call } = await start();
  const request = { backend: 'codex', target: { kind: 'resume', sessionId: 's1', cwd: root } };
  const old = await call('open', request);
  assert.equal(calls.queried, 0);
  assert.deepEqual(await call('work-list'), []);
  const recent = join(root, 'recent-work.json');
  const broken = 'unreadable private index';
  await writeFile(recent, broken);
  assert.equal((await call('attach', { key: old.key })).instanceId, old.instanceId);
  await call('close', { key: old.key });
  await assert.rejects(call('open', request), e => e.code === 'recent-work-unavailable' && !e.message.includes('private'));
  assert.equal(calls.opened.length, 1);
  await call('open', create);
  assert.equal(await readFile(recent, 'utf8'), broken);
  assert.deepEqual(await call('work-list'), []);
});

test('stock C checks capacity before evicting and prevents an intervening binding edit at launch', async t => {
  const { start, calls, create, root, backend, row } = await fixture(t, { ...stock, maxLive: 1 });
  const { call, hub } = await start();
  const first = await call('open', create);
  await call('close', { key: first.key });
  const wake = { backend: 'codex', target: { kind: 'resume', sessionId: row.id, cwd: root } };
  const other = await call('open', { ...wake, target: { ...wake.target, sessionId: 's2' } });
  await assert.rejects(call('open', wake), { code: 'too-many-sessions' });
  assert.deepEqual(hub.liveSessions().map(s => s.key), [other.key]);
  await call('close', { key: other.key });
  const dir = join(root, 'backends', 'codex');
  await mkdir(dir, { recursive: true });
  let count = 0;
  backend.catalog.info = async () => {
    if (++count === 2) await writeFile(join(dir, 'channels.json'), JSON.stringify({ active: 'new', channels: [{ id: 'new' }] }));
    return row;
  };
  await assert.rejects(call('open', wake), conflict);
  assert.equal(count, 2);
  assert.equal(calls.opened.length, 2);
});
