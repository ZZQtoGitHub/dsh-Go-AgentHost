// DSH's ACP app selects a provider explicitly; generic OPENAI_* env is not enough.
// Keep the managed route in an invocation overlay, not the person's profile.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from './api-keys.js';
import { AgentError } from './errors.js';

export const DSH_CHANNEL_PROVIDER = 'dsh-go-shared-channel';
export const DSH_CHANNEL_KEY_ENV = 'DSH_GO_ACP_DSH_CHANNEL_TOKEN';
const APIS = {
  responses: 'openai-responses',
  openai: 'openai-completions',
  anthropic: 'anthropic-messages',
  gemini: 'google-generative-ai',
};
const DEFAULTS = {
  responses: 'https://api.openai.com/v1',
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
};

// Claude's optional context tag is not part of the upstream model id.
const modelId = value => value?.replace(/\[[^\]]*\]$/, '');
export const dshChannelModel = channel => modelId(channel.modelSlots?.default || channel.models?.[0]);

// Keep preflight and launch on the same protocol priority. Do not fall through to
// a different endpoint when the chosen one needs an unsupported auth header.
const directProtocol = channel => Object.keys(APIS).find(each => channel.endpoints?.[each] !== undefined);
export function dshChannelProtocol(channel) {
  if (channel.transport === 'gateway') return 'openai';
  const protocol = directProtocol(channel);
  const naturalAuth = protocol === 'anthropic' ? 'x-api-key' : protocol === 'gemini' ? 'x-goog-api-key' : 'bearer';
  if (channel.authHeader && channel.authHeader !== 'auto' && channel.authHeader !== naturalAuth) return undefined;
  return protocol;
}

export function dshChannelOverlay(channel, gatewayEndpoint, retainedModels = []) {
  const model = dshChannelModel(channel);
  if (!model) throw new AgentError('channel-model-required', 'DSH ACP needs a default model on its shared channel');
  const gateway = channel.transport === 'gateway';
  if (gateway && !gatewayEndpoint) throw new AgentError('gateway-unavailable', 'the DSH ACP channel gateway is not running');
  const protocol = dshChannelProtocol(channel);
  if (!protocol) {
    if (!directProtocol(channel)) throw new AgentError('channel-unfit', 'DSH ACP cannot use this channel protocol');
    throw new AgentError('channel-unfit', 'use the shared gateway for this channel\'s nonstandard authentication header');
  }
  let baseURL = gateway ? gatewayEndpoint.v1Url : (channel.endpoints[protocol] || DEFAULTS[protocol]);
  if (protocol === 'anthropic') baseURL = baseURL.replace(/\/v1\/?$/, '');
  if (protocol === 'gemini' && !/\/v1(?:beta)?\/?$/.test(baseURL)) baseURL = `${baseURL.replace(/\/$/, '')}/v1beta`;
  const currentModels = [...new Set([model, ...(channel.models ?? []).map(modelId)])];
  const models = [...new Set([...retainedModels, ...currentModels])];
  const profile = {
    provider: DSH_CHANNEL_PROVIDER,
    displayName: channel.name,
    api: APIS[protocol],
    baseURL,
    apiKeyEnv: DSH_CHANNEL_KEY_ENV,
    models: models.map(id => ({ id })),
    ...(!gateway && channel.headers && Object.keys(channel.headers).length ? { headers: channel.headers } : {}),
  };
  return [
    { insert: [{ id: 'dsh-go-acp-shared-channel', name: '@deepseek-ai/dsh-llm-pi-ai/provider', config: profile }] },
    { id: 'acp', config: { provider: DSH_CHANNEL_PROVIDER, model } },
  ];
}

export function prepareDshChannel({ directory, channel, key, gatewayEndpoint }) {
  let retainedModels = [];
  try {
    retainedModels = readdirSync(directory)
      .filter(name => /^route-[0-9a-f]{16}\.json$/.test(name))
      .flatMap(name => {
        try {
          const overlay = JSON.parse(readFileSync(join(directory, name), 'utf8'));
          const provider = overlay.find(entry => entry.insert)
            ?.insert.find(entry => entry.id === 'dsh-go-acp-shared-channel')?.config;
          return provider?.provider === DSH_CHANNEL_PROVIDER
            ? provider.models.map(each => each.id)
            : [];
        } catch { return []; }
      });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const overlay = dshChannelOverlay(channel, gatewayEndpoint, retainedModels);
  const profile = overlay[0].insert[0].config;
  const effectiveKey = channel.transport === 'gateway' ? gatewayEndpoint.token : key;
  if (!effectiveKey) throw new AgentError('missing-key', 'the DSH ACP shared channel has no available credential');
  // Content-addressed overlays keep a later channel edit from changing a pending spawn's config.
  const hash = createHash('sha256').update(JSON.stringify(overlay)).digest('hex').slice(0, 16);
  const patchFile = join(directory, `route-${hash}.json`);
  if (!existsSync(patchFile)) writeJson(patchFile, overlay);
  return {
    patchFile,
    provider: DSH_CHANNEL_PROVIDER,
    model: dshChannelModel(channel),
    // Old model IDs stay resolvable so DSH can load a saved session first;
    // ensureDshChannelModel then switches it before the Host returns the session.
    models: [...new Set([dshChannelModel(channel), ...(channel.models ?? []).map(modelId)])],
    headers: profile.headers,
    env: { ...channel.extraEnv, [DSH_CHANNEL_KEY_ENV]: effectiveKey },
  };
}

// Persisted ACP sessions retain their old model, including the official default.
// Reconcile only when the saved choice is outside this managed channel.
export async function ensureDshChannelModel(session, route) {
  const models = session.capabilities.models;
  const allowed = new Set(route.models.map(model => JSON.stringify([route.provider, model])));
  if (models && allowed.has(models.current().model)) return;
  const selected = JSON.stringify([route.provider, route.model]);
  if (!models || !(await models.list()).some(each => each.id === selected)) {
    throw new AgentError('channel-model-unavailable', 'the DSH ACP session did not offer its bound shared-channel model');
  }
  const result = await models.set({ model: selected });
  if (result.kind !== 'switched' || models.current().model !== selected) {
    throw new AgentError('channel-model-unavailable', 'the DSH ACP session refused its bound shared-channel model');
  }
}

/** Peer defaults are applied after backend.open; do not let them replace a bound channel. */
export function peerSetupDefaults(defaults, channelBound) {
  if (!channelBound || !defaults || !Object.hasOwn(defaults, 'model')) return defaults;
  const { model: _model, ...rest } = defaults;
  return rest;
}
