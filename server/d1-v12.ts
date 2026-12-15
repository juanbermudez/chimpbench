import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import { estimateTokensV2, PACKET_V2_MAX_TOKENS, PACKET_V2_VERSION, type EndorDecisionPacket } from '../src/kernel/packet-v2';

// Loopback-only local proxy for ChimpBench v12 ('d1-v12' provider, §6.2).
// Forwards /api/providers/d1-v12/{status,start,decide,reset} strictly to a local loopback
// Python worker (training/v2/serve_d1_v12.py) running the exact promoted D1OmniBackend LoRA +
// per-chimp LadybugWorldModel + BioPlasticityLayer in mode="context".

export const DEFAULT_D1_V12_URL = 'http://127.0.0.1:8712';

export interface D1V12ProxyOptions {
  enabled: boolean;
  upstreamUrl: string;
  fetch: typeof fetch;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function isLoopbackUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (u.protocol === 'http:' || u.protocol === 'https:')
      && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname);
  } catch {
    return false;
  }
}

function localOrigin(req: IncomingMessage): boolean {
  const { host, origin } = req.headers;
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?$/i.test(host)) return false;
  const protocol = 'encrypted' in req.socket && req.socket.encrypted ? 'https:' : 'http:';
  try {
    const expected = new URL(protocol + '//' + host);
    return origin === undefined || origin === expected.origin;
  } catch {
    return false;
  }
}

function send(res: ServerResponse, code: number, body: unknown): void {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<{ ok: true; value: unknown } | { ok: false; code: number; error: string }> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxBytes) return { ok: false, code: 400, error: `Request exceeds ${maxBytes} bytes` };
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, code: 400, error: 'Invalid JSON' };
  }
}

function validateD1V12DecidePayload(value: unknown): { ok: true; numOptions: number; estimatedTokens: number } | { ok: false; error: string } {
  if (!isObj(value)) return { ok: false, error: 'Payload must be an object' };
  if (typeof value.worldSeed !== 'number' || !Number.isFinite(value.worldSeed)) return { ok: false, error: 'Invalid worldSeed' };
  if (typeof value.generation !== 'number' || !Number.isFinite(value.generation)) return { ok: false, error: 'Invalid generation' };
  if (typeof value.chimpId !== 'number' || !Number.isInteger(value.chimpId)) return { ok: false, error: 'Invalid chimpId' };
  if (value.stage !== 'kind' && value.stage !== 'target' && value.stage !== 'flat') return { ok: false, error: 'Invalid stage' };
  if (typeof value.timeH !== 'number' || !Number.isFinite(value.timeH)) return { ok: false, error: 'Invalid timeH' };
  if (!isObj(value.packet) || value.packet.version !== PACKET_V2_VERSION) return { ok: false, error: 'Invalid packet version' };
  if (!isObj(value.packet.state) || !isObj(value.packet.questions) || !isObj(value.packet.questions.action)) {
    return { ok: false, error: 'Invalid packet structure' };
  }
  const criteria = value.packet.questions.action.criteria;
  if (!isObj(criteria)) return { ok: false, error: 'Missing packet criteria' };
  const keys = Object.keys(criteria);
  if (keys.length < 1 || keys.some((k, i) => k !== `c${i}`)) return { ok: false, error: 'Non-contiguous criteria keys' };
  const estimated = estimateTokensV2(value.packet as unknown as EndorDecisionPacket);
  if (!Number.isFinite(estimated) || estimated <= 0 || estimated > PACKET_V2_MAX_TOKENS) {
    return { ok: false, error: `Packet token estimate ${estimated} exceeds ${PACKET_V2_MAX_TOKENS}` };
  }
  if (!isObj(value.bioMeta)) return { ok: false, error: 'Missing bioMeta object' };
  return { ok: true, numOptions: keys.length, estimatedTokens: estimated };
}

