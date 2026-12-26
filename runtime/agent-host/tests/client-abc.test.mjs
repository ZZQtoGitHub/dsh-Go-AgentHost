import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { personalOptions } from '../lib/personal-cli.js';
import { AgentHub } from '../lib/agents/hub.js';
import { createAgentCommands } from '../lib/agents/commands.js';
import { DSH_CHANNEL_PROVIDER } from '../lib/agents/dsh-channel.js';
import { RouteStore } from '../lib/agents/route-store.js';
import { validateCodexBaseUrl } from '../lib/vendor/agent-backends/agent-backends.mjs';

async function directory(t) {
  const prefix = join(resolve(tmpdir()), 'abc-v1-');
  const root = await mkdtemp(prefix);
  t.after(async () => {
    assert.ok(resolve(root).startsWith(prefix));
    await rm(root, { force: true, recursive: true });
  });
  return root;
}

const stock = personalOptions('serve', {});
const dshId = name => JSON.stringify([DSH_CHANNEL_PROVIDER, name]);
const channel = { id: 'shared', name: 'Test', models: ['one', 'two'], endpoints: { responses: 'https://example.invalid/v1' } };

async function fixture(t, features = stock) {
  const root = await directory(t), file = join(root, 'model-channels.json');
  const events = { opened: [], selected: [], disposed: 0, key: true };
  const options = [{ id: 'one', label: 'First', description: 'original' }, { id: 'two', label: 'Second' }, { id: 'unlisted', label: 'Other' }];
  const backend = id => ({
    id,
    async open(target) {
      events.opened.push({ id, target });
      const choices = id === 'acp:dsh' ? options.map(o => ({ ...o, id: dshId(o.id) })).concat({ id: '["other","one"]' }) : options;
      let model = choices[0].id;
      return {
        cwd: target.cwd, ref: { sessionId: target.sessionId ?? 'new' }, status: 'idle',
        capabilities: { models: {
          current: () => ({ model }), list: async () => choices,
          async set(pick) { events.selected.push(pick.model); model = pick.model; return { kind: 'switched' }; },
        } },
        subscribe: () => () => {}, history: async () => [], async dispose() { events.disposed++; },
      };
    },
  });
  const hub = new AgentHub({ dataRoot: root, ...features, peers: [],
    cliEnv: { resolve: async () => ({ env: {} }), cachedEnv: () => ({}), cachedDelta: () => ({}) },
    load: async () => ({ ACP_PRESETS: [], claudeBackend: backend('claude'), codexBackend: backend('codex'),
      createAcpBackend: spec => backend(`acp:${spec.key}`), validateCodexBaseUrl,
      channelTokenRef: id => id, fileChannelTokens: () => ({ read: () => events.key ? 'fixture-only' : undefined }),
    }),
  });
  t.after(() => hub.dispose());
  const commands = createAgentCommands(hub);
  const open = (backend = 'codex', lang = 'zh-CN') => commands.open({ backend, lang, target: { kind: 'create', cwd: root } });
  const save = (row = channel, binding = 'shared') => writeFile(file, JSON.stringify({ channels: [row], bindings: { 'acp:dsh': binding } }));
  const native = async active => {
    const dir = join(root, 'backends', 'codex');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'channels.json'), JSON.stringify({ active, channels: [{ id: 'shared' }, { id: 'native' }] }));
  };
  return { root, file, events, hub, open, commands, options, save, native };
}

test('stock CLI has only the upstream command table; explicit APIs require foreground loopback and a data directory', async t => {
  const dataRoot = await directory(t);
  assert.deepEqual(stock, { appFeatures: 'ABC' });
  assert.equal(personalOptions('start', {}), undefined);
  const defaults = Object.keys(createAgentCommands({})).sort();
  assert.equal(defaults.length, 68);
  for (const [personal, extra] of [[undefined, 0], ['off', 0], ['A', 4], ['B', 2], ['C', 5], ['ABC', 11]]) {
    const config = personalOptions('serve', { data: dataRoot, personal });
    const hub = new AgentHub({ dataRoot, ...config });
    try {
      const ops = Object.keys(createAgentCommands(hub)).sort();
      assert.equal(ops.length, defaults.length + extra);
      assert.deepEqual(ops.filter(op => defaults.includes(op)), defaults);
      assert.ok(!ops.some(op => op === 'workbench' || op.startsWith('review-')));
    } finally { await hub.dispose(); }
  }
  for (const personal of ['D', 'E', 'CDE', 'aa', 'AA', '', 'on', 'abc']) {
    assert.throws(() => personalOptions('serve', { personal, data: dataRoot }));
  }
  assert.throws(() => personalOptions('start', { personal: 'A', data: dataRoot }));
  assert.throws(() => personalOptions('serve', { personal: 'ABC' }));
  assert.throws(() => personalOptions('serve', { personal: 'ABC', host: '0.0.0.0', data: dataRoot }));
  assert.deepEqual(await readdir(dataRoot), []);
});

