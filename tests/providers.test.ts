import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { endorAvailable, DEFAULT_PROVIDER_CONFIG, parseProviderConfig, providerSelection } from '../src/providers/config';
import { httpProvider } from '../src/providers/http';
import { PROVIDERS, type ProviderId, ProviderError, type DecisionProvider } from '../src/providers/types';
import { encodeGliner, softmax } from '../src/providers/encoding';
import { createDecisionController, enforcePopulationModel, setDecisionProvider, refreshDecideStatus, pumpDecisions, startLocalModel, buildRequest } from '../src/decision';
import { createWorld, tickWorld } from '../src/simulation';
import { jevHandler } from '../server/jev';
import { endorHandler } from '../server/endor';
import { buildLegalRequest, flatContextError } from '../src/sim/legal';
import { interrupt } from '../src/sim/events';
import workingBase from '../data/presets/M6-W50.json';
import { ix } from '../src/sim/state';

const worldContext = () => { const w = createWorld(48); const c = w.chimps.find(c => c.alive && c.stage === 'adult')!; return buildRequest(w, c).context; };
const fakeProvider = (id: ProviderId = 'browser'): DecisionProvider => ({ id, label: id,
  async status() { return { ready: true, phase: 'ready' }; }, async start() {}, async decide() { return {}; } });

test('static builds default to browser; development defaults to server; URL, build, saved and file choices override', () => {
  assert.equal(providerSelection(parseProviderConfig({}), true), 'browser');
  const cfg = parseProviderConfig({ default: 'auto' });
  assert.equal(providerSelection(cfg, false), 'browser'); assert.equal(providerSelection(cfg, true), 'server');
  assert.equal(providerSelection(cfg, false, 'server', 'jev', 'browser'), 'server');
  assert.equal(providerSelection(cfg, false, null, 'jev', 'server'), 'server');
  assert.equal(providerSelection(cfg, false, null, 'jev'), 'jev');
  assert.equal(providerSelection(parseProviderConfig({ default: 'jev' }), false), 'jev');
  assert.equal(providerSelection(cfg, false, 'invalid'), 'browser');
});

test('config validates endpoint protocols, browser options and provider ids without accepting credentials', () => {
  assert.equal(parseProviderConfig({ server: { baseUrl: 'https://example.com/api/decide/' } }).server.baseUrl, 'https://example.com/api/decide');
  for (const value of ['//example.com/api', 'javascript:alert(1)', 'https://secret@example.com/api', '/api?token=secret'])
    assert.throws(() => parseProviderConfig({ jev: { baseUrl: value } }));
  assert.throws(() => parseProviderConfig({ default: 'missing' }));
  assert.throws(() => parseProviderConfig({ browser: { device: 'mps' } }));
  assert.equal(DEFAULT_PROVIDER_CONFIG.browser.dtype, 'auto');
});

test('HTTP provider sends only the percept and preserves phase/rate-limit errors', async () => {
  const original = globalThis.fetch; const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (url, init) => { calls.push({ url: String(url), init });
    return String(url).endsWith('/status') ? Response.json({ ready: true, phase: 'ready', identity: { device: 'mps' } })
      : Response.json({ error: 'busy', phase: 'ready' }, { status: 429 }); }) as typeof fetch;
  try {
    const provider = httpProvider('server', () => 'https://example.com/decide');
    assert.equal((await provider.status()).device, 'mps');
    const ctx = worldContext();
    await assert.rejects(provider.decide(ctx, new AbortController().signal), e => e instanceof ProviderError && e.status === 429 && e.phase === 'ready');
    assert.deepEqual(JSON.parse(String(calls[1].init?.body)), ctx);
    assert.equal(calls[1].url, 'https://example.com/decide/decide');
  } finally { globalThis.fetch = original; }
});

