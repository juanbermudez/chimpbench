import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import workingBase from '../data/presets/M6-W50.json';
import { endorHandler } from '../server/endor';
import { createWorld, tickWorld } from '../src/simulation';
import { buildLegalRequest } from '../src/sim/legal';
import { estimateTokensV2, PACKET_V2_MAX_TOKENS, PACKET_V2_VERSION } from '../src/kernel/packet-v2';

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
    assert.ok(capturedBody);
    const tok = estimateTokensV2({
      state: capturedBody!.state as Record<string, unknown>,
      questions: capturedBody!.questions as { action: { type: 'choice'; instructions: string; criteria: Record<string, string> } },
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
