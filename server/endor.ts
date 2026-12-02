import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ViteDevServer } from 'vite';
import { buildPacketV2, estimateTokensV2, PACKET_V2_MAX_TOKENS } from '../src/kernel/packet-v2';
import { validateDecisionContext } from '../src/providers/packet';
import type { DecisionContext } from '../src/types';

// Opt-in loopback-only local proxy for Endor >= 0.9.0 promoted custom models (POST /v1/systemone).
// Uses the exact canonical v2 packet (<= 256 tokens) used during closed-loop RL training, guaranteeing
// zero YAML/JSON formatting drift between training and live 3D forest inference.

export interface EndorProxyOptions {
  enabled: boolean;
  apiKey: string;
  model: string;
  apiBase?: string;
  maxCalls: number;
  fetch: typeof fetch;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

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
  const ready = () => options.enabled && !!options.apiKey && !!options.model && calls < options.maxCalls;
  const status = () => ({
    ready: ready(),
    phase: ready() ? 'ready' : 'unavailable',
    model: options.model,
    device: 'endor-api',
    error: !options.enabled
      ? 'Endor proxy disabled (set MGOGO_ENDOR_ENABLED=1 to enable)'
      : !options.apiKey
        ? 'ENDOR_API_KEY is missing on the server'
        : !options.model
          ? 'MGOGO_ENDOR_MODEL is missing'
          : calls >= options.maxCalls
            ? 'Endor session call budget exhausted'
            : '',
    calls,
    maxCalls: options.maxCalls,
  });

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
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) {
          send(res, 403, { error: 'Origin is not allowed' });
          return;
        }
      } catch {
        send(res, 403, { error: 'Origin is not allowed' });
        return;
      }
    }
    if (route === '/api/providers/endor/status' && req.method === 'GET') { send(res, 200, status()); return; }
    if (req.method !== 'POST') { send(res, 405, { error: 'Method not allowed' }); return; }
    if (route === '/api/providers/endor/start') { send(res, 200, status()); return; }
    if (!ready()) { send(res, 503, status()); return; }
    if (busy) { send(res, 429, { error: 'Endor proxy is busy; one request at a time' }); return; }

    busy = true;
    try {
      let raw = '', bytes = 0;
      for await (const chunk of req) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 32000) { send(res, 400, { error: 'Request exceeds 32000 bytes' }); return; }
        raw += chunk.toString();
      }
      let context: unknown;
      try { context = JSON.parse(raw); } catch { send(res, 400, { error: 'Invalid JSON' }); return; }
      if (!validateDecisionContext(context)) { send(res, 400, { error: 'Invalid decision context' }); return; }

      const ctx = context as DecisionContext;
      const packet = buildPacketV2(ctx, PACKET_V2_MAX_TOKENS);
      const keys = Object.keys(packet.questions.action.criteria);
      const began = performance.now();
      calls++;

      const response = await options.fetch(`${base}/v1/systemone`, {
        method: 'POST',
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
          error: `Endor upstream returned ${response.status}`,
        });
        return;
      }

      const body: unknown = await response.json();
      const answers = isObj(body) && isObj(body.answers) ? body.answers : null;
      const answer = answers && isObj(answers.action) ? answers.action : null;
      const distribution = answer && isObj(answer.probabilities) ? answer.probabilities : null;
      const index = answer ? keys.indexOf(String(answer.choice)) : -1;
      const probabilities = distribution ? keys.map(k => distribution[k]) : [];

      if (
        !answer
        || answer.type !== 'choice'
        || index < 0
        || !distribution
        || Object.keys(distribution).length !== keys.length
        || probabilities.some(p => typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1)
        || Math.abs((probabilities as number[]).reduce((a, b) => a + b, 0) - 1) > 0.01
      ) {
        send(res, 502, { error: 'Endor answer does not match offered choices' });
        return;
      }

      const usage = isObj(body) && isObj(body.usage) ? body.usage : null;
      send(res, 200, {
        index,
        choice: `c${index}`,
        probabilities,
        model: isObj(body) && typeof body.model === 'string' ? body.model : options.model,
        packetVersion: packet.version,
        device: 'endor-api',
        inputTokens: typeof usage?.input_tokens === 'number' ? usage.input_tokens : estimateTokensV2(packet),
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
  const maxCalls = Number(process.env.MGOGO_ENDOR_MAX_CALLS ?? 200);
  server.middlewares.use(
    endorHandler({
      enabled: process.env.MGOGO_ENDOR_ENABLED === '1',
      apiKey: process.env.ENDOR_API_KEY ?? '',
      model: process.env.MGOGO_ENDOR_MODEL ?? 'mapika/decider-2b',
      apiBase: process.env.ENDOR_API_BASE,
      maxCalls: Number.isInteger(maxCalls) && maxCalls > 0 ? maxCalls : 0,
      fetch,
    }),
  );
}
