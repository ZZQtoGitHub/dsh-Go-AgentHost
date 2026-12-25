import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { prepareDshChannel, dshChannelOverlay, DSH_CHANNEL_KEY_ENV } from '../lib/agents/dsh-channel.js';
import { createChannelGateway } from '../lib/agents/gateway.js';

// Deliberately allowlist the child environment: never inherit live credentials,
// profile locations, proxy settings, or the user's real HOME.
function client(home, patchFile, overrides = {}) {
  const env = { PATH: process.env.PATH, HOME: home, DSH_HOME: home,
    XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache'),
    XDG_DATA_HOME: join(home, 'data'), NO_PROXY: '127.0.0.1,localhost', ...overrides };
  const child = spawn('/usr/local/bin/dsh', ['--profile', 'acp', '--patch', patchFile], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let seq = 0;
  let stderr = '';
  const pending = new Map();
  const notifications = [];
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-16000); });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined && message.method) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } }) + '\n');
      return;
    }
    const waiter = pending.get(message.id);
    if (waiter) { pending.delete(message.id); clearTimeout(waiter.timer); message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result); }
    else notifications.push(message);
  });
  child.on('exit', (code, signal) => {
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error(`DSH exited ${code}/${signal}: ${stderr}`)); }
    pending.clear();
  });
  return {
    env, notifications,
    request(method, params) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout ${method}: ${stderr}`)); }, 45000);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      await exited; clearTimeout(timer); lines.close();
    },
  };
}

async function initialize(rpc) {
  const result = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'dsh-go-isolated-test', version: '1' } });
  assert.equal(result.agentInfo.name, 'deepseek-harness-acp');
}
function selected(state) { return state.configOptions.find(option => option.id === 'model').currentValue; }

for (const transport of ['direct', 'gateway']) {
  test(`installed DSH ACP routes new and resumed sessions through ${transport} shared channel`, { timeout: 150000 }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-channel-integration-'));
    const directory = join(home, 'overlays');
    await mkdir(directory);
    const calls = [];
    const upstreamToken = 'integration-upstream-dummy-not-a-real-key';
    const server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      calls.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = { id: 'chatcmpl-integration', object: 'chat.completion.chunk', created: 1, model: 'integration-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'LOCAL_STUB_OK' }, finish_reason: null }] };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const channel = { id: 'integration', name: 'Local integration only', transport, endpoints: { openai: `http://127.0.0.1:${server.address().port}/v1` }, models: ['integration-model'], modelSlots: { default: 'integration-model' }, headers: {}, extraEnv: {} };
    let gatewayEndpoint;
    if (transport === 'gateway') {
      const gateway = createChannelGateway({ resolveRoute: () => ({ channel, token: upstreamToken, fallbacks: [] }) });
      await gateway.ensureStarted();
      gatewayEndpoint = gateway.endpointFor('acp:dsh');
      t.after(() => gateway.close());
    }
    const prepared = prepareDshChannel({ directory, channel, key: upstreamToken, gatewayEndpoint });
    assert.deepEqual(JSON.parse(await readFile(prepared.patchFile, 'utf8')), dshChannelOverlay(channel, gatewayEndpoint));
    assert.ok(!(await readFile(prepared.patchFile, 'utf8')).includes(upstreamToken));
    if (transport === 'gateway') {
      assert.equal(prepared.env[DSH_CHANNEL_KEY_ENV], gatewayEndpoint.token);
      assert.ok(!Object.values(prepared.env).includes(upstreamToken));
    }
    // Create a durable session on the official route WITHOUT making a model call.
    // The later resume must explicitly reconcile its persisted route.
    const officialPatch = join(directory, 'official.json');
    const officialOverlay = dshChannelOverlay(channel, gatewayEndpoint);
    officialOverlay[1].config = { provider: 'deepseek-official', model: 'deepseek-v4-flash' };
    await writeFile(officialPatch, JSON.stringify(officialOverlay));
    const initial = client(home, officialPatch, prepared.env);
    let officialSession;
    try {
      await initialize(initial);
      const state = await initial.request('session/new', { cwd: home, mcpServers: [] });
      officialSession = state.sessionId;
      assert.equal(selected(state), JSON.stringify(['deepseek-official', 'deepseek-v4-flash']));
      // A deployment default alone is not persisted as a model selection until
      // a request; explicitly record it without contacting the official API.
      await initial.request('session/set_config_option', { sessionId: officialSession, configId: 'model', value: JSON.stringify(['deepseek-official', 'deepseek-v4-flash']) });
      await initial.request('session/close', { sessionId: officialSession });
      assert.equal(calls.length, 0);
    } finally { await initial.stop(); }

    const rpc = client(home, prepared.patchFile, prepared.env);
    t.after(() => rpc.stop());
    await initialize(rpc);
    const expected = JSON.stringify([prepared.provider, prepared.model]);
    const fresh = await rpc.request('session/new', { cwd: home, mcpServers: [] });
    assert.equal(selected(fresh), expected);
    const prompt = sessionId => rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Reply with LOCAL_STUB_OK. Do not use any tools.' }] });
    assert.equal((await prompt(fresh.sessionId)).stopReason, 'end_turn');
    const resumed = await rpc.request('session/resume', { sessionId: officialSession, cwd: home, mcpServers: [] });
    assert.equal(selected(resumed), JSON.stringify(['deepseek-official', 'deepseek-v4-flash']));
    const switched = await rpc.request('session/set_config_option', { sessionId: officialSession, configId: 'model', value: expected });
    assert.equal(selected(switched), expected);
    assert.equal((await prompt(officialSession)).stopReason, 'end_turn');
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.url, '/v1/chat/completions');
      assert.equal(call.authorization, `Bearer ${upstreamToken}`);
      assert.equal(call.body.model, 'integration-model');
    }
    assert.ok(rpc.notifications.some(message => JSON.stringify(message).includes('LOCAL_STUB_OK')));
    await rpc.request('session/close', { sessionId: fresh.sessionId });
    await rpc.request('session/close', { sessionId: officialSession });
  });
}
