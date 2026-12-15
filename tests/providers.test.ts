import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  d1V12Available,
  DEFAULT_D1_BASE_URL,
  DEFAULT_PROVIDER_CONFIG,
  DEFAULT_REPLAY_BUNDLE_URL,
  parseProviderConfig,
  providerSelection,
  validateEndpoint,
} from '../src/providers/config';
import { createProvider } from '../src/providers';
import { adapterIdentity, d1Provider } from '../src/providers/http';
import { parseReplayBundle, REPLAY_FORMAT, reconstructProbabilities, replayProvider, type ReplayBundle } from '../src/providers/replay';
import { PROVIDERS, ProviderError, type AdapterIdentity, type DecisionProvider } from '../src/providers/types';
import { PACKET_V2_VERSION } from '../src/kernel/packet-v2';
import {
  buildLegalRequest,
  createDecisionController,
  enforcePopulationModel,
  pumpDecisions,
  refreshDecideStatus,
  setDecisionProvider,
} from '../src/decision';
import { createWorld, tickWorld } from '../src/simulation';

const D1_IDENTITY: AdapterIdentity = {
  model: 'LiquidAI/d1-Omni-2B',
  adapter: 'v11-hc3-lowlr-cosine-polish',
  sha256: 'a'.repeat(64),
  packetVersion: PACKET_V2_VERSION,
  memoryMode: 'context',
  bioPlasticity: true,
  device: 'mps',
};

const worldContext = () => {
  const w = createWorld(48);
  const c = w.chimps.find(ch => ch.alive && ch.stage === 'adult')!;
  return buildLegalRequest(w, c, { phaseMenu: false, flat: false }).context;
};

const fakeProvider = (id: 'd1' | 'replay' = 'd1'): DecisionProvider => ({
  id,
  label: id === 'd1' ? 'Local D1' : 'Saved D1 Replay',
  async status() {
    return { ready: true, phase: 'ready', model: D1_IDENTITY.model, device: D1_IDENTITY.device, identity: D1_IDENTITY };
  },
  async start() {},
  async decide() {
    return { index: 0, choice: 'c0', probabilities: [1], identity: D1_IDENTITY };
  },
});

test('Local D1, Saved Replay, and D1 v12 are the live web provider choices', () => {
  assert.deepEqual(PROVIDERS.map(p => p.id), ['d1', 'replay', 'd1-v12']);
  assert.equal(DEFAULT_PROVIDER_CONFIG.default, 'auto');
  assert.equal(DEFAULT_PROVIDER_CONFIG.d1.baseUrl, DEFAULT_D1_BASE_URL);
  assert.equal(DEFAULT_PROVIDER_CONFIG.replay.bundleUrl, DEFAULT_REPLAY_BUNDLE_URL);
});

test('providerSelection resolves URL > build > saved > config default and ignores legacy ids', () => {
  const auto = parseProviderConfig({ default: 'auto' });
  assert.equal(providerSelection(auto), 'auto');
  assert.equal(providerSelection(auto, 'd1-v12'), 'd1-v12');
  assert.equal(providerSelection(auto, 'replay', 'd1', 'd1'), 'replay');
  assert.equal(providerSelection(auto, null, 'replay', 'd1'), 'd1');
  assert.equal(providerSelection(auto, null, 'replay'), 'replay');
  assert.equal(providerSelection(parseProviderConfig({ default: 'replay' })), 'replay');
  for (const legacy of ['browser', 'server', 'jev', 'r15', 'invalid']) {
    assert.equal(providerSelection(auto, legacy), 'auto');
  }
});

test('config validates endpoints without credentials or queries and rejects legacy providers', () => {
  assert.equal(parseProviderConfig({ d1: { baseUrl: 'http://127.0.0.1:8765/' } }).d1.baseUrl, 'http://127.0.0.1:8765');
  assert.equal(validateEndpoint('replays/d1-v11-champion-seed211.json'), 'replays/d1-v11-champion-seed211.json');
  for (const bad of ['//example.com/api', 'javascript:alert(1)', 'https://secret@example.com/api', 'http://127.0.0.1:8765?token=secret']) {
    assert.throws(() => parseProviderConfig({ d1: { baseUrl: bad } }));
  }
  for (const legacy of ['browser', 'server', 'jev', 'r15', 'missing']) {
    assert.throws(() => parseProviderConfig({ default: legacy }));
  }
  assert.throws(() => parseProviderConfig({ d1: { probeTimeoutMs: 50 } }));
  assert.throws(() => parseProviderConfig({ d1: { probeTimeoutMs: 30000 } }));
});

