// The installed runner and the official SSH launcher both end up in `serve`.
// Keep their v1 command surface unchanged. Explicit extensions are separate.
const features = { A: 'personalRoutes', B: 'routePlanning', C: 'workRecovery' };

export function personalOptions(command, { personal, data, host }) {
  if (personal === undefined) return command === 'serve' ? { appFeatures: 'ABC' } : undefined;
  if (command !== 'serve') throw new Error('--personal requires serve');
  if (personal === 'off') return {};
  if (!data || (host !== undefined && !['127.0.0.1', '::1'].includes(host))) {
    throw new Error('--personal requires an explicit --data directory and a loopback listener');
  }
  if (!/^[ABC]{1,3}$/.test(personal) || new Set(personal).size !== personal.length) {
    throw new Error('--personal expects off or distinct uppercase letters A through C');
  }
  return { appFeatures: personal, ...Object.fromEntries([...personal].map(letter => [features[letter], true])) };
}
