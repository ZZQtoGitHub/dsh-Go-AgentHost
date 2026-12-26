// Bookmarks and short-lived decisions, never pending input. There is one
// decision per work across all transports. A newer check supersedes an old one.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AgentError } from './errors.js';
import { WorkIndex, workBinding, workConflict, workId, workKey, workProject } from './work-index.js';

const REVIEW_MS = 60_000;
const bad = () => new AgentError('bad-request', 'invalid work recovery request');
const blocked = reason => ({ action: null, reason });
const sameProject = (row, session) => row.project === workProject(session.cwd);

// A summary is evidence that a resume can be *attempted*, not that the
// backend will honour it. Never use the cached picker, preview or title.
async function historyOf(row, backend, cwd) {
  if (!backend) return blocked('backend-unavailable');
  try {
    const catalog = backend.catalog;
    let ref;
    if (typeof backend.open !== 'function') return blocked('recovery-unsupported');
    if (typeof catalog?.info === 'function') {
      ref = await catalog.info(row.sessionId, cwd);
    } else if (row.backendId === 'acp:dsh') {
      // DSH exposes session/list after detection, but not catalog.info.
      if (typeof catalog?.list !== 'function') return blocked('catalog-unavailable');
      const matches = (await catalog.list({ allProjects: true })).filter(r => r.id === row.sessionId);
      if (matches.length > 1) return blocked('history-ambiguous');
      ref = matches[0];
    } else return blocked('recovery-unsupported');
    if (!ref) return blocked('history-not-found');
    if (ref.id !== row.sessionId || (ref.backendId !== undefined && ref.backendId !== row.backendId)
        || !sameProject(row, ref) || ref.kind?.kind === 'subagent') return blocked('history-mismatch');
    if (!Number.isFinite(ref.updatedAt) || ref.updatedAt <= 0) return blocked('history-unverified');
    return { action: 'resume', cwd: ref.cwd, updatedAt: ref.updatedAt, createdAt: ref.createdAt ?? null };
  } catch { return blocked('catalog-unavailable'); }
}

// An ordinary v1 resume is already a request to wake this exact session, not
// a work-recover confirmation. Do not create or consume a bookmark decision.
export async function clientRecovery(row, target, backend, { binding, query }) {
  const assertCurrent = () => {
    if (!isDeepStrictEqual(binding(), row.channel)) throw workConflict();
  };
  const lookup = () => query(() => historyOf(row, backend, target.cwd));
  // ACP discovery isn't guaranteed to have run. With the app's saved cwd
  // already matched, avoid launching a separate ACP helper to list all work.
  const byReference = row.backendId === 'acp:dsh' && target.cwd !== undefined;
  const history = byReference ? { cwd: target.cwd } : await lookup();
  if (history.action === null) throw new AgentError(history.reason, 'Could not verify the saved session. Refresh history and check its folder.');
  assertCurrent();
  return {
    channel: row.channel, cwd: history.cwd, assertCurrent,
    async verify() {
      if (!byReference && !isDeepStrictEqual(await lookup(), history)) throw workConflict();
      assertCurrent();
    },
  };
}

export class WorkRecovery {
  #index;
  #host;
  #checks = new Map();
  #watched = new Set();

  constructor(dataRoot, host) {
    this.#index = new WorkIndex(dataRoot);
    this.#host = host;
  }

