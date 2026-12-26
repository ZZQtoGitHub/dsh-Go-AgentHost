// Non-secret personal routing records. Credentials stay in the existing channel stores.
import { AgentError } from './errors.js';

export const ROUTE_VERSION = 1;
const REASONS = new Set(['missing-key', 'unknown-channel', 'channel-inspection-failed', 'model-unavailable', 'gateway-unavailable', 'backend-unavailable', 'channel-unfit']);

function label(value, name, max) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required`);
  if (value.length > max || /[\0-\x1f\x7f]/.test(value)) throw new TypeError(`${name} is invalid`);
  return value.trim();
}

export const routeLabels = (value, name, max = 128) => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) {
    throw new TypeError(`${name} must be an array of up to 64 strings`);
  }
  return [...new Set(Array.from(value, item => label(item, name, max)))];
};

export const routeId = value => label(value, 'routeId', 256);

/** Whitelist editable fields only. Request IDs, timestamps and credentials do not belong here. */
export function routeFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('route must be an object');
  const { policy = {} } = input;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw new TypeError('route.policy must be an object');
  const limits = {};
  if (policy.fallback !== undefined) limits.fallback = label(policy.fallback, 'policy.fallback', 256);
  for (const name of ['maxCost', 'maxLatency', 'contextWindow']) {
    const value = policy[name];
    if (value === undefined) continue;
    if (!Number.isFinite(value) || value < 0 || (name === 'contextWindow' && (!Number.isSafeInteger(value) || value === 0))) {
      throw new TypeError(`policy.${name} is invalid`);
    }
    limits[name] = value;
  }
  return {
    id: routeId(input.id),
    backendIds: routeLabels(input.backendIds, 'route.backendIds'),
    channelId: label(input.channelId, 'route.channelId', 128),
    model: label(input.model, 'route.model', 256),
    capabilities: routeLabels(input.capabilities, 'route.capabilities'),
    policy: limits,
  };
}

export function normalizeRoute(input, now = Date.now()) {
  return Object.freeze({ version: ROUTE_VERSION, ...routeFields(input), updatedAt: Number.isFinite(input.updatedAt) ? input.updatedAt : now });
}

const fail = (reason, message) => {
  if (!REASONS.has(reason)) throw new Error(`unknown route failure: ${reason}`);
  throw new AgentError(reason, message);
};

/** Resolve a route against current non-secret channel metadata. */
export function resolveRoute(routeInput, context = {}) {
  const route = normalizeRoute(routeInput);
  if (!context) fail('channel-inspection-failed', 'could not inspect the route channel');
  const { channels = [], backendIds, gatewayAvailable = true } = context;
  const channel = channels.find(item => item?.id === route.channelId);
  if (!channel) fail('unknown-channel', 'the route channel is unavailable');
  if (channel.failed) fail('channel-inspection-failed', 'could not inspect the route channel');
  if (channel.transport === 'gateway' && !gatewayAvailable) fail('gateway-unavailable', 'the route gateway is not running');
  if (channel.available === false) fail('missing-key', 'the route channel has no available credential');
  const models = new Set((channel.models ?? []).filter(item => typeof item === 'string'));
  if (!models.has(route.model)) fail('model-unavailable', 'the route model is not offered by this channel');
  const registry = backendIds ?? channel.fits ?? [];
  const registered = route.backendIds.length ? route.backendIds.filter(id => registry.includes(id)) : registry;
  if (!registered.length) fail('backend-unavailable', 'no route backend is registered');
  // Keep the user's ordering and never broaden an explicit list. This is a
  // list of eligible targets, not an instruction to automatically choose one.
  const availableBackends = registered.filter(id => channel.fits?.includes(id));
  if (!availableBackends.length) fail('channel-unfit', 'no eligible backend can use this channel configuration');
  const metadata = { id: channel.id, transport: channel.transport ?? 'direct', models: [...models], available: channel.available };
  return { route, channel: metadata, backendIds: availableBackends };
}
