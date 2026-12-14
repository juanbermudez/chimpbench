import { R15_PACKET_VERSION } from '../kernel/resource-contract';
import type { DecisionContext } from '../types';
import { PROVIDERS, type HttpProviderId, ProviderError, type DecisionProvider, type ProviderAnswer, type AdapterIdentity, type ProviderStatus } from './types';

export function adapterIdentity(value: unknown): AdapterIdentity | undefined {
  if (typeof value !== 'object' || value === null || !('adapter' in value) || !('sha256' in value) || !('packetVersion' in value)) return undefined;
  // stage R15's adapters and stage R16's (the same packet identity; docs/staging/r16-prereg.md §14), as scripts/lib/r15-training.ts ADAPTER_NAME
  if (typeof value.adapter !== 'string' || !/^(r15-resources|r16-zero|r16-agg)-s(7|11)$/.test(value.adapter) || typeof value.sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(value.sha256) || value.packetVersion !== R15_PACKET_VERSION) return undefined;
  return { adapter: value.adapter, sha256: value.sha256, packetVersion: value.packetVersion };
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function httpProvider(id: HttpProviderId, base: () => string): DecisionProvider {
  async function request(route: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const response = await fetch(`${base()}${route}`, { ...init, redirect: id === 'endor' || id === 'd1-v12' ? 'error' : 'follow', signal: init?.signal ?? AbortSignal.timeout(10000) });
    const body: unknown = await response.json().catch(() => null);
    if (!object(body)) throw new ProviderError('Invalid provider response', response.status);
    if (!response.ok) throw new ProviderError(typeof body.error === 'string' ? body.error : `Provider returned ${response.status}`, response.status,
      typeof body.phase === 'string' ? body.phase : undefined);
    return body;
  }
  return {
    id, label: PROVIDERS.find(p => p.id === id)!.label,
    async status(): Promise<ProviderStatus> {
      const b = await request('/status');
      const device = object(b.identity) && typeof b.identity.device === 'string' ? b.identity.device : '';
      return { ready: b.ready === true, phase: typeof b.phase === 'string' ? b.phase : 'failed',
        error: typeof b.error === 'string' ? b.error : '', model: typeof b.model === 'string' ? b.model : '',
        device: typeof b.device === 'string' ? b.device : device, identity: adapterIdentity(b.identity), ...(b.dry === true ? { dry: true } : {}) };
    },
    async start() { await request('/start', { method: 'POST' }); },
    async decide(context: DecisionContext, signal: AbortSignal): Promise<ProviderAnswer> {
      return request('/decide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(context), signal });
    },
    async decidePayload(payload: unknown, signal: AbortSignal): Promise<ProviderAnswer> {
      return request('/decide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal });
    },
    async reset(payload: { worldSeed: number; generation: number; ladybugSessionId?: string }): Promise<void> {
      await request('/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    },
  };
}
