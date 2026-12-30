// The only HTTP/WS owner is the unmodified dsh-go bridge. Its authenticated
// deletion route calls this JSONL seam; do not mount a second route here.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createDeletionSeam as createCore } from './vendor/core.mjs';

const valid = /^(?:session-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const isId = value => typeof value === 'string' && valid.test(value);
const failure = code => Object.assign(new Error(code), { code });
const stateRoot = () => join(homedir(), '.local', 'state', 'dsh-bc-handoff');
const digest = id => createHash('sha256').update(id).digest('hex');

async function* records(dir, accepts) {
  let names;
  try { names = await readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw failure('unavailable'); }
  for (const file of names) {
    if (!accepts(file.name)) continue;
    if (!file.isFile()) throw failure('unavailable');
    let entry;
    try { entry = JSON.parse(await readFile(join(dir, file.name), 'utf8')); }
    catch { throw failure('unavailable'); }
    if (!isId(entry?.sourceSessionId)) throw failure('unavailable');
    yield [file.name, entry];
  }
}

// Scan the files once per boundary, not per child. Each scan is fresh: do
// not carry a cached result across the disposal or mutation boundary.
export async function protectHandoff(ids, dir = stateRoot()) {
  const nodes = new Set(Array.isArray(ids) ? ids : [ids]);
  const touchesTree = (...keys) => {
    if (keys.some(key => key != null && !isId(key))) throw failure('unavailable');
    return keys.some(key => nodes.has(key));
  };
  const pendingSources = new Set();
  for await (const [name, relay] of records(join(dir, 'auto-relay'),
    name => name.endsWith('.json') && name !== 'protections.json')) {
    if (name !== `${relay.sourceSessionId}.json` || typeof relay.workPending !== 'boolean') throw failure('unavailable');
    if (!relay.workPending) continue;
    pendingSources.add(relay.sourceSessionId);
    if (touchesTree(relay.sourceSessionId, relay.targetSessionId, relay.recoveryTargetId, relay.sessionId, relay.actualSessionId)) {
      throw failure('session-active');
    }
  }
  for await (const [, receipt] of records(dir, name => /^[a-f0-9]{64}\.json$/.test(name))) {
    const { sourceSessionId, sessionId, previousSessionId, actualSessionId, continuation } = receipt;
    if (!isId(sessionId) || typeof receipt.stage !== 'string') throw failure('unavailable');
    if (!touchesTree(sourceSessionId, sessionId, previousSessionId, actualSessionId, receipt.targetSessionId,
      receipt.recoveryTargetId, continuation?.targetSessionId, continuation?.recoveryTargetId)) continue;
    // An automatic import can be committed just before relay.save records the
    // target. Its durable source reservation still protects that receipt.
    if (receipt.stage !== 'imported' || receipt.historyComplete === false
      || (continuation !== undefined && continuation?.workPending !== false)
      || (pendingSources.has(sourceSessionId) && receipt.requestKey === `auto-relay-v1:${sourceSessionId}`)) {
      throw failure('session-active');
    }
  }
}

export async function acquireHandoffLifecycle(id, dir = stateRoot()) {
  const locks = join(dir, 'lifecycle');
  const lock = join(locks, `${digest(id)}.lock`);
  // BC may remove an empty parent between the two mkdir calls. Never break
  // an existing (including crash-left) session lock on a timeout.
  for (let attempt = 0; ; attempt++) {
    await mkdir(locks, { recursive: true, mode: 0o700 });
    try { await mkdir(lock, { mode: 0o700 }); break; }
    catch (error) {
      if (error.code === 'EEXIST') throw failure('writer-held');
      if (error.code !== 'ENOENT' || attempt >= 3) throw failure('unavailable');
    }
  }
  let held = true;
  return async () => { if (held) { held = false; await rmdir(lock); } };
}

export function createDeletionSeam(storage, options, dir = stateRoot()) {
  const core = createCore(storage, options);
  const ctx = storage.ctx;
  let busy, closed = false;
  const ready = () => !closed && globalThis[Symbol.for('local.go.deletion.ready')]?.() === true;
  ctx.effect(() => async () => { closed = true; await busy?.catch(() => {}); });

  function assertIdle(nodes) {
    const agents = ctx.get('agents');
    if (!ready() || !agents) throw failure('unavailable');
    for (const id of nodes) {
      const agent = agents.get(id);
      if (agent && (agent.phase?.kind !== 'idle' || agent.inbox?.hasPending)) throw failure('session-active');
    }
  }
  async function protectTree(nodes) {
    assertIdle(nodes);
    await protectHandoff(nodes, dir);
  }
  return {
    ...core,
    get version() { return ready() ? core.version : undefined; },
    async delete(id, hooks) {
      if (!ready() || !['validate', 'dispose', 'inspectTasks', 'cleanup'].every(k => typeof hooks?.[k] === 'function')) {
        throw failure('unavailable');
      }
      if (!isId(id)) throw failure('not-found');
      if (busy) throw failure('writer-held');
      // A rejected request must not interrupt a running agent's own writes
      // even briefly. This check and the core's pending.add are synchronous.
      assertIdle([id]);
      busy = core.delete(id, {
        ...hooks,
        beforeChildFence: assertIdle,
        acquireLifecycle: node => acquireHandoffLifecycle(node, dir),
        protectTree,
        async cleanup(node) {
          await hooks.cleanup(node);
          ctx.emit('api-session/removed', node);
        },
      });
      try { await busy; } finally { busy = undefined; }
    },
  };
}