test('D1 v12 uses the loopback development proxy with fenced reset and decision payloads', async () => {
  const path = '/api/providers/d1-v12';
  const config = parseProviderConfig({ 'd1-v12': { baseUrl: path } });
  for (const baseUrl of ['https://example.com' + path, path + '?debug=1', '/api/providers/other']) {
    assert.throws(() => parseProviderConfig({ 'd1-v12': { baseUrl } }), /local proxy path/);
  }
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(d1V12Available(true, host), true);
    assert.equal(d1V12Available(false, host), false);
  }
  assert.equal(d1V12Available(true, 'example.com'), false);

  const provider = createProvider('d1-v12', config);
  const reset = { worldSeed: 48, generation: 7, ladybugSessionId: 'v12-fixture' };
  const decision = { ...reset, decisionKey: 'fixture' };
  const seen: Array<[string, unknown]> = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(init?.redirect, 'error');
    seen.push([String(url), init.body ? JSON.parse(String(init.body)) : undefined]);
    return Response.json({ ready: true, phase: 'ready', index: 0, bioTrace: { regime: 'calm_forage' } });
  };
  try {
    const controller = createDecisionController(provider);
    await refreshDecideStatus(controller);
    assert.equal(controller.ready, true);
    assert.equal(controller.timeoutMs, 20000);
    assert.ok(provider.resetGeneration && provider.decidePayload);
    await provider.resetGeneration(reset);
    assert.deepEqual((await provider.decidePayload(decision, new AbortController().signal)).bioTrace, { regime: 'calm_forage' });
    assert.deepEqual(seen, [[path + '/status', undefined], [path + '/reset', reset], [path + '/decide', decision]]);
  } finally {
    globalThis.fetch = original;
  }
});

test('adapterIdentity accepts v11 chimp-v2 D1 metadata and rejects legacy r15-resources payloads', () => {
  assert.deepEqual(adapterIdentity(D1_IDENTITY), D1_IDENTITY);
  assert.equal(adapterIdentity({ ...D1_IDENTITY, packetVersion: 'r15-resources' }), undefined);
  assert.equal(adapterIdentity({ ...D1_IDENTITY, sha256: 'short' }), undefined);
  assert.equal(adapterIdentity({ ...D1_IDENTITY, memoryMode: 'unknown' }), undefined);
  assert.equal(adapterIdentity({ ...D1_IDENTITY, bioPlasticity: 'yes' }), undefined);
  assert.equal(adapterIdentity({ adapter: 'r16-agg-s7', sha256: 'a'.repeat(64), packetVersion: 'r15-resources' }), undefined);
});