test('A blocks missing keys, mismatched protocols and malformed metadata before eviction, without fallback', async t => {
  const { open, hub, events, file, save, native } = await fixture(t, { appFeatures: 'A', maxLive: 1 });
  const first = await open('claude');
  await native('shared'); await save();
  events.key = false;
  await assert.rejects(open(), { code: 'missing-key' });
  events.key = true;
  await save({ ...channel, endpoints: { anthropic: 'https://example.invalid/' } });
  await assert.rejects(open(), { code: 'channel-unfit' });
  await save({ ...channel, endpoints: { responses: 'private invalid URL' } });
  await assert.rejects(open(), e => e.code === 'channel-inspection-failed' && !e.message.includes('private'));
  await save({ ...channel, models: [] });
  await assert.rejects(open('acp:dsh'), { code: 'channel-model-required' });
  await save(channel, 'gone');
  await assert.rejects(open('acp:dsh'), { code: 'unknown-channel' });
  await writeFile(file, JSON.stringify({ channels: [channel, channel] }));
  await assert.rejects(open(), { code: 'channel-inspection-failed' });
  await writeFile(file, 'private corrupt data');
  await assert.rejects(open(), { code: 'channel-inspection-failed' });
  assert.equal(events.opened.length, 1);
  assert.equal(events.disposed, 0);
  assert.deepEqual(hub.liveSessions().map(s => s.key), [first.key]);
});

test('A retains unbound and native-only launches; a change during setup is checked again', async t => {
  let change;
  const { open, events, save, native } = await fixture(t, { appFeatures: 'A', mcpServers: async () => { await change?.(); return []; } });
  events.key = false;
  await open();
  await save(); await native('native');
  await open();
  assert.equal(events.opened.length, 2);
  events.key = true;
  await native('shared');
  change = () => native('native');
  await assert.rejects(open(), { code: 'channel-changed' });
  assert.equal(events.opened.length, 2);
});

test('B annotates only offered models by explicit note or matching personal route, and never switches for the user', async t => {
  const { open, commands, options, root, events, save, native } = await fixture(t);
  await native('shared');
  await save({ ...channel, note: '@用途 代码=two;审查=one;快速=unlisted;private=one' });
  const store = new RouteStore(root);
  for (const [id, fields] of [
    ['code', { capabilities: ['coding', 'reasoning', 'private note'] }],
    ['wrong-channel', { channelId: 'other', capabilities: ['writing'] }],
    ['wrong-backend', { backendIds: ['claude'], capabilities: ['vision'] }],
  ]) await store.save({ id, channelId: 'shared', model: 'one', ...fields });
  const { key, capabilities: { models } } = await open();
  assert.equal(models.current, 'one');
  assert.deepEqual(models.options, [
    { ...options[0], description: '推荐：审查、推理 · original' }, { ...options[1], description: '推荐：代码' }, options[2],
  ]);
  assert.equal(options[0].description, 'original');
  assert.deepEqual(events.selected, []);
  assert.deepEqual((await commands.capabilities({ key })).models, models);
  await commands.model({ key, model: 'two' });
  assert.deepEqual(events.selected, ['two']);
  assert.equal((await commands.capabilities({ key })).models.current, 'two');
  await writeFile(join(root, 'personal-routes.json'), 'bad data');
  await save({ ...channel, note: 'ordinary private note, coding=two' });
  assert.deepEqual((await commands.capabilities({ key })).models.options, options);
  await save({ ...channel, note: '@use fast' });
  assert.equal((await commands.capabilities({ key })).models.options[0].description, '推荐：快速 · original');
  await native('native');
  assert.deepEqual((await commands.capabilities({ key })).models.options, options);
});

test('DSH uses exact provider/model tuples and can wake from a matched folder without full ACP discovery', async t => {
  const { open, save, root, commands, events } = await fixture(t);
  await save({ ...channel, models: ['one[1m]', 'two'], note: '@use coding; review=two' });
  const view = await open('acp:dsh', 'en');
  const { options } = view.capabilities.models;
  assert.deepEqual(options.map(o => o.description), ['Suggested: coding · original', 'Suggested: review', undefined, undefined]);
  assert.equal(view.capabilities.models.current, dshId('one'));
  assert.deepEqual(events.selected, []);
  await commands.close({ key: view.key });
  const resume = { backend: 'acp:dsh', target: { kind: 'resume', sessionId: view.sessionId, cwd: root } };
  await assert.rejects(commands.open({ ...resume, target: { ...resume.target, cwd: join(root, 'other') } }), { code: 'work-conflict' });
  const second = await commands.open(resume);
  assert.equal(second.key, view.key);
  assert.notEqual(second.instanceId, view.instanceId);
  assert.equal(events.opened.length, 2);
});

