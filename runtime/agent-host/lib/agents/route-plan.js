// Read-only task recommendations. The caller supplies tags, never a prompt or a score.
import { AgentError } from './errors.js';
import { routeId, routeLabels } from './route-model.js';

const bad = message => new AgentError('bad-request', message);
function fields(value, allowed, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
    throw bad(`${name} must be an object with only supported fields`);
  }
}

function requiredLabels(input, name, max) {
  let labels;
  try { labels = routeLabels(input, name, max); }
  catch (error) { throw bad(error.message); }
  if (!labels.length) throw bad(`${name} must not be empty`);
  return labels;
}

// Reject unsupported constraints rather than silently ignoring a budget or preference.
function criteriaOf(input) {
  fields(input, ['capabilities', 'routeIds', 'minContextWindow'], 'criteria');
  const capabilities = requiredLabels(input.capabilities, 'capabilities');
  const routeIds = input.routeIds === undefined ? undefined : requiredLabels(input.routeIds, 'routeIds', 256);
  const { minContextWindow } = input;
  if (minContextWindow !== undefined && (!Number.isSafeInteger(minContextWindow) || minContextWindow < 1)) {
    throw bad('minContextWindow must be a positive integer');
  }
  return { capabilities, routeIds, minContextWindow };
}

function selectionOf(input) {
  fields(input, ['routeId', 'backendId', 'expectedUpdatedAt', 'transport'], 'selection');
  const { expectedUpdatedAt, transport } = input;
  if (!Number.isSafeInteger(expectedUpdatedAt) || expectedUpdatedAt < 0) throw bad('selection needs a route version');
  if (transport !== 'direct' && transport !== 'gateway') throw bad('selection needs the reviewed transport');
  let id;
  try { id = routeId(input.routeId); } catch (error) { throw bad(error.message); }
  const [backendId] = requiredLabels([input.backendId], 'backendId');
  return { routeId: id, backendId, expectedUpdatedAt, transport };
}

function mismatch(route, { capabilities, minContextWindow }) {
  if (!route) return 'unknown-route';
  if (!capabilities.every(tag => route.capabilities.includes(tag))) return 'capability-mismatch';
  if (minContextWindow !== undefined) {
    const declared = route.policy.contextWindow;
    if (declared === undefined) return 'context-unknown';
    if (declared < minContextWindow) return 'context-insufficient';
  }
}

// The projected fields are intentionally smaller than the route or channel records.
function summary(route, transport) {
  return { routeId: route.id, updatedAt: route.updatedAt, channelId: route.channelId, model: route.model,
    transport, contextWindow: route.policy.contextWindow ?? null };
}

export async function planRoutes(store, input, resolverFor) {
  const criteria = criteriaOf(input);
  const routes = await store.list();
  const byId = new Map(routes.map(route => [route.id, route]));
  const rows = [];
  for (const id of criteria.routeIds ?? byId.keys()) {
    const route = byId.get(id);
    const reason = mismatch(route, criteria);
    // Without an explicit list, unrelated uses aren't part of this task at all.
    if (!criteria.routeIds && reason === 'capability-mismatch') continue;
    rows.push({ id, route, reason });
  }
  // One channel snapshot, limited to routes passing the user's own filters.
  const matching = rows.filter(row => !row.reason).map(row => row.route);
  const resolve = matching.length ? await resolverFor(matching) : null;
  const candidates = [], excluded = [];
  for (const { id, route, reason } of rows) {
    if (reason) { excluded.push({ routeId: id, reason }); continue; }
    try {
      const { channel, backendIds } = resolve(route);
      candidates.push({ ...summary(route, channel.transport), backendIds });
    } catch (error) {
      if (!(error instanceof AgentError)) throw error;
      excluded.push({ routeId: id, reason: error.code });
    }
  }
  const first = candidates[0];
  const recommended = first ? { routeId: first.routeId, backendId: first.backendIds[0],
    expectedUpdatedAt: first.updatedAt, transport: first.transport } : null;
  return { order: criteria.routeIds ? 'requested' : 'stored', candidates, excluded, recommended };
}

function checkVersion(route, choice) {
  if (route?.updatedAt !== choice.expectedUpdatedAt) {
    throw new AgentError('route-conflict', 'the route changed; review a new plan');
  }
}

// This is another inspection, not an authorization to start or a lease on a channel.
export async function recheckRoute(store, input, selection, resolverFor) {
  const criteria = criteriaOf(input);
  const choice = selectionOf(selection);
  if (criteria.routeIds && !criteria.routeIds.includes(choice.routeId)) throw bad('selection is outside the requested routes');
  const route = await store.get(choice.routeId);
  checkVersion(route, choice);
  const reason = mismatch(route, criteria);
  if (reason) throw new AgentError(reason, 'the selected route does not meet the task criteria');
  if (route.backendIds.length && !route.backendIds.includes(choice.backendId)) {
    throw new AgentError('backend-not-allowed', 'the route does not include the selected backend');
  }
  const resolve = await resolverFor([route]);
  // Pin exactly the choice, even when another backend on this route still fits.
  const { channel } = resolve({ ...route, backendIds: [choice.backendId] });
  if (channel.transport !== choice.transport) throw new AgentError('transport-changed', 'the channel transport changed; review a new plan');
  // A concurrent writer may have committed while the registry was loading.
  checkVersion(await store.get(choice.routeId), choice);
  return { ...summary(route, channel.transport), backendId: choice.backendId };
}