test('d1Provider sends canonical chimp-v2 packets to /status, /decide, /decide_batch, and /reset', async () => {
  const original = globalThis.fetch;
  const calls: { url: string; method: string; body?: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ url: String(url), method: init?.method ?? 'GET', body });
    const u = String(url);
    if (u.endsWith('/status')) {
      return Response.json({
        ready: true,
        phase: 'ready',
        model: D1_IDENTITY.model,
        device: 'mps',
        identity: D1_IDENTITY,
        memory: { mode: 'context', places: 12, peers: 18, species: 6, episodes: 42, context_injections: 9, consolidations: 1 },
      });
    }
    if (u.endsWith('/reset')) return Response.json({ ok: true });
    if (u.endsWith('/decide')) return Response.json({ error: 'busy', phase: 'ready' }, { status: 429 });
    if (u.endsWith('/decide_batch')) {
      const items = (body?.items as unknown[]) ?? [];
      return Response.json({
        answers: items.map(() => ({ index: 0, choice: 'c0', probabilities: [0.7, 0.3], memorySummary: 'Fed at Ficus mucuso earlier' })),
        batchSize: items.length,
        latencyMs: 18.5,
        identity: D1_IDENTITY,
      });
    }
    return Response.json({ error: 'not found' }, { status: 404 });
  }) as typeof fetch;

  try {
    const provider = d1Provider(() => 'http://127.0.0.1:8765');
    const st = await provider.status();
    assert.equal(st.ready, true);
    assert.equal(st.device, 'mps');
    assert.deepEqual(st.identity, D1_IDENTITY);
    assert.equal(st.memory?.episodes, 42);

    await provider.reset?.(211);
    assert.equal(calls.at(-1)?.url, 'http://127.0.0.1:8765/reset');
    assert.deepEqual(calls.at(-1)?.body, { seed: 211 });

    const ctx = worldContext();
    await assert.rejects(
      provider.decide(ctx, new AbortController().signal),
      e => e instanceof ProviderError && e.status === 429 && e.phase === 'ready',
    );
    const decideBody = calls.at(-1)?.body as Record<string, unknown>;
    assert.equal((decideBody.packet as Record<string, unknown>).version, PACKET_V2_VERSION);

    const batch = await provider.decideBatch!([
      {
        reqId: 1,
        chimpId: ctx.chimpId,
        tick: 12,
        timeH: ctx.time,
        stage: 'kind',
        numOptions: ctx.candidates.length,
        packet: (decideBody.packet as never),
        context: ctx,
      },
    ], new AbortController().signal);
    assert.equal(batch.answers.length, 1);
    assert.equal(batch.answers[0].memorySummary, 'Fed at Ficus mucuso earlier');
  } finally {
    globalThis.fetch = original;
  }
});

