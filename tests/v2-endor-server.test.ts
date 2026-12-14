import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import workingBase from '../data/presets/M6-W50.json';
import { endorHandler } from '../server/endor';
import { createWorld, tickWorld } from '../src/simulation';
import { buildLegalRequest } from '../src/sim/legal';
import { estimateTokensV2, PACKET_V2_MAX_TOKENS, PACKET_V2_VERSION } from '../src/kernel/packet-v2';
import { request as httpRequest } from 'node:http';
import { DEFAULT_ENDOR_MODEL, type EndorProxyOptions } from '../server/endor';
import { buildPacketV2 } from '../src/kernel/packet-v2';
import { decisionContextError } from '../src/sim/context-check';
import { FLAT_MAX_OPTIONS, KIND_ORDER } from '../src/sim/legal';
import type { DecisionContext } from '../src/types';
import { Socket } from 'node:net';
import { IncomingMessage, ServerResponse } from 'node:http';

test('server/endor.ts proxies canonical <= 256-tok v2 packets to /v1/systemone and enforces call caps', async () => {
  const world = createWorld(48, {
    profile: 'field',
    params: { ...workingBase, observeV4: 1, observeV5: 1, menuParity: 1, resourceTargets: 1, activityFirst: 2 },
  });
  for (let i = 0; i < 900; i++) tickWorld(world);
  const chimp = world.chimps.find(c => c.alive && c.age >= 12)!;
  const req = buildLegalRequest(world, chimp);

  let capturedUrl = '';
  let capturedBody: Record<string, unknown> | null = null;
  const fakeFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    const criteria = ((capturedBody.questions as { action: { criteria: Record<string, string> } }).action.criteria);
    const keys = Object.keys(criteria);
    const probs = Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 0.7 : 0.3 / Math.max(1, keys.length - 1)]));
    return new Response(
      JSON.stringify({
        model: 'chimp-v2-rl',
        answers: { action: { type: 'choice', choice: keys[0], probabilities: probs } },
        usage: { input_tokens: 142 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const handler = endorHandler({
    enabled: true,
    apiKey: 'test-key-never-logged',
    model: 'chimp-v2-rl',
    apiBase: 'https://api.endor.example',
    maxCalls: 1,
    fetch: fakeFetch,
  });

  const server = createServer((r, s) => {
    void handler(r, s, () => { s.statusCode = 404; s.end(); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const st1 = await (await fetch(`${baseUrl}/api/providers/endor/status`)).json() as Record<string, unknown>;
    assert.equal(st1.ready, true);
    assert.equal(st1.model, 'chimp-v2-rl');

    const res = await fetch(`${baseUrl}/api/providers/endor/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.context),
    });
    assert.equal(res.status, 200);
    const out = await res.json() as Record<string, unknown>;
    assert.equal(out.index, 0);
    assert.equal(out.choice, 'c0');
    assert.equal(out.packetVersion, PACKET_V2_VERSION);
    assert.equal(out.inputTokens, 142);
    assert.equal(capturedUrl, 'https://api.endor.example/v1/systemone');
    const sentBody = capturedBody as Record<string, unknown> | null;
    assert.ok(sentBody);
    const tok = estimateTokensV2({
      state: sentBody.state as Record<string, unknown>,
      questions: sentBody.questions as { action: { type: 'choice'; instructions: string; criteria: Record<string, string> } },
    });
    assert.ok(tok <= PACKET_V2_MAX_TOKENS, `sent packet ${tok} <= ${PACKET_V2_MAX_TOKENS}`);

    // Second call must be blocked by maxCalls=1 cap
    const blocked = await fetch(`${baseUrl}/api/providers/endor/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.context),
    });
    assert.equal(blocked.status, 503);
  } finally {
    server.close();
  }
});

function wideContext() {
  const w = createWorld(48, { profile: 'field', params: { ...workingBase, observeV4: 1, observeV5: 1,
    menuParity: 1, resourceTargets: 1, activityFirst: 2, kernelGate: 1 } });
  for (let i = 0; i < 900; i++) tickWorld(w);
  return buildLegalRequest(w, w.chimps.find(c => c.name === 'Tavuni')!, { flat: true, phaseMenu: false }).context;
}

async function serve(options: Partial<EndorProxyOptions>, run: (base: string) => Promise<void>) {
  const handler = endorHandler({ enabled: true, apiKey: 'fake', model: DEFAULT_ENDOR_MODEL, maxCalls: 1,
    fetch: async () => { throw new Error('unexpected upstream'); }, ...options });
  const server = createServer((req, res) => void handler(req, res, () => { res.statusCode = 404; res.end(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  try { await run(`http://127.0.0.1:${addr.port}/api/providers/endor`); }
  finally { server.closeAllConnections(); server.close(); }
}

const post = (base: string, value: unknown) => fetch(base + '/decide', { method: 'POST',
  body: typeof value === 'string' ? value : JSON.stringify(value) });
const status = async (base: string) => (await fetch(base + '/status')).json();

test('wide flat requests keep ordered concrete labels, stay <= 256 tokens and reject invalid menus before reserving the final call', async () => {
  assert.equal(FLAT_MAX_OPTIONS, 27);
  const ctx = wideContext();
  assert.equal(ctx.candidates.length, 9);
  assert.ok(decisionContextError(ctx));
  const { resourceKinds, ...copy } = ctx;
  assert.equal(decisionContextError(copy), 'option count');
  ctx.stimuli = ['x'.repeat(26), 'z'.repeat(26)];
  const packet = buildPacketV2(ctx);
  const packetTokens = estimateTokensV2(packet);
  assert.ok(packetTokens > 0 && packetTokens <= PACKET_V2_MAX_TOKENS, `expected <= 256 tokens, got ${packetTokens}`);
  const dense = structuredClone(ctx);
  dense.focal.name = 'T';
  dense.stimuli = ['x'.repeat(64), 'z'.repeat(64)];
  const pairs = dense.candidates.map((candidate, i) => ({ candidate, kind: resourceKinds![i] }));
  for (const [action, targetId, kind] of [['nest', 100001, 'nest'], ['drink', 200001, 'drink'], ['hunt', 300001, 'hunt'],
    ['flee', -1, 'escape'], ['climb', 100002, 'play'], ['patrol', -1, 'confront_strangers'], ['travel', -1, 'go_home']] as const)
    pairs.push({ candidate: { action, targetId, score: 0, reason: '' }, kind });
  pairs.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  dense.candidates = pairs.map(p => p.candidate);
  dense.resourceKinds = pairs.map(p => p.kind);
  const densePacket = buildPacketV2(dense);
  assert.equal(Object.keys(densePacket.questions.action.criteria).length, dense.candidates.length);
  assert.ok(estimateTokensV2(densePacket) <= PACKET_V2_MAX_TOKENS, `dense 16-option packet stayed <= 256 tokens`);
  const over = structuredClone(dense);
  while (over.candidates.length <= FLAT_MAX_OPTIONS) {
    over.candidates.push({ action: 'travel', targetId: 100100 + over.candidates.length, score: 0, reason: '' });
    over.resourceKinds!.push('go_to_food');
  }
  let captured: unknown;
  await serve({ fetch: async (_, init) => {
    captured = JSON.parse(String(init?.body));
    const keys = Object.keys(packet.questions.action.criteria).reverse();
    return Response.json({ answers: { action: { type: 'choice', choice: keys[0],
      probabilities: Object.fromEntries(keys.map((k, i) => [k, Number(i === 0)])) } }, usage: { input_tokens: -1 } });
  } }, async base => {
    const rejected = await post(base, over);
    assert.equal(rejected.status, 400);
    assert.equal((await status(base)).calls, 0);
    assert.equal((await status(base)).ready, true);
    const res = await post(base, ctx);
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.index, 8);
    assert.equal(out.choice, 'c8');
    assert.equal(out.inputTokens, packetTokens);
    assert.deepEqual(out.probabilities, [0, 0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(captured, { model: 'cb-v5-bio-2b', state: packet.state, questions: packet.questions });
    assert.doesNotMatch(JSON.stringify(captured), /targetId|chimpId|resourceKinds|"score"|"reason"/);
    assert.equal((await status(base)).ready, false);
    assert.equal((await status(base)).calls, 1);
  });
});

test('Endor rejects bad origins, methods, shapes and percepts without reserving a call', async () => {
  const ctx = wideContext();
  await serve({}, async base => {
    assert.equal((await fetch(base + '/start', { method: 'POST' })).status, 200);
    for (const route of ['start', 'decide', 'status']) {
      const r = await fetch(base + '/' + route, { method: route === 'status' ? 'POST' : 'GET' });
      assert.equal(r.status, 405);
      assert.equal(r.headers.get('cache-control'), 'no-store');
    }
    for (const origin of ['null', '://', 'https://outside.example', new URL(base).origin + '/path'])
      assert.equal((await fetch(base + '/status', { headers: { origin } })).status, 403);
    await new Promise<void>((resolve, reject) => {
      httpRequest(base + '/status', { headers: { Host: 'example.org', Origin: 'http://example.org' } }, res => {
        res.resume();
        assert.equal(res.statusCode, 403);
        resolve();
      }).on('error', reject).end();
    });
    for (const bad of ['{', ' '.repeat(32001), null, { ...ctx, resourceChoice: 'kind' }, { ...ctx, resourceChoice: null },
      { ...ctx, menu: null }, { ...ctx, extra: 1 }, { ...ctx, resourceKinds: null }])
      assert.equal((await post(base, bad)).status, 400);
    const cases: ((v: DecisionContext) => void)[] = [
      v => { v.candidates.length = v.resourceKinds!.length = 1; },
      v => { v.candidates = Array(28).fill(v.candidates[0]); v.resourceKinds = Array(28).fill('rest'); },
      v => { v.social = Array(9).fill(v.social[0]); }, v => { v.social = []; },
      v => { v.candidates[0].targetId = v.chimpId; }, v => { v.candidates[1] = v.candidates[0]; },
      v => { v.resourceKinds!.reverse(); }, v => { v.resourceKinds!.fill('rest'); },
      v => { v.resourceKinds!.pop(); }, v => { Object.assign(v.resourceKinds!, { 0: 'invented' }); },
    ];
    for (const change of cases) {
      const v = structuredClone(ctx);
      change(v);
      assert.equal((await post(base, v)).status, 400, String(change));
    }
    assert.equal((await status(base)).calls, 0);
  });
  for (const opts of [{ enabled: false }, { apiKey: '' }, { model: ' ' }, { maxCalls: 0 }, { maxCalls: 1.5 }])
    await serve(opts, async base => {
      assert.equal((await status(base)).ready, false);
      assert.equal((await post(base, ctx)).status, 503);
      assert.equal((await status(base)).calls, 0);
    });
});

test('busy lock, malformed responses and upstream failures consume only reserved calls', async () => {
  const ctx = wideContext(), probabilities = Object.fromEntries(ctx.candidates.map((_, i) => ['c' + i, Number(i === 0)]));
  const bad = [{ choice: ['c0'] }, { choice: 'c90' }, { type: 'number' },
    ...[{ ...probabilities, c0: 0.2 }, { ...probabilities, c0: -1 }, { ...probabilities, extra: 0 },
      { ...probabilities, c1: null }, { c0: 1 }].map(probabilities => ({ probabilities }))];
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const expected = [...bad.map(() => 502), 429, 503, 502, 502];
  let n = 0;
  await serve({ maxCalls: expected.length, fetch: async () => {
    entered.resolve();
    await gate.promise;
    const i = n++;
    if (i < bad.length) return Response.json({ answers: { action: { type: 'choice', choice: 'c0', probabilities, ...bad[i] } } });
    if (i === expected.length - 1) throw new Error('sensitive');
    return new Response('sensitive', { status: [429, 503, 401][i - bad.length] });
  } }, async base => {
    const first = post(base, ctx);
    await entered.promise;
    assert.equal((await post(base, ctx)).status, 429);
    gate.resolve();
    for (let i = 0; i < expected.length; i++) {
      const r = await (i === 0 ? first : post(base, ctx));
      assert.equal(r.status, expected[i]);
      assert.doesNotMatch(await r.text(), /sensitive/);
    }
    assert.equal((await status(base)).calls, expected.length);
    assert.equal((await post(base, ctx)).status, 503);
  });
});

test('Endor refuses non-loopback peers even with a local Host', async () => {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: '192.0.2.1' });
  const req = new IncomingMessage(socket);
  req.url = '/api/providers/endor/status';
  req.method = 'GET';
  req.headers.host = 'localhost';
  const res = new ServerResponse(req);
  await endorHandler({ enabled: false, apiKey: '', model: 'test', maxCalls: 0, fetch: async () => assert.fail() })(req, res, () => assert.fail());
  assert.equal(res.statusCode, 403);
  socket.destroy();
});
