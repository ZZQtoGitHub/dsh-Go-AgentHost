import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { AgentHub } from '../lib/agents/hub.js';
import { DSH_CHANNEL_KEY_ENV, DSH_CHANNEL_PROVIDER } from '../lib/agents/dsh-channel.js';

function emptyStore() {
  return { read: () => ({ active: null, channels: [] }) };
}

const official = JSON.stringify(['deepseek-official', 'deepseek-v4-flash']);

function fakeModule({ onOpen, historyFails = false, sessions }) {
  const tokens = new Map();
  const native = id => ({
    id,
    descriptor: { label: id },
    detect: async () => ({ installed: false, status: 'not-installed', auth: 'missing' }),
  });
  return {
    ACP_PRESETS: [],
    claudeBackend: native('claude'),
    codexBackend: native('codex'),
    fileChannelTokens: () => ({
      read: ref => tokens.get(ref) ?? 'test-channel-key',
      write: (ref, value) => tokens.set(ref, value),
      erase: ref => tokens.delete(ref),
    }),
    channelTokenRef: id => id,
    channelProfileSlug: name => name.toLowerCase().replace(/[^a-z0-9-]/g, '-'),
    validateCodexBaseUrl: url => url,
    fileClaudeChannels: emptyStore,
    fileCodexChannels: emptyStore,
    fileClaudePrefs: () => ({}),
    fileCodexPrefs: () => ({}),
    createAcpBackend: spec => ({
      id: 'acp:dsh',
      descriptor: { label: 'DSH ACP' },
      detect: async () => ({ installed: true, cliFound: true, status: 'ready', auth: 'ok' }),
      async open(target) {
        const args = [...spec.args];
        const token = spec.env?.[DSH_CHANNEL_KEY_ENV];
        await onOpen({ args, token });
        // A real backend can re-read its spec after an asynchronous version probe.
        assert.deepEqual(spec.args, args);
        assert.equal(spec.env?.[DSH_CHANNEL_KEY_ENV], token);
        const session = fakeSession(target.cwd, { historyFails, bound: args.includes('--patch') });
        sessions.push(session);
        return session;
      },
    }),
  };
}

function fakeSession(cwd, { historyFails, bound }) {
  let model = bound ? JSON.stringify([DSH_CHANNEL_PROVIDER, 'channel-model']) : 'unbound';
  let mode = 'default';
  let effort = 'off';
  let disposed = false;
  const changes = { models: [], modes: [], efforts: [] };
  return {
    ref: { sessionId: 'peer-route-snapshot' },
    cwd,
    status: 'idle',
    changes,
    get disposed() { return disposed; },
    capabilities: {
      models: {
        current: () => ({ model }),
        list: async () => [{ id: model }],
        set: async next => { changes.models.push(next.model); model = next.model; return { kind: 'switched' }; },
      },
      modes: {
        current: () => mode,
        list: () => [{ id: 'default' }, { id: 'plan' }],
        set: async next => { changes.modes.push(next); mode = next; },
      },
      effort: {
        current: () => effort,
        levels: () => [{ id: 'off' }, { id: 'high' }],
        set: async next => { changes.efforts.push(next); effort = next; },
      },
    },
    subscribe: () => () => {},
    history: async () => {
      if (historyFails) throw new Error('history bootstrap failed');
      return [];
    },
    dispose: async () => { disposed = true; },
  };
}

async function hubFor(t, { bound = true, flipRoute = false, historyFails, appFeatures = '' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-peer-driver-'));
  await writeFile(join(root, 'model-channels.json'), JSON.stringify({
    channels: [{ id: 'shared', name: 'Shared', endpoints: { responses: 'https://model.example/v1' }, models: ['channel-model'] }],
    bindings: bound ? { 'acp:dsh': 'shared' } : {},
  }));
  const sessions = [];
  const module = fakeModule({
    sessions,
    historyFails,
    onOpen: async seen => {
      const expected = sessions.length && flipRoute ? !bound : bound;
      assert.equal(seen.args.includes('--patch'), expected);
      assert.equal(seen.token, expected ? 'test-channel-key' : undefined);
      if (flipRoute && !sessions.length) await hub.useChannel(bound ? null : 'shared', 'acp:dsh', !bound);
    },
  });
  const hub = new AgentHub({
    dataRoot: root,
    appFeatures,
    peers: [],
    load: async () => module,
    logger: { warn() {}, debug() {} },
  });
  t.after(async () => {
    await hub.dispose();
    assert.equal(dirname(resolve(root)), resolve(tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  return { hub, get session() { return sessions.at(-1); }, root };
}

for (const appFeatures of ['', 'ABC']) {
  for (const bound of [true, false]) {
    test(`peer uses the open snapshot across ${bound ? 'unbind' : 'bind'} (${appFeatures || 'off'})`, async t => {
      const context = await hubFor(t, { bound, appFeatures, flipRoute: true });
      const { hub, root } = context;
      await hub.keepPeerDefaults({ 'acp:dsh': { model: official, mode: 'plan', effort: 'high' } });
      const key = await hub.peers.open('acp:dsh', root);
      assert.equal(key, 'acp:dsh/peer-route-snapshot');
      assert.deepEqual(context.session.changes, { models: bound ? [] : [official], modes: ['plan'], efforts: ['high'] });
      // Reusing a session id must not reuse a previous launch's binding.
      const first = context.session;
      await hub.close(key);
      assert.equal(await hub.peers.open('acp:dsh', root), key);
      assert.notEqual(context.session, first);
      assert.deepEqual(context.session.changes, { models: bound ? [official] : [], modes: ['plan'], efforts: ['high'] });
    });
  }
}

test('real peer driver still applies the model default when DSH has no binding', async t => {
  const context = await hubFor(t, { bound: false });
  const { hub } = context;
  await hub.keepPeerDefaults({ 'acp:dsh': { model: official } });
  await hub.peers.open('acp:dsh', context.root);
  assert.deepEqual(context.session.changes.models, [official]);
});

test('pending peer defaults do not change a replacement with the same session id', async t => {
  const context = await hubFor(t, { bound: false, flipRoute: true });
  const { hub, root } = context;
  const key = 'acp:dsh/peer-route-snapshot';
  await hub.keepPeerDefaults({ 'acp:dsh': { model: official, mode: 'plan', effort: 'high' } });
  const readDefaults = hub.peerDefaults.of.bind(hub.peerDefaults);
  hub.peerDefaults.of = async backendId => {
    const first = context.session;
    await hub.close(key);
    assert.equal(await hub.start({ backendId, target: { kind: 'create', cwd: root } }), key);
    assert.notEqual(context.session, first);
    return readDefaults(backendId);
  };
  await assert.rejects(hub.peers.open('acp:dsh', root), { code: 'work-conflict' });
  assert.deepEqual(context.session.changes, { models: [], modes: [], efforts: [] });
});

test('real peer driver disposes a session when history bootstrap fails', async t => {
  const context = await hubFor(t, { historyFails: true });
  const { hub } = context;
  await assert.rejects(hub.peers.open('acp:dsh', context.root), /history bootstrap failed/);
  assert.equal(context.session.disposed, true);
  assert.deepEqual(await hub.closeAll('acp:dsh'), { closed: 0 });
});
