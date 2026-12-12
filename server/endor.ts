import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import { buildPacketV2, estimateTokensV2, PACKET_V2_MAX_TOKENS } from '../src/kernel/packet-v2';
import { validateDecisionContext } from '../src/providers/packet';
import { flatContextError } from '../src/sim/legal';
import type { DecisionContext } from '../src/types';

export const DEFAULT_ENDOR_MODEL = 'cb-v5-bio-2b';

export interface EndorProxyOptions {
  enabled: boolean;
  apiKey: string;
  model: string;
  apiBase?: string;
  maxCalls: number;
  fetch: typeof fetch;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

type FlatContext = Omit<DecisionContext, 'resourceKinds' | 'resourceChoice' | 'menu'>
  & { resourceKinds?: never; resourceChoice?: never; menu?: never };
type FlatContextWithKinds = Omit<DecisionContext, 'resourceChoice' | 'menu'> & Required<Pick<DecisionContext, 'resourceKinds'>>;
type EndorInput = { format: 'flat'; context: FlatContext } | { format: 'legacy'; context: DecisionContext };

function isFlatContext(value: unknown): value is FlatContextWithKinds {
  return flatContextError(value) === '';
}

function parseEndorContext(value: unknown): EndorInput | null {
  if (!isObj(value)) return null;
  if ('resourceChoice' in value || !('resourceKinds' in value))
    return validateDecisionContext(value) ? { format: 'legacy', context: value } : null;
  if (!isFlatContext(value)) return null;
  const { resourceKinds, ...context } = value;
  return { format: 'flat', context };
}

function localOrigin(req: IncomingMessage): boolean {
  const { host, origin } = req.headers;
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?$/i.test(host)) return false;
  const protocol = 'encrypted' in req.socket && req.socket.encrypted ? 'https:' : 'http:';
  try {
    const expected = new URL(protocol + '//' + host);
    return origin === undefined || origin === expected.origin;
  } catch { return false; }
}

function send(res: ServerResponse, code: number, body: unknown): void {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

export function endorHandler(options: EndorProxyOptions) {
  let busy = false;
  let calls = 0;
  const base = (options.apiBase || 'https://api.endor.thetokencompany.com').replace(/\/+$/, '');
  const maxCalls = Number.isSafeInteger(options.maxCalls) && options.maxCalls > 0 ? options.maxCalls : 0;
  const unavailable = () => {
    if (!options.enabled) return 'Endor proxy disabled';
    if (!options.apiKey.trim()) return 'Endor credentials unavailable';
    if (!options.model.trim()) return 'Endor model unavailable';
    if (calls >= maxCalls) return 'Endor session call budget exhausted';
    return '';
  };
  const status = () => {
    const error = unavailable();
    return { ready: !error, phase: error ? 'unavailable' : 'ready', model: options.model,
      device: 'endor-api', error, calls, maxCalls };
  };

  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const route = req.url?.split('?')[0];
    if (!['/api/providers/endor/status', '/api/providers/endor/start', '/api/providers/endor/decide'].includes(route ?? '')) {
      next();
      return;
    }
    const remote = req.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      send(res, 403, { error: 'Local Endor proxy accepts loopback clients only' });
      return;
    }
    if (!localOrigin(req)) { send(res, 403, { error: 'Host or origin is not allowed' }); return; }
    const readStatus = route === '/api/providers/endor/status';
    if (req.method !== (readStatus ? 'GET' : 'POST')) { send(res, 405, { error: 'Method not allowed' }); return; }
    if (readStatus || route === '/api/providers/endor/start') { send(res, 200, status()); return; }
    if (busy) { send(res, 429, { error: 'Endor proxy is busy' }); return; }
    if (unavailable()) { send(res, 503, status()); return; }

    busy = true;
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 32000) { send(res, 400, { error: 'Request exceeds 32000 bytes' }); return; }
        chunks.push(chunk);
      }
      let context: unknown;
      try { context = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { send(res, 400, { error: 'Invalid JSON' }); return; }
      const parsed = parseEndorContext(context);
      if (!parsed) { send(res, 400, { error: 'Invalid decision context' }); return; }

      const ctx = parsed.context;
      const packet = buildPacketV2(ctx, PACKET_V2_MAX_TOKENS);
      const keys = Object.keys(packet.questions.action.criteria);
      const estimated = estimateTokensV2(packet);
      if (keys.length !== ctx.candidates.length || keys.some((k, i) => k !== 'c' + i)
        || !Number.isFinite(estimated) || estimated <= 0 || estimated > PACKET_V2_MAX_TOKENS) {
        send(res, 400, { error: 'Invalid or oversized Endor packet' });
        return;
      }
      const began = performance.now();
      calls++;

      const response = await options.fetch(`${base}/v1/systemone`, {
        method: 'POST', redirect: 'error',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: options.model,
          state: packet.state,
          questions: packet.questions,
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!response.ok) {
        send(res, response.status === 429 || response.status === 503 ? response.status : 502, {
          error: 'Endor upstream request failed',
        });
        return;
      }

      const body: unknown = await response.json();
      const answers = isObj(body) && isObj(body.answers) ? body.answers : null;
      const answer = answers && isObj(answers.action) ? answers.action : null;
      const distribution = answer && isObj(answer.probabilities) ? answer.probabilities : null;
      const index = typeof answer?.choice === 'string' ? keys.indexOf(answer.choice) : -1;
      const probabilities = distribution ? keys.map(k => distribution[k]) : [];

      if (
        !answer
        || answer.type !== 'choice'
        || index < 0
        || !distribution
        || Object.keys(distribution).length !== keys.length
        || !probabilities.every((p): p is number => typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 1)
        || Math.abs(probabilities.reduce((a, b) => a + b, 0) - 1) > 0.01
      ) {
        send(res, 502, { error: 'Endor answer does not match offered choices' });
        return;
      }

      const usage = isObj(body) && isObj(body.usage) ? body.usage : null;
      send(res, 200, {
        index,
        choice: `c${index}`,
        probabilities,
        model: options.model,
        packetVersion: packet.version,
        device: 'endor-api',
        inputTokens: typeof usage?.input_tokens === 'number' && Number.isFinite(usage.input_tokens) && usage.input_tokens >= 0 ? usage.input_tokens : estimated,
        latencyMs: performance.now() - began,
      });
    } catch {
      if (!res.destroyed) send(res, 502, { error: 'Endor proxy request failed' });
    } finally {
      busy = false;
    }
  };
}

export function setupEndorMiddleware(server: ViteDevServer): void {
  const limit = process.env.MGOGO_ENDOR_MAX_CALLS ?? '200';
  server.middlewares.use(
    endorHandler({
      enabled: process.env.MGOGO_ENDOR_ENABLED === '1',
      apiKey: process.env.ENDOR_API_KEY ?? '',
      model: process.env.MGOGO_ENDOR_MODEL ?? DEFAULT_ENDOR_MODEL,
      apiBase: process.env.ENDOR_API_BASE,
      maxCalls: /^\d+$/.test(limit) ? Number(limit) : 0,
      fetch,
    }),
  );
}