test('switching providers discards old readiness and pending model answers', async () => {
  const old = fakeProvider('server'); let completeStatus!: (s: { ready: boolean; phase: string }) => void;
  old.status = () => new Promise(resolve => { completeStatus = resolve; });
  const controller = createDecisionController(old); const refresh = refreshDecideStatus(controller);
  const next = fakeProvider(); setDecisionProvider(controller, next);
  completeStatus({ ready: true, phase: 'ready' }); await refresh;
  assert.equal(controller.provider, 'browser'); assert.equal(controller.ready, false);
  await refreshDecideStatus(controller); assert.equal(controller.ready, true);
  const w = createWorld(48), c = w.chimps.find(c => c.alive && c.stage === 'adult')!;
  let completeDecision!: (a: { index: number; probabilities: number[] }) => void;
  let aborted = false;
  next.decide = (_ctx, signal) => new Promise(resolve => { signal.addEventListener('abort', () => { aborted = true; }); completeDecision = resolve; });
  enforcePopulationModel(controller, w);
  for (let n = 0; n < 120 && c.awaitingDecisionSince === null; n++) { tickWorld(w); }
  for (const o of w.chimps) if (o.id !== c.id) o.awaitingDecisionSince = null;
  pumpDecisions(controller, w, c.id);
  assert.equal(controller.busy, true);
  const options = buildRequest(w, c).options;
  setDecisionProvider(controller, fakeProvider('jev'));
  completeDecision({ index: 0, probabilities: options.map((_, i) => i === 0 ? 1 : 0) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(aborted, true); assert.equal(controller.applied, 0); assert.equal(controller.busy, false);
  assert.equal(controller.provider, 'jev');
});

test('browser encoding uses whole schema strings, wordwise lowercase state, markers and no silent truncation', () => {
  const pieces: string[] = [];
  const encode = (s: string) => { pieces.push(s); return [pieces.length]; };
  const result = encodeGliner('Hi, https://EXAMPLE.com!', [{ prompt: 'Team?', labels: { Billing: 'charges', Other: null } }], encode);
  assert.deepEqual(result.markerPositions, [4, 6]);
  assert.deepEqual(pieces.slice(0, 10), ['(', '[P]', 'Team? [DESCRIPTION] Billing: charges', '(', '[L]', 'Billing', '[L]', 'Other', ')', ')']);
  assert.deepEqual(pieces.slice(11), ['hi', ',', 'https://example.com!']);
  assert.throws(() => encodeGliner('too long', [{ prompt: 'Team?', labels: { a: null, b: null } }], () => [1], 3), /rather than truncating/);
  const probabilities = softmax([1001, 1000]); assert.ok(Math.abs(probabilities.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.throws(() => softmax([NaN]));
});

test('Jev gateway validates the boundary, maps descriptive choices, bounds calls and keeps secrets on the server', async () => {
  let calls = 0;
  const handler = jevHandler({ enabled: true, apiKey: 'test-secret', model: 'jev-latest', maxCalls: 1,
    fetch: (async (_url, init) => { calls++; assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer test-secret');
      const request = JSON.parse(String(init?.body)); const keys = Object.keys(request.questions.action.criteria);
      return Response.json({ model: 'jev-test', answers: { action: { type: 'choice', choice: keys[1], probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 1 ? 1 : 0])) } }, usage: { input_tokens: 42 } }); }) as typeof fetch });
  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end(); }); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/api/providers/jev`;
  try {
    assert.equal((await (await fetch(url + '/status')).json()).ready, true);
    const bad = await fetch(url + '/decide', { method: 'POST', body: JSON.stringify({ instructions: 'arbitrary prompt' }) }); assert.equal(bad.status, 400); assert.equal(calls, 0);
    const origin = await fetch(url + '/decide', { method: 'POST', headers: { Origin: 'https://other.example' }, body: '{}' }); assert.equal(origin.status, 403);
    const answer = await (await fetch(url + '/decide', { method: 'POST', body: JSON.stringify(worldContext()) })).json();
    assert.equal(answer.index, 1); assert.equal(answer.inputTokens, 42); assert.equal(answer.device, 'api'); assert.equal(calls, 1);
    const status = await (await fetch(url + '/status')).json(); assert.equal(status.ready, false); assert.match(status.error, /budget exhausted/);
    assert.equal(JSON.stringify(status).includes('test-secret'), false);
    assert.equal((await fetch(url + '/decide', { method: 'POST', body: JSON.stringify(worldContext()) })).status, 503);
    assert.equal(calls, 1);
  } finally { await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); }
});

test('Endor selection stays local, accepts only the proxy path and restores normal deadlines', () => {
  assert.equal(new Set(PROVIDERS.map(p => p.id)).size, 5);
  const path = '/api/providers/endor';
  const cfg = parseProviderConfig({ endor: { baseUrl: path + '/' } });
  assert.equal(cfg.endor.baseUrl, path);
  assert.equal(providerSelection(cfg, true, 'endor', 'server', 'browser'), 'endor');
  assert.equal(providerSelection(cfg, true, null, 'endor'), 'endor');
  for (const baseUrl of ['https://example.com' + path, '/api/providers/other', '//evil', path + '?', path + '#', path + '//', '/\\evil'])
    assert.throws(() => parseProviderConfig({ endor: { baseUrl } }));
  assert.throws(() => parseProviderConfig({ endor: { baseUrl: path, model: 'override' } }));
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.equal(endorAvailable(true, host), true);
    assert.equal(endorAvailable(false, host), false);
  }
  assert.equal(endorAvailable(true, 'elsewhere.example'), false);
  const d = createDecisionController(fakeProvider('endor'));
  assert.equal(d.timeoutMs, 17000);
  assert.equal(d.model, 'Endor model pending');
  setDecisionProvider(d, fakeProvider('server'));
  assert.equal(d.timeoutMs, 6000);
  d.timeoutMs = 123;
  setDecisionProvider(d, fakeProvider('jev'));
  assert.equal(d.timeoutMs, 123);
  setDecisionProvider(d, fakeProvider('r15'));
  assert.equal(d.timeoutMs, 22000);
});

function parked(provider = fakeProvider('endor')) {
  const d = createDecisionController(provider), w = createWorld(48, { profile: 'compressed' });
  for (let i = 0; i < 299; i++) tickWorld(w);
  const c = w.chimps.find(c => c.age >= 12)!;
  enforcePopulationModel(d, w);
  for (const ch of w.chimps) ch.awaitingDecisionSince = null;
  c.awaitingDecisionSince = w.time;
  d.ready = true;
  const req = buildLegalRequest(w, c, { flat: true, phaseMenu: false });
  assert.ok(req.options.length > 1);
  assert.equal(flatContextError(req.context), '');
  const index = req.options.length - 1;
  const answer = { index, choice: 'c' + index, probabilities: req.options.map((_, j) => Number(j === index)) };
  return { w, c, d, req, answer, provider };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('compressed Endor application sends the exact flat menu once and fails closed on invalid contexts', async () => {
  const { w, c, d, req, answer, provider } = parked();
  let sent: unknown;
  provider.decide = async ctx => { sent = ctx; return answer; };
  pumpDecisions(d, w, c.id);
  await flush();
  assert.deepEqual(sent, req.context);
  assert.equal(d.traces[0].rulesIndex, -1);
  assert.equal(d.traces[0].resourceCalls, undefined);
  assert.deepEqual([d.calls, d.applied, d.backoffUntil], [1, 1, 0]);
  const pick = req.options[answer.index];
  assert.deepEqual([c.action, c.targetId], [pick.action, pick.targetId]);

  const other = parked();
  const peer = other.w.chimps.find(ch => ch.id !== other.c.id && ch.alive)!;
  other.c.name = '';
  peer.awaitingDecisionSince = other.w.time;
  let network = 0;
  other.provider.decide = async () => { network++; return {}; };
  pumpDecisions(other.d, other.w, other.c.id);
  // Fail-closed: invalid context pauses the controller instead of falling back to rules.
  assert.equal(other.c.awaitingDecisionSince, other.w.time);
  assert.equal(peer.awaitingDecisionSince, other.w.time);
  assert.match(other.d.traces[0].discardedReason, /invalid flat context/);
  assert.match(other.d.pausedReason, /invalid flat context/);
  assert.deepEqual([network, other.d.calls, other.d.backoffUntil, other.d.discarded], [0, 0, 0, 1]);
});

test('real local HTTP adapter applies valid flat choice and fails closed when proxy budget exhausts', async () => {
  let attempts = 0;
  const handler = endorHandler({ enabled: true, apiKey: 'fake', model: 'test-model', maxCalls: 1, fetch: async (_, init) => {
    attempts++;
    const keys = Object.keys(JSON.parse(String(init?.body)).questions.action.criteria);
    return Response.json({ answers: { action: { type: 'choice', choice: keys.at(-1),
      probabilities: Object.fromEntries(keys.map((k, i) => [k, Number(i === keys.length - 1)])) } } });
  } });
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.method + ' ' + req.url);
    void handler(req, res, () => res.end());
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  try {
    const provider = httpProvider('endor', () => `http://127.0.0.1:${addr.port}/api/providers/endor`);
    const { d, w, c, req, answer } = parked(provider);
    assert.equal(provider.label, 'Endor');
    await startLocalModel(d);
    assert.equal(d.ready, true);
    assert.equal(d.model, 'test-model');
    for (let i = 0; i < 2; i++) {
      c.awaitingDecisionSince = w.time;
      pumpDecisions(d, w, c.id);
      for (let j = 0; j < 100 && d.busy; j++) await new Promise(resolve => setTimeout(resolve, 5));
      if (!i) {
        assert.equal(c.awaitingDecisionSince, null);
        assert.deepEqual([c.action, c.targetId], [req.options[answer.index].action, req.options[answer.index].targetId]);
      } else {
        // Exhausted proxy pauses fail-closed with zero silent rules takeover.
        assert.equal(c.awaitingDecisionSince, w.time);
        assert.ok(d.pausedReason.length > 0);
      }
    }
    assert.deepEqual(paths, ['POST /api/providers/endor/start', 'GET /api/providers/endor/status',
      'POST /api/providers/endor/decide', 'POST /api/providers/endor/decide']);
    assert.deepEqual([attempts, d.calls, d.applied, d.ready], [1, 2, 1, false]);
  } finally { server.closeAllConnections(); server.close(); }
});

