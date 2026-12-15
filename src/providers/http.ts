import { buildPacketV2, PACKET_V2_VERSION } from '../kernel/packet-v2';
import type { DecisionContext } from '../types';
import {
  ProviderError,
  type AdapterIdentity,
  type BatchProviderAnswer,
  type D1DecisionItem,
  type D1V12Reset,
  type DecisionProvider,
  type LadybugMemoryTelemetry,
  type ProviderAnswer,
  type ProviderStatus,
} from './types';

const VALID_MEMORY_MODES = new Set(['off', 'context', 'fusion']);

/**
 * Validates v11 D1 identity metadata returned by `training/v2/serve_d1.py` or a recorded replay bundle.
 */
export function adapterIdentity(value: unknown): AdapterIdentity | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (
    typeof v.model !== 'string' || !v.model.trim()
    || typeof v.adapter !== 'string' || !v.adapter.trim()
    || typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.sha256)
    || v.packetVersion !== PACKET_V2_VERSION
    || typeof v.memoryMode !== 'string' || !VALID_MEMORY_MODES.has(v.memoryMode)
    || typeof v.bioPlasticity !== 'boolean'
    || typeof v.device !== 'string' || !v.device.trim()
  ) {
    return undefined;
  }
  return {
    model: v.model,
    adapter: v.adapter,
    sha256: v.sha256,
    packetVersion: PACKET_V2_VERSION,
    memoryMode: v.memoryMode as AdapterIdentity['memoryMode'],
    bioPlasticity: v.bioPlasticity,
    device: v.device,
  };
}

function serializeItem(context: DecisionContext, item?: D1DecisionItem): Record<string, unknown> {
  if (item) {
    return {
      ...(item.reqId !== undefined ? { reqId: item.reqId } : {}),
      chimpId: item.chimpId,
      tick: item.tick,
      timeH: item.timeH,
      stage: item.stage,
      numOptions: item.numOptions,
      packet: item.packet,
      ...(item.bioMeta ? { bioMeta: item.bioMeta } : {}),
    };
  }
  const packet = buildPacketV2(context);
  return {
    chimpId: context.chimpId,
    tick: Math.round(context.time * 240),
    timeH: context.time,
    stage: context.resourceChoice ?? 'kind',
    numOptions: context.candidates.length,
    packet,
  };
}

/** Local HTTP decision provider for `training/v2/serve_d1.py` (d1-Omni-2B + LadybugDB v11). */
export function d1Provider(base: () => string, probeTimeoutMs = 1500): DecisionProvider {
  async function request(route: string, init?: RequestInit, timeoutMs = 15000): Promise<Record<string, unknown>> {
    const response = await fetch(`${base()}${route}`, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
    });
    let body: Record<string, unknown> = {};
    try {
      body = await response.json() as Record<string, unknown>;
    } catch {
      if (!response.ok) throw new ProviderError(`Local D1 server returned HTTP ${response.status}`, response.status);
      throw new ProviderError('Local D1 server returned invalid JSON', response.status);
    }
    if (!response.ok) {
      throw new ProviderError(
        typeof body.error === 'string' ? body.error : `Local D1 server returned HTTP ${response.status}`,
        response.status,
        typeof body.phase === 'string' ? body.phase : undefined,
      );
    }
    return body;
  }

  return {
    id: 'd1',
    label: 'Local D1 (d1-Omni-2B + v11)',
    async status(signal?: AbortSignal): Promise<ProviderStatus> {
      const b = await request('/status', signal ? { signal } : undefined, probeTimeoutMs);
      const id = adapterIdentity(b.identity);
      const mem = b.memory && typeof b.memory === 'object' ? (b.memory as LadybugMemoryTelemetry) : undefined;
      return {
        ready: b.ready === true && id !== undefined,
        phase: typeof b.phase === 'string' ? b.phase : (b.ready === true ? 'ready' : 'unavailable'),
        error: b.ready === true && !id
          ? 'Local D1 server did not return compatible chimp-v2 identity metadata'
          : typeof b.error === 'string' ? b.error : '',
        model: typeof b.model === 'string' ? b.model : id?.model ?? 'LiquidAI/d1-Omni-2B',
        device: typeof b.device === 'string' ? b.device : id?.device ?? '',
        identity: id,
        ...(mem ? { memory: mem } : {}),
        ...(b.dry === true ? { dry: true } : {}),
      };
    },
    async start(): Promise<void> {
      await request('/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, Math.max(probeTimeoutMs, 5000));
    },
    async reset(seed?: number): Promise<void> {
      await request('/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(seed !== undefined ? { seed } : {}),
      }, 5000);
    },
    async decide(context: DecisionContext, signal: AbortSignal, item?: D1DecisionItem): Promise<ProviderAnswer> {
      const payload = serializeItem(context, item);
      return request('/decide', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      }, 30000);
    },
    async decideBatch(items: D1DecisionItem[], signal: AbortSignal): Promise<BatchProviderAnswer> {
      const payload = {
        items: items.map(it => serializeItem(it.context, it)),
      };
      const b = await request('/decide_batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      }, 60000);
      if (!Array.isArray(b.answers)) {
        throw new ProviderError('Local D1 /decide_batch response missing `answers` array', 502);
      }
      return {
        answers: b.answers as ProviderAnswer[],
        batchSize: typeof b.batchSize === 'number' ? b.batchSize : b.answers.length,
        latencyMs: typeof b.latencyMs === 'number' ? b.latencyMs : undefined,
        device: typeof b.device === 'string' ? b.device : undefined,
        model: typeof b.model === 'string' ? b.model : undefined,
        identity: b.identity,
        memory: b.memory && typeof b.memory === 'object' ? (b.memory as LadybugMemoryTelemetry) : undefined,
      };
    },
  };
}

/** Local, same-origin Vite bridge to the v12 research worker. */
export function d1V12Provider(base: () => string): DecisionProvider {
  async function request(route: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const response = await fetch(`${base()}${route}`, {
      ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(10000),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ProviderError('Invalid provider response', response.status);
    }
    const b = body as Record<string, unknown>;
    if (!response.ok) {
      throw new ProviderError(typeof b.error === 'string' ? b.error : `Provider returned ${response.status}`, response.status,
        typeof b.phase === 'string' ? b.phase : undefined);
    }
    return b;
  }
  const post = (payload: unknown, signal?: AbortSignal): RequestInit => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal,
  });
  return {
    id: 'd1-v12',
    label: 'D1 v12 Neurosymbolic',
    async status(signal) {
      const b = await request('/status', { signal });
      return {
        ready: b.ready === true,
        phase: typeof b.phase === 'string' ? b.phase : 'failed',
        error: typeof b.error === 'string' ? b.error : '',
        model: typeof b.model === 'string' ? b.model : '',
        device: typeof b.device === 'string' ? b.device : '',
        ...(b.dry === true ? { dry: true } : {}),
      };
    },
    async start() { await request('/start', post({})); },
    async decide() { throw new ProviderError('D1 v12 requires a neurosymbolic decision payload'); },
    async decidePayload(payload, signal) { return request('/decide', post(payload, signal)); },
    async resetGeneration(payload: D1V12Reset) { await request('/reset', post(payload)); },
  };
}