test('replayProvider parses bundle, reconstructs probabilities, handles out-of-order same-tick lookup, and ends cleanly', async () => {
  const probs = reconstructProbabilities([[2, 0.6], [0, 0.25]], 4, 2);
  assert.equal(probs.length, 4);
  assert.ok(Math.abs(probs.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.ok(probs[2] > probs[0] && probs[0] > probs[1]);

  const bundle: ReplayBundle = {
    format: REPLAY_FORMAT,
    seed: 211,
    profile: 'field',
    paramsHash: '0123456789abcdef',
    horizonDays: 1,
    endTick: 10,
    minAge: 0,
    flatMenu: false,
    phaseMenu: false,
    temperature: 0.8,
    identity: D1_IDENTITY,
    summary: { decisions: 2, fallbacks: 0 },
    decisions: [
      { tick: 4, chimpId: 1, stage: 'kind', optionIndex: 1, action: 'forage', targetName: 'Ficus mucuso', memorySummary: 'Ripe figs remembered', topProbs: [[1, 0.72], [0, 0.28]], numOptions: 2, inputTokens: 145 },
      { tick: 4, chimpId: 2, stage: 'kind', optionIndex: 0, action: 'rest', targetName: '', memorySummary: 'Resting with troop', topProbs: [[0, 0.81], [1, 0.19]], numOptions: 2, inputTokens: 132 },
    ],
  };

  const parsed = parseReplayBundle(bundle);
  assert.equal(parsed.decisions.length, 2);
  const rp = replayProvider(() => 'replays/unused.json', parsed);
  const st = await rp.status();
  assert.equal(st.ready, true);
  assert.equal(st.device, 'replay');
  assert.deepEqual(st.identity, D1_IDENTITY);

  const ctx = worldContext();
  // Ask chimp 2 first, then chimp 1 on the same tick — both resolve cleanly without desync.
  const ans2 = await rp.decide(ctx, new AbortController().signal, {
    chimpId: 2, tick: 4, timeH: 0, stage: 'kind', numOptions: 2, packet: {} as never, context: ctx,
  });
  assert.equal(ans2.index, 0);
  assert.equal(ans2.memorySummary, 'Resting with troop');

  const ans1 = await rp.decide(ctx, new AbortController().signal, {
    chimpId: 1, tick: 4, timeH: 0, stage: 'kind', numOptions: 2, packet: {} as never, context: ctx,
  });
  assert.equal(ans1.index, 1);
  assert.equal(ans1.memorySummary, 'Ripe figs remembered');
  assert.equal(rp.getProgress()?.replayedDecisions, 2);

  // Past endTick reports replayFinished cleanly.
  const endAns = await rp.decide(ctx, new AbortController().signal, {
    chimpId: 1, tick: 10, timeH: 0, stage: 'kind', numOptions: 2, packet: {} as never, context: ctx,
  });
  assert.equal(endAns.replayFinished, true);
  assert.equal(rp.isFinished(10), true);

  // Restart rewinds cleanly.
  rp.restart();
  assert.equal(rp.isFinished(0), false);
  assert.equal(rp.getProgress()?.replayedDecisions, 0);
});

test('switching between d1 and replay providers fences old readiness and aborts in-flight calls', async () => {
  const old = fakeProvider('d1');
  let completeStatus!: (s: { ready: boolean; phase: string; identity?: AdapterIdentity }) => void;
  old.status = () => new Promise(resolve => { completeStatus = resolve; });
  const controller = createDecisionController(old);
  const refresh = refreshDecideStatus(controller);

  const next = fakeProvider('d1');
  setDecisionProvider(controller, next);
  completeStatus({ ready: true, phase: 'ready', identity: D1_IDENTITY });
  await refresh;
  assert.equal(controller.ready, false);

  await refreshDecideStatus(controller);
  assert.equal(controller.ready, true);

  const w = createWorld(48);
  const c = w.chimps.find(ch => ch.alive && ch.stage === 'adult')!;
  let completeDecision!: (a: { index: number; probabilities: number[]; identity: AdapterIdentity }) => void;
  let aborted = false;
  next.decide = (_ctx, signal) => new Promise(resolve => {
    signal.addEventListener('abort', () => { aborted = true; });
    completeDecision = resolve;
  });
  enforcePopulationModel(controller, w);
  for (let n = 0; n < 120 && c.awaitingDecisionSince === null; n++) tickWorld(w);
  for (const o of w.chimps) if (o.id !== c.id) o.awaitingDecisionSince = null;

  pumpDecisions(controller, w, c.id);
  assert.equal(controller.busy, true);

  const options = buildLegalRequest(w, c, { phaseMenu: false, flat: false }).options;
  setDecisionProvider(controller, fakeProvider('replay'));
  completeDecision({ index: 0, probabilities: options.map((_, i) => (i === 0 ? 1 : 0)), identity: D1_IDENTITY });
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(aborted, true);
  assert.equal(controller.applied, 0);
  assert.equal(controller.busy, false);
  assert.equal(controller.provider, 'replay');
});

test('live web runtime, provider, and UI files contain zero legacy GLiNER/jev/r15 or resolveByRules fallback code', () => {
  const root = resolve('.');
  const uiFiles = readdirSync(resolve(root, 'src/ui'))
    .filter(f => f.endsWith('.ts'))
    .map(f => `src/ui/${f}`);
  const liveFiles = [
    'src/main.ts',
    'src/decision.ts',
    'src/providers/types.ts',
    'src/providers/config.ts',
    'src/providers/http.ts',
    'src/providers/replay.ts',
    'src/providers/index.ts',
    'src/drive/world.ts',
    'src/drive/kernel.ts',
    'src/drive/app.ts',
    'src/drive/loop.ts',
    'public/decision-providers.json',
    'index.html',
    ...uiFiles,
  ];
  const bannedPatterns: [string, RegExp][] = [
    ['GLiNER2.5-Decide-ONNX', /GLiNER2\.5-Decide-ONNX/i],
    ['Browser GLiNER', /Browser GLiNER/i],
    ['Server GLiNER', /Server GLiNER/i],
    ['Jev API', /\bJev API\b|\bprovider\s*===\s*['"]jev['"]/i],
    ['r15-resources', /r15-resources|createR15Handler|\/api\/providers\/r15/i],
    ['browser.worker', /browser\.worker/],
    ['model-loader', /model-loader/],
    ['resolveByRules import/call', /\bimport\b[^;]*resolveByRules|\bresolveByRules\s*\(/],
  ];

  for (const rel of liveFiles) {
    const content = readFileSync(resolve(root, rel), 'utf8');
    // Strip single-line comments when checking resolveByRules( so explanatory comments ("Never calls resolveByRules()") are allowed
    const codeOnly = content.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [name, rx] of bannedPatterns) {
      const target = name === 'resolveByRules import/call' ? codeOnly : content;
      assert.equal(rx.test(target), false, `Forbidden legacy reference "${name}" found in ${rel}`);
    }
  }
});
