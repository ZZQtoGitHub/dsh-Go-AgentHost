// Durable personal routes contain metadata only; credentials remain in channel stores.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AgentError } from './errors.js';
import { normalizeRoute } from './route-model.js';

const FILE_VERSION = 1;
const validTime = value => Number.isSafeInteger(value) && value >= 0;

function checkVersion(current, expectedUpdatedAt, allowCreate) {
  if (!validTime(expectedUpdatedAt) && !(allowCreate && expectedUpdatedAt === null)) {
    throw new AgentError('bad-request', 'expectedUpdatedAt must identify the version being edited');
  }
  if ((current?.updatedAt ?? null) !== expectedUpdatedAt) {
    throw new AgentError('route-conflict', 'the route changed; reload routes and review before retrying');
  }
}

// The Host owns one store per data directory. All clients share its queue.
export class RouteStore {
  #file;
  #pending = Promise.resolve();

  constructor(dataRoot) {
    this.#file = join(dataRoot, 'personal-routes.json');
  }

  get pending() { return this.#pending; }

  #enqueue(operation) {
    const result = this.#pending.then(() => this.#load()).then(operation);
    this.#pending = result.catch(() => {});
    return result;
  }

  async #load() {
    try {
      const parsed = JSON.parse(await readFile(this.#file, 'utf8'));
      if (parsed?.version !== FILE_VERSION || !Array.isArray(parsed.routes)) throw new Error();
      // Older v1 stores have no high-water mark. Derive it without writing on a read.
      let lastUpdatedAt = parsed.lastUpdatedAt === undefined ? 0 : parsed.lastUpdatedAt;
      if (!validTime(lastUpdatedAt)) throw new Error();
      const ids = new Set();
      const routes = parsed.routes.map(raw => {
        if (!validTime(raw?.updatedAt) || (raw.version !== undefined && raw.version !== FILE_VERSION)) throw new Error();
        const route = normalizeRoute(raw);
        if (ids.has(route.id)) throw new Error();
        ids.add(route.id);
        lastUpdatedAt = Math.max(lastUpdatedAt, route.updatedAt);
        return route;
      });
      return { routes, lastUpdatedAt };
    } catch (error) {
      if (error.code === 'ENOENT') return { routes: [], lastUpdatedAt: 0 };
      // JSON parse and filesystem errors can include record contents or local paths.
      throw new AgentError('route-store-failed', 'could not read personal routes');
    }
  }

  async #write(routes, lastUpdatedAt) {
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.#file), { recursive: true });
      const json = JSON.stringify({ version: FILE_VERSION, lastUpdatedAt, routes }, null, 2);
      await writeFile(temporary, `${json}\n`, { flag: 'wx', mode: 0o600 });
      await rename(temporary, this.#file);
    } catch (error) {
      if (error.code !== 'EEXIST') await rm(temporary, { force: true }).catch(() => {});
      throw new AgentError('route-store-failed', 'could not save personal routes');
    }
  }

  list(id) {
    return this.#enqueue(({ routes }) => structuredClone(id === undefined ? routes : routes.filter(route => route.id === id)));
  }

  async get(id) {
    return this.#enqueue(({ routes }) => structuredClone(routes.find(route => route.id === id) ?? null));
  }

  save(input, expectedUpdatedAt = null) {
    const requested = normalizeRoute(input);
    return this.#enqueue(async ({ routes, lastUpdatedAt }) => {
      const index = routes.findIndex(each => each.id === requested.id);
      checkVersion(routes[index], expectedUpdatedAt, true);
      // Only the Host chooses the next stamp. Never reuse one after delete/recreate,
      // even if the clock rolls back or the Host restarts with no routes left.
      const updatedAt = Math.max(Date.now(), lastUpdatedAt + 1);
      if (!validTime(updatedAt)) throw new AgentError('route-store-failed', 'route version limit reached');
      const route = { ...requested, updatedAt };
      if (index < 0) routes.push(route);
      else routes[index] = route;
      await this.#write(routes, updatedAt);
      return structuredClone(route);
    });
  }

  remove(id, expectedUpdatedAt) {
    return this.#enqueue(async ({ routes, lastUpdatedAt }) => {
      const index = routes.findIndex(route => route.id === id);
      checkVersion(routes[index], expectedUpdatedAt, false);
      routes.splice(index, 1);
      await this.#write(routes, lastUpdatedAt);
      return true;
    });
  }
}