  binding(backendId) {
    try { return workBinding(this.#host.binding(backendId)); }
    catch { return 'unknown'; }
  }

  #describe(row) {
    const { workId, backendId, sessionId, channel, lastActive } = row;
    const live = this.#host.live(workKey(row));
    const state = !live ? 'offline' : sameProject(row, live.session) ? 'live' : 'conflict';
    return { workId, backendId, sessionId, channel, state, lastActive: state === 'live' ? live.lastActive : lastActive };
  }

  list() {
    this.#host.assertOpen();
    const rows = this.#index.list().map(row => this.#describe(row));
    this.#watched = new Set(rows.map(workKey));
    return rows.sort((a, b) => b.lastActive - a.lastActive);
  }

  track(key, instanceId) {
    this.#host.assertOpen();
    const live = this.#host.live(key);
    if (!live || live.instanceId !== instanceId) throw workConflict();
    const row = this.#index.track(live);
    this.#watched.add(key);
    return this.#describe(row);
  }

  forget(uuid) {
    this.#host.assertOpen();
    const row = this.#index.forget(uuid);
    const check = this.#checks.get(uuid);
    if (check) this.#finish(check);
    this.#watched.delete(workKey(row));
    return { removed: true };
  }

  ended(live) {
    if (!this.#watched.has(live.key)) return;
    // Invalidate even a resume check during an ordinary open -> close cycle.
    for (const check of this.#checks.values()) if (check.key === live.key) this.#finish(check);
    try { this.#index.checkpoint(live); }
    catch { this.#host.warn(); } // Never interrupt normal session teardown.
  }

  #current(check) {
    this.#host.assertOpen();
    const { row } = check;
    if (this.#checks.get(row.workId) !== check || this.#host.now() >= check.until
        || !isDeepStrictEqual(row, this.#index.get(row.workId))) throw workConflict();
  }

  #finish(check) {
    clearTimeout(check.expire);
    if (this.#checks.get(check.row.workId) === check) this.#checks.delete(check.row.workId);
  }

  dispose() {
    for (const check of this.#checks.values()) this.#finish(check);
  }

  async check(uuid) {
    this.#host.assertOpen();
    const previous = this.#checks.get(uuid);
    if (previous && (previous.used || !previous.id)) throw new AgentError('work-busy', 'recovery is still in progress');
    if (previous) this.#finish(previous);
    const row = this.#index.get(uuid), key = workKey(row);
    this.#watched.add(key);
    const check = { key, row, until: this.#host.now() + REVIEW_MS };
    this.#checks.set(uuid, check);
    try {
      const item = this.#describe(row);
      if (item.state === 'conflict') return { ...item, ...blocked('history-mismatch') };
      const live = this.#host.live(key);
      if (live) {
        if (!isDeepStrictEqual(live.workChannel, row.channel)) {
          return { ...item, ...blocked('channel-changed'), currentChannel: live.workChannel };
        }
        check.action = 'attach';
        check.instanceId = live.instanceId;
      } else {
        const currentChannel = this.binding(row.backendId);
        if (row.channel === 'unknown' || currentChannel === 'unknown') return { ...item, ...blocked('channel-unverified') };
        if (!isDeepStrictEqual(currentChannel, row.channel)) return { ...item, ...blocked('channel-changed'), currentChannel };
        const backend = await this.#host.backend(row.backendId);
        this.#current(check);
        const history = await this.#host.query(() => historyOf(row, backend));
        this.#current(check);
        if (this.#host.live(key) || !isDeepStrictEqual(currentChannel, this.binding(row.backendId))) throw workConflict();
        if (history.action === null) return { ...item, ...history };
        check.history = history;
        check.action = 'resume';
        item.historyUpdatedAt = history.updatedAt;
      }
      check.id = randomUUID();
      check.until = this.#host.now() + REVIEW_MS;
      check.expire = setTimeout(() => this.#finish(check), REVIEW_MS).unref();
      return { ...item, action: check.action, checkId: check.id, validForMs: REVIEW_MS };
    } finally {
      if (!check.id) this.#finish(check);
    }
  }

  async recover(uuid, checkId, action) {
    const check = this.#checks.get(uuid);
    if (!check || !check.id || check.id !== checkId || check.used || check.action !== action) throw workConflict();
    check.used = true; // Consume before the first await, including failed attempts.
    try {
      this.#current(check);
      const { key, row, history } = check;
      if (action === 'attach') {
        if (this.#host.live(key)?.instanceId !== check.instanceId) throw workConflict();
        return { key, instanceId: check.instanceId };
      }
      const assertCurrent = () => {
        this.#current(check);
        if (this.#host.live(key) || !isDeepStrictEqual(this.binding(row.backendId), row.channel)) throw workConflict();
      };
      assertCurrent();
      const verify = async backend => {
        const fresh = await this.#host.query(() => historyOf(row, backend));
        if (!isDeepStrictEqual(fresh, history)) throw workConflict();
        assertCurrent();
      };
      const target = { kind: 'resume', sessionId: row.sessionId, cwd: history.cwd };
      return await this.#host.resume(row.backendId, target, { verify, assertCurrent, channel: row.channel });
    } finally { this.#finish(check); }
  }
}

// Only the actual, confirmed attachment returns the normal v1 session snapshot.
export function workCommands(hub, attach) {
  const work = hub.workRecovery;
  function fields(message, names) {
    if (!message || Object.keys(message).some(k => !['op', 'id', ...names].includes(k))
        || (names.includes('workId') && !workId(message.workId))) throw bad();
  }
  return {
    'work-list'(message = {}) {
      fields(message, []);
      return work.list();
    },
    'work-track'(message) {
      fields(message, ['key', 'instanceId']);
      if (typeof message.key !== 'string' || !message.key || message.key.length > 1024 || !workId(message.instanceId)) throw bad();
      return work.track(message.key, message.instanceId);
    },
    'work-forget'(message) {
      fields(message, ['workId', 'confirm']);
      if (message.confirm !== true) throw bad();
      return work.forget(message.workId);
    },
    'work-check'(message) {
      fields(message, ['workId']);
      return work.check(message.workId);
    },
    async 'work-recover'(message) {
      fields(message, ['workId', 'checkId', 'action', 'confirm', 'feed']);
      if (!workId(message.checkId) || !['attach', 'resume'].includes(message.action) || message.confirm !== true
          || (message.feed !== undefined && typeof message.feed !== 'boolean')) throw bad();
      const { key, instanceId } = await work.recover(message.workId, message.checkId, message.action);
      try { return await (message.feed === true ? hub.view(key, instanceId) : attach(key, instanceId)); }
      catch (error) {
        if (error instanceof AgentError && ['not-live', 'work-conflict', 'attachment-cancelled'].includes(error.code)) throw workConflict();
        throw new AgentError('attachment-failed', 'could not attach; check for a live session before retrying');
      }
    },
  };
}
