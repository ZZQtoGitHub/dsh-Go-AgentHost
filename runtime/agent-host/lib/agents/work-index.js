// Explicit bookmarks, not a transcript or a queue. A single Host owns this small
// file. Compare + replace are synchronous, just as for the channel registry.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { writeJson } from './api-keys.js';
import { AgentError } from './errors.js';

const MAX_WORK = 256;
const id = (s, max) => typeof s === 'string' && s.length <= max && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/.test(s);
export const workId = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
export const workKey = row => `${row.backendId}/${row.sessionId}`;
export const workProject = cwd => typeof cwd === 'string' && isAbsolute(cwd) && !cwd.includes('\0')
  ? createHash('sha256').update(cwd).digest('hex') : null;
export const workConflict = () => new AgentError('work-conflict', 'the work changed; check it again before continuing');
const storeFailed = () => new AgentError('work-store-failed', 'could not read or update the work index');

// Stock clients do not have a bookmark action. Keep a separate, bounded set
// of equality checks, not a second browsable history. Never infer a path from
// it or promote a recent item into an explicitly tracked work item.
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const recentFailed = () => new AgentError('recent-work-unavailable', 'Cannot verify recent sessions. Check the local recent-work index before resuming.');
export class RecentWork {
  #file;
  constructor(dataRoot) { this.#file = join(dataRoot, 'recent-work.json'); }

  #read() {
    try {
      if (statSync(this.#file).size > 128 * 1024) throw recentFailed();
      const data = JSON.parse(readFileSync(this.#file, 'utf8'));
      const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
      if (data?.version !== 1 || !Array.isArray(data.entries) || data.entries.length > MAX_WORK) throw recentFailed();
      const rows = new Map();
      for (const { key, project, binding } of data.entries) {
        if (!hash(key) || !hash(project) || !hash(binding) || rows.has(key)) throw recentFailed();
        rows.set(key, { key, project, binding });
      }
      return rows;
    } catch (error) {
      if (error.code === 'ENOENT') return new Map();
      throw recentFailed();
    }
  }

  match(backendId, { sessionId, cwd }, channel) {
    const row = this.#read().get(fingerprint([backendId, sessionId]));
    if (!row) return undefined;
    if (channel === 'unknown' || row.binding !== fingerprint(channel)) {
      throw new AgentError('channel-changed', 'Restore the previous model channel before resuming, or start a new session.');
    }
    if (cwd !== undefined && row.project !== workProject(cwd)) throw workConflict();
    return { backendId, sessionId, project: row.project, channel };
  }

  remember({ backendId, session, workChannel }) {
    const project = workProject(session.cwd);
    if (!project || workChannel === 'unknown' || workChannel === undefined) return;
    const key = fingerprint([backendId, session.ref.sessionId]);
    const rows = this.#read();
    rows.delete(key);
    rows.set(key, { key, project, binding: fingerprint(workChannel) });
    try { writeJson(this.#file, { version: 1, entries: [...rows.values()].slice(-MAX_WORK) }); }
    catch { throw recentFailed(); }
  }
}

// No labels, paths, models, endpoints, keys, arbitrary notes or event bodies.
// `null` means no Host-managed channel; 'unknown' must never mean unbound.
export function workBinding(value) {
  if (value === null || value === 'unknown') return value;
  if (!id(value?.id, 128) || !['direct', 'gateway'].includes(value.transport)
      || !['shared', 'native'].includes(value.source)) return 'unknown';
  return { id: value.id, transport: value.transport, source: value.source };
}

function record(raw) {
  const { workId: uuid, backendId, sessionId, project, channel, lastActive } = raw;
  const binding = workBinding(channel);
  if (!workId(uuid) || !id(backendId, 128) || !id(sessionId, 512) || typeof project !== 'string'
      || !/^[a-f0-9]{64}$/.test(project) || !Number.isSafeInteger(lastActive) || lastActive < 0
      || (binding === 'unknown' && channel !== 'unknown')) throw storeFailed();
  return { workId: uuid, backendId, sessionId, project, channel: binding, lastActive };
}

export class WorkIndex {
  #file;
  constructor(dataRoot) { this.#file = join(dataRoot, 'work-index.json'); }

  list() {
    try {
      if (statSync(this.#file).size > 1024 * 1024) throw storeFailed();
      const data = JSON.parse(readFileSync(this.#file, 'utf8'));
      if (data?.version !== 1 || !Array.isArray(data.work) || data.work.length > MAX_WORK) throw storeFailed();
      const rows = data.work.map(record);
      if (new Set(rows.map(r => r.workId)).size !== rows.length || new Set(rows.map(workKey)).size !== rows.length) throw storeFailed();
      return rows;
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw storeFailed();
    }
  }

  #save(work) {
    try { writeJson(this.#file, { version: 1, work }); }
    catch { throw storeFailed(); }
  }

  get(uuid) {
    const row = this.list().find(r => r.workId === uuid);
    if (!row) throw new AgentError('unknown-work', 'no such tracked work');
    return row;
  }

  track(live) {
    const { backendId, session, lastActive } = live;
    const sessionId = session.ref.sessionId, project = workProject(session.cwd);
    if (!id(backendId, 128) || !id(sessionId, 512) || !project) {
      throw new AgentError('work-unsupported', 'this session has no usable recovery reference');
    }
    const rows = this.list();
    const existing = rows.find(r => workKey(r) === live.key);
    if (existing) {
      if (existing.project !== project) throw workConflict();
      return existing; // Never replace an old binding with a new one on retry.
    }
    if (rows.length >= MAX_WORK) throw new AgentError('work-limit', 'remove a bookmark before tracking more work');
    const row = record({ workId: randomUUID(), backendId, sessionId, project, channel: live.workChannel, lastActive });
    this.#save([...rows, row]);
    return row;
  }

  checkpoint(live) {
    const rows = this.list(), row = rows.find(r => workKey(r) === live.key);
    if (!row || row.project !== workProject(live.session.cwd) || row.lastActive >= live.lastActive) return;
    row.lastActive = live.lastActive;
    this.#save(rows);
  }

  forget(uuid) {
    const rows = this.list(), row = rows.find(r => r.workId === uuid);
    if (!row) throw new AgentError('unknown-work', 'no such tracked work');
    this.#save(rows.filter(r => r !== row));
    return row;
  }
}
