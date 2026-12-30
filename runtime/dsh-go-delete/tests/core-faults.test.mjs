import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createDeletionSeam } from '../vendor/core.mjs';

const id = 'session-4ae777fa-1111-4222-8333-123456789abc';

async function fixture({ fault = () => {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-go-core-'));
  const sessionDir = join(root, 'workspace', id);
  await mkdir(sessionDir, { recursive: true });
  const log = join(sessionDir, 'session.v4.jsonl');
  await writeFile(log, '{"type":"session"}\n');
  const header = { id, origin: 'user', cwd: root };
  let releases = 0;
  const storage = {
    root,
    ctx: { emit() {}, get(name) {
      if (name === 'sessions') return { get: () => undefined, list: () => [] };
      return undefined;
    } },
    tracker: { writers: new Map(), claimWrite() {}, releaseClaim() {} },
    coldLogMemo: new Map(),
    migrationPreparations: new Map(),
    async list() { return [{ header }]; },
    async findLog() { return { currentPath: log }; },
    async readGenerationHeader() { return { header }; },
    async requireStoredLog() { return { events: [] }; },
  };
  const parseGeneration = name => name.startsWith('session.') ? 4 : undefined;
  const acquire = async () => ({ release: async () => { releases++; } });
  const options = { acquire, parseGeneration, fault,
    notFound: value => Object.assign(new Error(value), { code: 'not-found' }),
  };
  const seam = createDeletionSeam(storage, options);
  return { root, log, seam, storage, options, async close() { await rm(root, { recursive: true, force: true }); } };
}

function hooks(overrides = {}) {
  return {
    acquireLifecycle: async () => async () => {},
    inspectTasks: async () => false,
    validate: async () => {},
    dispose: async () => {},
    cleanup: async () => {},
    ...overrides,
  };
}

test('incomplete load, pending input and busy agents fail before the first writer fence', async () => {
  const f = await fixture();
  const symbol = Symbol.for('local.go.deletion.ready');
  let live, dispose, acquired = 0;
  const lookup = f.storage.ctx.get;
  f.storage.ctx.get = name => name === 'agents' ? { get: () => live } : lookup(name);
  f.storage.ctx.effect = callback => { dispose=callback(); };
  try {
    const {createDeletionSeam:guard} = await import('../guard.mjs');
    const seam=guard(f.storage,{...f.options,acquire:async()=>{acquired++;return f.options.acquire();}},f.root);
    assert.equal(seam.version,undefined);
    await assert.rejects(seam.delete(id,hooks()),{code:'unavailable'});
    globalThis[symbol]=()=>true;
    assert.equal(seam.version,2);
    for (const agent of [{phase:{kind:'running'}},{phase:{kind:'idle'},inbox:{hasPending:true}}]) {
      live=agent;
      const result=seam.delete(id,hooks());
      assert.equal(seam.pending.size,0);
      await assert.rejects(result,{code:'session-active'});
    }
    assert.equal(acquired,0);assert.equal(seam.deleted(id),false);await stat(f.log);
    await dispose();assert.equal(seam.version,undefined);
  } finally {delete globalThis[symbol];await f.close();}
});

test('active scheduled work is rejected before a tombstone is written', async () => {
  const f = await fixture();
  try {
    await assert.rejects(f.seam.delete(id, hooks({ inspectTasks: async () => true })),
      error => error.code === 'session-related');
    assert.equal(f.seam.deleted(id), false);
    await assert.doesNotReject(stat(f.log));
  } finally { await f.close(); }
});

test('a pending BC child vetoes the whole tree before any agent is disposed and releases all leases', async () => {
  const f = await fixture();
  const child = '33333333-1111-4111-8111-111111111111';
  const locks = new Set(); let disposed = false;
  f.storage.list = async () => [{header:{id}}, {header:{id:child,origin:'subagent',parentSession:id}}];
  try {
    const {protectHandoff} = await import('../guard.mjs');
    await writeFile(join(f.root,'b'.repeat(64)+'.json'),JSON.stringify({sourceSessionId:child,
      sessionId:'44444444-1111-4111-8111-111111111111',stage:'importing'}));
    await assert.rejects(f.seam.delete(id,hooks({
      acquireLifecycle: async node => { locks.add(node); return async () => {locks.delete(node);}; },
      protectTree: async nodes => {
        assert.deepEqual([...locks],[id,child]);assert.deepEqual(nodes,[id,child]);
        await protectHandoff(nodes,f.root);
      },
      dispose: async () => { disposed=true; },
    })), {code:'session-active'});
    assert.equal(disposed,false);assert.equal(f.seam.pending.size,0);assert.equal(locks.size,0);
    assert.equal(f.seam.deleted(id),false);assert.equal(f.seam.deleted(child),false);await stat(f.log);
  } finally {await f.close();}
});

test('a BC state change during disposal is caught by a fresh final scan before marker publication', async () => {
  const f=await fixture(); let scans=0;
  try {
    const {protectHandoff} = await import('../guard.mjs');
    await assert.rejects(f.seam.delete(id,hooks({
      protectTree: async nodes => {scans++;await protectHandoff(nodes,f.root);},
      dispose: async () => writeFile(join(f.root,'d'.repeat(64)+'.json'),JSON.stringify({sourceSessionId:id,
        sessionId:'44444444-1111-4111-8111-111111111111',stage:'importing'})),
    })),{code:'session-active'});
    assert.equal(scans,2);assert.equal(f.seam.pending.size,0);assert.equal(f.seam.deleted(id),false);await stat(f.log);
  } finally {await f.close();}
});

test('a failed lifecycle release cannot strand another member or the in-memory pending fence',async()=>{
  const f=await fixture();const child='33333333-1111-4111-8111-111111111111';let parentReleased=false;
  f.storage.list = async () => [{header:{id}}, {header:{id:child,origin:'subagent',parentSession:id}}];
  try {
    await assert.rejects(f.seam.delete(id,hooks({
      acquireLifecycle:async node=>async()=>{if(node===child)throw Error('injected release');parentReleased=true;},
      protectTree:async()=>{throw Error('stop before disposal');},
    })),/injected release/);
    assert.equal(parentReleased,true);assert.equal(f.seam.pending.size,0);await stat(f.log);
  }finally{await f.close();}
});

test('cleanup failure after tombstone is retryable and never resurrects the session', async () => {
  const f = await fixture();
  let first = true;
  try {
    await assert.rejects(f.seam.delete(id, hooks({
      cleanup: async () => { if (first) { first = false; throw new Error('injected cleanup failure'); } },
    })));
    assert.equal(f.seam.deleted(id), true);
    await assert.rejects(stat(f.log), error => error.code === 'ENOENT');
    await assert.doesNotReject(f.seam.delete(id, hooks()));
    assert.equal(f.seam.deleted(id), true);
    await assert.rejects(stat(f.log), error => error.code === 'ENOENT');
  } finally { await f.close(); }
});

test('marker publication faults keep the log until a durable tombstone can be retried', async () => {
  for (const stage of ['marker-temp-synced', 'marker-linked', 'marker-durable', 'before-log-removal']) {
    let armed = true;
    const f = await fixture({ fault: point => {
      if (armed && point === stage) { armed = false; throw new Error(`injected ${stage}`); }
    } });
    try {
      await assert.rejects(f.seam.delete(id, hooks()), new RegExp(`injected ${stage}`));
      await assert.doesNotReject(stat(f.log), `${stage} must not remove the source log`);
      if (stage === 'marker-temp-synced') assert.equal(f.seam.deleted(id), false);
      else assert.equal(f.seam.deleted(id), true);
      await assert.doesNotReject(f.seam.delete(id, hooks()));
      assert.equal(f.seam.deleted(id), true);
      await assert.rejects(stat(f.log), error => error.code === 'ENOENT');
    } finally { await f.close(); }
  }
});

test('failure after log unlink retries cleanup from the durable marker', async () => {
  let armed = true;
  const f = await fixture({ fault(point) {
    if (armed && point === 'after-log-removal') { armed = false; throw new Error('injected after unlink'); }
  } });
  try {
    await assert.rejects(f.seam.delete(id, hooks()), /injected after unlink/);
    assert.equal(f.seam.deleted(id), true);
    await assert.rejects(stat(f.log), error => error.code === 'ENOENT');
    await assert.doesNotReject(f.seam.delete(id, hooks()));
    assert.equal(f.seam.deleted(id), true);
    await assert.rejects(stat(f.log), error => error.code === 'ENOENT');
  } finally { await f.close(); }
});

test('task writes and deletion share one mutation fence in both start orders', async () => {
  const f = await fixture();
  try {
    // Delete owns the mutation fence first. A task queued after the final task
    // inspection must observe the tombstone before it can commit.
    let enteredFinalInspect;
    const finalInspect = new Promise(resolve => { enteredFinalInspect = resolve; });
    let releaseDeleteInspect;
    const continueDelete = new Promise(resolve => { releaseDeleteInspect = resolve; });
    let inspections = 0;
    const deleting = f.seam.delete(id, hooks({ inspectTasks: async () => {
      inspections++;
      if (inspections === 2) { enteredFinalInspect(); await continueDelete; }
      return false;
    } }));
    await finalInspect;
    let committedAfterDelete = false;
    const queuedTask = f.seam.withMutation(async () => {
      f.seam.assertAdmit(id);
      committedAfterDelete = true;
    });
    const queuedTaskResult = assert.rejects(queuedTask, error => error.code === 'not-found');
    releaseDeleteInspect();
    await deleting;
    await queuedTaskResult;
    assert.equal(committedAfterDelete, false);
  } finally { await f.close(); }

  const g = await fixture();
  try {
    // Task owns the mutation fence first. Delete's final recheck must see the
    // committed task and refuse before writing a tombstone.
    let releaseTask;
    const taskGate = new Promise(resolve => { releaseTask = resolve; });
    let taskHasCommitted = false;
    let taskEntered;
    const taskReady = new Promise(resolve => { taskEntered = resolve; });
    const taskWrite = g.seam.withMutation(async () => {
      g.seam.assertAdmit(id);
      taskEntered();
      await taskGate;
      taskHasCommitted = true;
    });
    await taskReady;
    const deleting = g.seam.delete(id, hooks({ inspectTasks: async () => taskHasCommitted }));
    releaseTask();
    await taskWrite;
    await assert.rejects(deleting, error => error.code === 'session-related');
    assert.equal(g.seam.deleted(id), false);
    await assert.doesNotReject(stat(g.log));
  } finally { await g.close(); }
});