test('off keeps original models and creates no recent index even with an active shared channel', async t => {
  const { open, save, native, options, root, events } = await fixture(t, personalOptions('serve', { personal: 'off' }));
  await save({ ...channel, note: '@use coding' }); await native('shared');
  events.key = false;
  assert.deepEqual((await open()).capabilities.models.options, options);
  assert.ok(!(await readdir(root)).includes('recent-work.json'));
});

// All child state, including native credentials and managed ACP overlays, is
// isolated. Only a synthetic local HTTP provider is used, never an account.
async function serve(root, run) {
  const cli = fileURLToPath(new URL('../bin/dsh-go-agents.js', import.meta.url));
  const env = { PATH: [dirname(process.execPath), '/usr/local/bin', process.env.PATH].join(delimiter), HOME: root, USERPROFILE: root,
    DSH_HOME: join(root, 'dsh'), DSH_GO_HOST_HOME: join(root, 'program'), XDG_CONFIG_HOME: join(root, 'config'),
    XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data'), NO_PROXY: 'localhost,127.0.0.1' };
  const child = spawn(process.execPath, [cli, 'serve', '--data', root], { cwd: root, env, stdio: ['ignore', 'pipe', 'ignore'] });
  const exit = once(child, 'exit');
  let socket;
  try {
    const lines = createInterface({ input: child.stdout });
    const signal = AbortSignal.timeout(12000);
    const [line] = await once(lines, 'line', { signal });
    lines.close();
    const { origin, searchParams } = new URL(line);
    assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
    const path = '/dsh-go/v1/agent-backends/channel';
    socket = new WebSocket(origin.replace('http:', 'ws:') + path, { headers: { authorization: `Bearer ${searchParams.get('token')}` } });
    assert.deepEqual(JSON.parse((await once(socket, 'message', { signal }))[0].data), { op: 'ready', v: 1 });
    let seq = 0;
    const call = async (op, fields = {}) => {
      const id = ++seq, signal = AbortSignal.timeout(45000);
      socket.send(JSON.stringify({ id, op, ...fields }));
      for (;;) {
        const reply = JSON.parse((await once(socket, 'message', { signal }))[0].data);
        if (reply.id !== id) continue;
        if (!reply.ok) throw Object.assign(new Error(`v1 ${op} failed`), { code: reply.error.code });
        return reply.result;
      }
    };
    return await run(call);
  } finally {
    socket?.close(); child.kill('SIGTERM');
    const stop = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exit; clearTimeout(stop);
  }
}

test('real serve entry accepts the v1 handshake, checks a broken binding and exposes no experimental commands', { timeout: 20000 }, async t => {
  const root = await directory(t);
  await writeFile(join(root, 'model-channels.json'), JSON.stringify({ channels: [], bindings: { 'acp:dsh': 'missing' } }));
  await serve(root, async call => {
    await assert.rejects(call('routes'), { code: 'unknown-op' });
    await assert.rejects(call('open', { backend: 'acp:dsh', target: { kind: 'create', cwd: root } }), { code: 'unknown-channel' });
    await assert.rejects(call('work-list'), { code: 'unknown-op' });
  });
});

for (const transport of ['direct', 'gateway']) test(`stock v1 with installed DSH ACP (${transport}): save, bind, pick, attach and resume through a new Host`, { timeout: 120000 }, async t => {
  const root = await directory(t), backend = 'acp:dsh';
  let requests = 0;
  const server = createServer((req, res) => { requests++; res.writeHead(400); res.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const endpoints = { openai: `http://127.0.0.1:${server.address().port}/v1` };
  const sessionId = await serve(root, async call => {
    const { channel: saved } = await call('channel-save', {
      name: 'Local test', key: 'fixture-only', models: ['one', 'two'], note: '@用途 代码=two', endpoints, transport,
    });
    await call('channel-use', { channelId: saved.id, backend, on: true });
    const view = await call('open', { backend, lang: 'zh-CN', target: { kind: 'create', cwd: root } });
    assert.equal(view.capabilities.models.current, dshId('one'));
    const suggested = view.capabilities.models.options.find(o => o.id === dshId('two'));
    assert.ok(suggested?.description?.includes('推荐：代码'));
    const key = view.key;
    await call('model', { key, model: suggested.id });
    await call('detach', { key });
    const seen = await call('attach', { key });
    assert.equal(seen.instanceId, view.instanceId);
    assert.equal(seen.capabilities.models.current, suggested.id);
    await call('close', { key });
    return view.sessionId;
  });
  await serve(root, async call => {
    await assert.rejects(call('attach', { key: `${backend}/${sessionId}` }), { code: 'not-live' });
    const view = await call('open', { backend, lang: 'zh-CN', target: { kind: 'resume', sessionId, cwd: root } });
    assert.equal(view.sessionId, sessionId);
    assert.equal(view.capabilities.models.current, dshId('two'));
    assert.deepEqual(view.submissions, []);
    await call('close', { key: view.key });
  });
  assert.equal(requests, 0);
});
