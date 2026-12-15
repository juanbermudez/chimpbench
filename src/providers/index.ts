import type { ProviderConfig } from './config';
import type { DecisionProvider, ProviderId } from './types';
import { d1Provider, d1V12Provider } from './http';
import { replayProvider, type ReplayBundle } from './replay';

export function createProvider(
  id: ProviderId,
  config: ProviderConfig,
  options?: { replayBundle?: ReplayBundle; baseUrlPrefix?: string },
): DecisionProvider {
  if (id === 'd1-v12') return d1V12Provider(() => config['d1-v12'].baseUrl);
  if (id === 'replay') {
    const prefix = options?.baseUrlPrefix ?? '';
    return replayProvider(() => {
      const u = config.replay.bundleUrl;
      return /^https?:\/\/|^\//.test(u) ? u : `${prefix}${u}`;
    }, options?.replayBundle);
  }
  return d1Provider(() => config.d1.baseUrl, config.d1.probeTimeoutMs);
}
