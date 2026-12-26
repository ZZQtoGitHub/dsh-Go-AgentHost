import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RouteStore } from '../lib/agents/route-store.js';

const fixture = id => ({ id, channelId: 'shared', model: 'gpt-5', backendIds: ['acp:dsh'], policy: { maxLatency: 20 } });

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('persists routes atomically and reloads normalized metadata', async t => {
  const root = await directory(t);
  const first = new RouteStore(root);
  const saved = await first.save(fixture('main'));
  assert.equal(saved.version, 1);
  const raw = JSON.parse(await readFile(join(root, 'personal-routes.json'), 'utf8'));
  assert.equal(raw.version, 1);
  assert.deepEqual((await new RouteStore(root).list()).map(route => route.id), ['main']);
  assert.equal((await first.get('main')).model, 'gpt-5');
});

test('serializes concurrent updates and removes only the selected route', async t => {
  const root = await directory(t);
  const store = new RouteStore(root);
  const [a] = await Promise.all([store.save(fixture('a')), store.save(fixture('b'))]);
  assert.deepEqual((await store.list()).map(route => route.id).sort(), ['a', 'b']);
  assert.equal(await store.remove('a', a.updatedAt), true);
  await assert.rejects(store.remove('missing', a.updatedAt), { code: 'route-conflict' });
  assert.deepEqual((await store.list()).map(route => route.id), ['b']);
});

test('server versions survive clock rollback, deletion, restart and reuse of a route id', async t => {
  const root = await directory(t);
  const store = new RouteStore(root);
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const first = await store.save({ ...fixture('main'), updatedAt: Number.MAX_SAFE_INTEGER });
  const second = await store.save({ ...first, model: 'new' }, first.updatedAt);
  assert.equal(first.updatedAt, 100);
  assert.equal(second.updatedAt, 101);
  await store.remove('main', second.updatedAt);
  await assert.rejects(store.save(second, second.updatedAt), { code: 'route-conflict' });
  now = 50;
  const reopened = new RouteStore(root);
  const third = await reopened.save(fixture('main'), null);
  assert.equal(third.updatedAt, 102);
  await assert.rejects(reopened.remove('main', second.updatedAt), { code: 'route-conflict' });
  assert.deepEqual(await reopened.get('main'), third);
});

test('only one concurrent edit succeeds; stale edits, deletes and blind overwrites never touch disk', async t => {
  const root = await directory(t);
  const file = join(root, 'personal-routes.json');
  const store = new RouteStore(root);
  const first = await store.save(fixture('main'));
  const [winner, loser, read] = await Promise.allSettled([
    store.save({ ...first, model: 'desktop' }, first.updatedAt),
    store.save({ ...first, model: 'phone' }, first.updatedAt),
    store.get('main'),
  ]);
  assert.equal(winner.status, 'fulfilled');
  assert.equal(loser.reason.code, 'route-conflict');
  assert.deepEqual(read.value, winner.value);
  const snapshot = await readFile(file, 'utf8');
  await assert.rejects(store.save(first), { code: 'route-conflict' });
  await assert.rejects(store.save(first, null), { code: 'route-conflict' });
  await assert.rejects(store.remove('main', first.updatedAt), { code: 'route-conflict' });
  for (const invalid of [undefined, null, -1, '1', false, 1.1, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(store.remove('main', invalid), { code: 'bad-request' });
  }
  assert.equal(await readFile(file, 'utf8'), snapshot);
  assert.deepEqual(await readdir(root), ['personal-routes.json']);
  assert.equal((await store.save({ ...first, model: 'reviewed' }, read.value.updatedAt)).model, 'reviewed');
});

test('legacy v1 routes remain readable and gain a high-water mark only on a write', async t => {
  const root = await directory(t);
  const file = join(root, 'personal-routes.json');
  const legacy = JSON.stringify({ version: 1, routes: [{ ...fixture('main'), version: 1, updatedAt: 100 }] });
  await writeFile(file, legacy);
  const store = new RouteStore(root);
  assert.equal((await store.get('main')).updatedAt, 100);
  assert.equal(await readFile(file, 'utf8'), legacy);
  await store.remove('main', 100);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).lastUpdatedAt, 100);
});

test('invalid or ambiguous file contents fail closed without echoing data or replacing the store', async t => {
  const root = await directory(t);
  const file = join(root, 'personal-routes.json');
  const store = new RouteStore(root);
  const route = { ...fixture('main'), updatedAt: 42 };
  for (const contents of [
    'invalid text from disk', JSON.stringify({ version: 99, routes: [] }),
    JSON.stringify({ version: 1, routes: [route, route] }),
    JSON.stringify({ version: 1, routes: [{ ...route, updatedAt: 2.5 }] }),
    JSON.stringify({ version: 1, routes: [], lastUpdatedAt: Number.MAX_SAFE_INTEGER + 1 }),
  ]) {
    await writeFile(file, contents);
    await assert.rejects(store.list(), { code: 'route-store-failed', message: 'could not read personal routes' });
    await assert.rejects(store.save(fixture('other')), { code: 'route-store-failed' });
    assert.equal(await readFile(file, 'utf8'), contents);
  }
});