export function d1V12Handler(options: D1V12ProxyOptions) {
  const upstream = (options.upstreamUrl || DEFAULT_D1_V12_URL).replace(/\/+$/, '');
  const loopbackOk = isLoopbackUrl(upstream);

  const unavailablePayload = (error: string) => ({
    ready: false,
    phase: 'unavailable',
    model: 'd1-Omni-2B-v12',
    device: 'local-d1-v12',
    error,
  });

  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const route = req.url?.split('?')[0];
    if (!['/api/providers/d1-v12/status', '/api/providers/d1-v12/start', '/api/providers/d1-v12/decide', '/api/providers/d1-v12/reset'].includes(route ?? '')) {
      next();
      return;
    }
    const remote = req.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      send(res, 403, { error: 'Local D1 v12 proxy accepts loopback clients only' });
      return;
    }
    if (!localOrigin(req)) {
      send(res, 403, { error: 'Host or origin is not allowed' });
      return;
    }
    const readStatus = route === '/api/providers/d1-v12/status';
    if (req.method !== (readStatus ? 'GET' : 'POST')) {
      send(res, 405, { error: 'Method not allowed' });
      return;
    }
    if (!options.enabled) {
      const payload = unavailablePayload('D1 v12 proxy disabled (set MGOGO_D1_V12_ENABLED=1 and run training/v2/serve_d1_v12.py)');
      send(res, readStatus ? 200 : 503, payload);
      return;
    }
    if (!loopbackOk) {
      const payload = unavailablePayload('D1 v12 upstream URL must be a loopback address');
      send(res, readStatus ? 200 : 503, payload);
      return;
    }

    if (readStatus) {
      try {
        const up = await options.fetch(`${upstream}/status`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000) });
        const body: unknown = await up.json().catch(() => null);
        if (!up.ok || !isObj(body)) {
          send(res, 200, unavailablePayload(`D1 v12 worker returned HTTP ${up.status}`));
          return;
        }
        send(res, 200, body);
      } catch {
        send(res, 200, unavailablePayload(`D1 v12 worker unreachable at ${upstream}`));
      }
      return;
    }

    if (route === '/api/providers/d1-v12/start') {
      try {
        const up = await options.fetch(`${upstream}/start`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000) });
        const body: unknown = await up.json().catch(() => null);
        if (!up.ok || !isObj(body)) {
          send(res, 503, unavailablePayload(`D1 v12 worker failed to start (HTTP ${up.status})`));
          return;
        }
        send(res, 200, body);
      } catch {
        send(res, 503, unavailablePayload(`D1 v12 worker unreachable at ${upstream}`));
      }
      return;
    }

    if (route === '/api/providers/d1-v12/reset') {
      const parsed = await readJsonBody(req, 16000);
      if (!parsed.ok) { send(res, parsed.code, { error: parsed.error }); return; }
      if (!isObj(parsed.value)) { send(res, 400, { error: 'Invalid reset payload' }); return; }
      try {
        const up = await options.fetch(`${upstream}/reset`, {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(parsed.value),
          signal: AbortSignal.timeout(5000),
        });
        const body: unknown = await up.json().catch(() => null);
        send(res, up.ok ? 200 : 502, isObj(body) ? body : { ok: up.ok });
      } catch {
        send(res, 503, unavailablePayload(`D1 v12 worker unreachable at ${upstream}`));
      }
      return;
    }

    // /api/providers/d1-v12/decide
    const parsed = await readJsonBody(req, 128000);
    if (!parsed.ok) { send(res, parsed.code, { error: parsed.error }); return; }
    const check = validateD1V12DecidePayload(parsed.value);
    if (!check.ok) { send(res, 400, { error: check.error }); return; }

    const began = performance.now();
    try {
      const up = await options.fetch(`${upstream}/decide`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed.value),
        signal: AbortSignal.timeout(20000),
      });
      const body: unknown = await up.json().catch(() => null);
      if (!up.ok || !isObj(body)) {
        const errMsg = isObj(body) && typeof body.error === 'string' ? body.error : `D1 v12 worker returned HTTP ${up.status}`;
        send(res, up.status === 429 || up.status === 503 ? up.status : 502, { error: errMsg });
        return;
      }
      const idx = typeof body.index === 'number' && Number.isInteger(body.index) ? body.index : -1;
      const probs = Array.isArray(body.probabilities) ? body.probabilities : [];
      if (
        idx < 0 || idx >= check.numOptions
        || probs.length !== check.numOptions
        || !probs.every((p): p is number => typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 1)
      ) {
        send(res, 502, { error: 'D1 v12 worker returned invalid probabilities or choice index' });
        return;
      }
      send(res, 200, {
        index: idx,
        choice: `c${idx}`,
        probabilities: probs,
        model: typeof body.model === 'string' ? body.model : 'd1-Omni-2B-v12',
        device: typeof body.device === 'string' ? body.device : 'local-d1-v12',
        inputTokens: typeof body.inputTokens === 'number' && Number.isFinite(body.inputTokens) ? body.inputTokens : check.estimatedTokens,
        latencyMs: typeof body.latencyMs === 'number' && Number.isFinite(body.latencyMs) ? body.latencyMs : performance.now() - began,
        ...(isObj(body.bioTrace) ? { bioTrace: body.bioTrace } : {}),
      });
    } catch {
      if (!res.destroyed) send(res, 502, { error: `D1 v12 worker request failed (${upstream})` });
    }
  };
}

export function setupD1V12Middleware(server: ViteDevServer): void {
  server.middlewares.use(
    d1V12Handler({
      enabled: process.env.MGOGO_D1_V12_ENABLED === '1' || Boolean(process.env.MGOGO_D1_V12_URL),
      upstreamUrl: process.env.MGOGO_D1_V12_URL ?? DEFAULT_D1_V12_URL,
      fetch,
    }),
  );
}
