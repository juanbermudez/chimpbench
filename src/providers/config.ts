import { PROVIDERS, type ProviderId } from './types';

export interface ProviderConfig {
  default: ProviderId | 'auto';
  d1: { baseUrl: string; probeTimeoutMs: number };
  replay: { bundleUrl: string };
  'd1-v12': { baseUrl: string };
}

export const DEFAULT_D1_BASE_URL = 'http://127.0.0.1:8765';
export const DEFAULT_D1_PROBE_MS = 1500;
export const DEFAULT_REPLAY_BUNDLE_URL = 'replays/d1-v11-champion-seed211.json';

export const DEFAULT_PROVIDER_CONFIG: ProviderConfig = {
  default: 'auto',
  d1: { baseUrl: DEFAULT_D1_BASE_URL, probeTimeoutMs: DEFAULT_D1_PROBE_MS },
  replay: { bundleUrl: DEFAULT_REPLAY_BUNDLE_URL },
  'd1-v12': { baseUrl: '/api/providers/d1-v12' },
};

export const isProviderId = (v: unknown): v is ProviderId => PROVIDERS.some(p => p.id === v);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Validates a local/remote HTTP(S) or relative path endpoint without credentials or query parameters. */
export function validateEndpoint(v: unknown, allowRelative = true): string {
  if (typeof v !== 'string' || !v.trim() || v.startsWith('//')) {
    throw new Error('Provider endpoint must be a relative path or HTTP(S) URL');
  }
  const trimmed = v.trim();
  const isHttp = /^https?:\/\//.test(trimmed);
  const isRel = allowRelative && !trimmed.includes('://') && !trimmed.startsWith('//') && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  if (!isHttp && !isRel) {
    throw new Error('Provider endpoint must use http://, https://, or a safe relative path');
  }
  const url = new URL(trimmed, 'https://chimpbench.invalid');
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Provider endpoint must not include credentials, query parameters, or fragments');
  }
  return trimmed.replace(/\/+$/, '');
}

/** Public config contains local D1 endpoint and replay bundle path, never API credentials. */
export function parseProviderConfig(value: unknown): ProviderConfig {
  if (!object(value)) throw new Error('Invalid decision provider config');
  const result = structuredClone(DEFAULT_PROVIDER_CONFIG);
  if (value.default !== undefined) {
    if (value.default !== 'auto' && !isProviderId(value.default)) {
      throw new Error('Unknown default decision provider (expected auto, d1, replay, or d1-v12)');
    }
    result.default = value.default;
  }
  if (value.d1 !== undefined) {
    if (!object(value.d1)) throw new Error('Invalid d1 provider config');
    if (value.d1.baseUrl !== undefined) {
      result.d1.baseUrl = validateEndpoint(value.d1.baseUrl, true);
    }
    if (value.d1.probeTimeoutMs !== undefined) {
      const ms = Number(value.d1.probeTimeoutMs);
      if (!Number.isFinite(ms) || ms < 200 || ms > 15000) {
        throw new Error('Invalid d1 probeTimeoutMs (expected 200..15000)');
      }
      result.d1.probeTimeoutMs = Math.round(ms);
    }
  }
  if (value.replay !== undefined) {
    if (!object(value.replay)) throw new Error('Invalid replay provider config');
    if (value.replay.bundleUrl !== undefined) {
      result.replay.bundleUrl = validateEndpoint(value.replay.bundleUrl, true);
    }
  }
  const v12 = value['d1-v12'];
  if (v12 !== undefined && (
    !object(v12) || Object.keys(v12).length !== 1
    || v12.baseUrl !== result['d1-v12'].baseUrl
  )) throw new Error('D1 v12 requires its local proxy path only');
  return result;
}

/** URL > explicit build default > saved selection > public config ('auto' probes Local D1 first). */
export function providerSelection(
  config: ProviderConfig,
  query?: string | null,
  saved?: string | null,
  buildDefault?: string,
): ProviderId | 'auto' {
  for (const v of [query, buildDefault, saved]) {
    if (isProviderId(v)) return v;
  }
  return config.default;
}

export const D1_V12_LOCAL_ONLY = 'D1 v12 Neurosymbolic requires a local development server on loopback.';
export function d1V12Available(dev: boolean, hostname: string): boolean {
  return dev && ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
}