test('Endor refusal, invalid probabilities, inconsistent answer and timeout fail closed without rules fallback', async () => {
  for (const problem of [400, 429, 503, 'sum', 'conflict', 'timeout', 'disabled']) {
    const { w, c, d, provider, answer } = parked();
    let signal: AbortSignal | undefined;
    provider.decide = async (_, abort) => {
      signal = abort;
      if (typeof problem === 'number') throw new ProviderError('unavailable', problem);
      if (problem === 'timeout') return new Promise(() => {});
      return problem === 'sum' ? { ...answer, probabilities: answer.probabilities.map(() => 1) } : { ...answer, choice: 'c0' };
    };
    if (problem === 'disabled') {
      d.ready = false;
      provider.status = async () => ({ ready: false, phase: 'stopped', error: 'Endor proxy disabled' });
    }
    const now = Date.now();
    pumpDecisions(d, w, c.id, now);
    if (problem === 'timeout') {
      pumpDecisions(d, w, c.id, now + 17000);
      assert.equal(signal?.aborted, true);
    }
    await flush();
    pumpDecisions(d, w, c.id, now + 1);
    assert.deepEqual([c.awaitingDecisionSince, d.busy, d.applied], [w.time, false, 0]);
    assert.equal(d.calls, problem === 'disabled' ? 0 : 1);
    if (problem === 429) {
      assert.ok(d.backoffUntil >= now + 10000);
    } else {
      assert.ok(d.pausedReason.length > 0);
    }
  }
});

test('Endor never retries an old version or applies across an interrupt, world or provider change', async () => {
  for (const change of ['interrupt', 'world', 'provider']) {
    const { w, c, d, provider, answer } = parked();
    const gate = Promise.withResolvers<typeof answer>();
    provider.decide = () => gate.promise;
    pumpDecisions(d, w, c.id);
    if (change === 'interrupt') interrupt(w, c, 'test', true);
    if (change === 'world') pumpDecisions(d, createWorld(7), c.id);
    if (change === 'provider') setDecisionProvider(d, fakeProvider());
    gate.resolve(answer);
    await flush();
    assert.deepEqual([d.applied, d.revalidated, d.busy], [0, 0, false]);
    if (change === 'interrupt') assert.equal(c.awaitingDecisionSince, w.time);
  }
});

test('Endor applies the only concrete option directly without a provider submission or rules fallback', () => {
  const w = createWorld(48, { profile: 'field', params: { ...workingBase, resourceTargets: 0 } });
  const [c, carer] = w.chimps;
  c.age = 0.4; c.motherId = -1; c.stage = 'infant'; c.memory = [];
  c.action = 'nest'; c.targetId = w.trees[0].id;
  c.nest = { treeId: c.targetId, position: w.trees[0].position };
  Object.assign(ix(c), { weaned: false, caretaker: carer.id, seen: [], trees: [], phase: 2 });
  carer.action = 'rest';
  const d = createDecisionController(fakeProvider('endor'));
  d.ready = true;
  enforcePopulationModel(d, w);
  for (const ch of w.chimps) ch.awaitingDecisionSince = null;
  c.awaitingDecisionSince = w.time;
  pumpDecisions(d, w, c.id);
  assert.deepEqual([c.action, c.targetId, c.awaitingDecisionSince], ['follow', carer.id, null]);
  assert.deepEqual([d.busy, d.calls, d.applied, d.singleOptions], [false, 0, 1, 1]);
  assert.equal(d.traces[0].source, 'single-legal-option');
});
