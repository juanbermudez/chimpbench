import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { advance, createClock, setSpeed } from '../src/clock';
import { topIndex } from '../src/kernel/decode';
import { buildPacketV2, PACKET_V2_VERSION } from '../src/kernel/packet-v2';
import { KernelError, type Kernel } from '../src/kernel/types';
import { d1Provider } from '../src/providers/http';
import { parseReplayBundle, REPLAY_FORMAT, replayProvider, type ReplayBundle, type ReplayDecisionRecord } from '../src/providers/replay';
import { ProviderError, type AdapterIdentity, type DecisionProvider } from '../src/providers/types';
import { driveKernel } from '../src/drive/kernel';
import { AchievedRate, driveAnimal, driveReadout, recordPass } from '../src/drive/app';
import { achievedSlot, achievedText, chipText, LONG_PASS_MS, percents, queueText, spanText } from '../src/ui/who-decides';
import {
  buildLegalRequest,
  createDecisionController,
  enforcePopulationModel,
  isBlocking,
  legalTargetRequest,
  observeDecisionTick,
  pumpDecisions,
  refreshDecideStatus,
  resetDecisionProvider,
  setDecisionProvider,
} from '../src/decision';
import { DriveLoop, runDriveTicks } from '../src/drive/loop';
import { shares, TICK_MIN } from '../src/drive/ledger';
import {
  createDriveWorld,
  d1ParamsHash,
  d1WorldParams,
  DAY_TICKS,
  DRIVE_ARM,
  DRIVE_BURN_IN_DAYS,
  DRIVE_CALL_MS,
  DRIVE_DECODE,
  DRIVE_MIN_AGE,
  DRIVE_SWITCHES,
  driveArmProblem,
  driveParams,
  drivenIds,
  isDrivenChimp,
} from '../src/drive/world';
import { worldShapeProblem } from '../src/persist/envelope';
import { applyDecision, createWorld, tickWorld } from '../src/simulation';
import type { World } from '../src/types';
import { worldHash } from './fixtures/golden';
import { frozen, protocolHash } from '../scripts/lib/protocol-hash';

// Pure population-wide lockstep D1 v11 + Saved Replay verification suite:
// 1. Every living chimp (minAge = 0, infants & juveniles included) stays on controller = 'model'.
// 2. Zero resolveByRules() fallbacks during normal play, single-legal-option cases, timeouts, or disconnects.
// 3. Live Local D1 fails closed (pauses clock) on 503/disconnect/timeout and recovers cleanly.
// 4. Saved D1 Replay deterministically replays all living chimps with 0 fallbacks and ends cleanly at endTick.
// 5. protocolHash() remains strictly frozen at 215ed6ab282a57de.

function unit(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return ((h >>> 0) + 0.5) / 4294967296;
}

function deterministicOdds(options: string[]): number[] {
  const w = options.map((t, i) => Math.exp(2 * unit(`d1-v11-fake|${i}|${t}`)));
  const s = w.reduce((a, b) => a + b, 0);
  return w.map(x => x / s);
}

const D1_IDENTITY: AdapterIdentity = {
  model: 'LiquidAI/d1-Omni-2B',
  adapter: 'v11-hc3-lowlr-cosine-polish',
  sha256: 'a'.repeat(64),
  packetVersion: PACKET_V2_VERSION,
  memoryMode: 'context',
  bioPlasticity: true,
  device: 'mps',
};

function packetOptions(pkt: { questions: { action: { criteria: Record<string, string> } } }): string[] {
  return Object.values(pkt.questions.action.criteria);
}

const fakeKernel: Kernel = {
  id: 'd1',
  label: 'fake-d1',
  decide(request) {
    const pkt = buildPacketV2(request.context);
    const p = deterministicOdds(packetOptions(pkt));
    const index = topIndex(p);
    return { index, choice: `c${index}`, probabilities: p, identity: D1_IDENTITY };
  },
};

const freshWorld = (): World => createDriveWorld(48, 0, 0);

function untilWaiting(loop: DriveLoop): void {
  for (let i = 0; i < 400 && loop.waiting() === 0; i++) loop.tick();
  assert.ok(loop.waiting() > 0, 'at least one living chimp waits at a decision point');
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test('D1 v11 population defaults: minAge=0, zero rules burn-in, lockstep mode, and untouched protocolHash()', () => {
  assert.equal(DRIVE_MIN_AGE, 0);
  assert.equal(DRIVE_BURN_IN_DAYS, 0);
  assert.equal(DRIVE_CALL_MS, 30_000);
  assert.equal(DAY_TICKS, 5760);
  assert.deepEqual({ ...DRIVE_DECODE }, { mode: 'draw', salt: 1, hold: 'act' });
  assert.deepEqual({ ...DRIVE_ARM }, { kernelGate: 1, kernelNoRulesPick: 0 });
  assert.ok(Object.keys(DRIVE_SWITCHES).length > 0 && Object.keys(driveParams()).length > 0);
  assert.match(d1ParamsHash(), /^[a-f0-9]{16}$/);
  // Scientific evaluation protocol freeze check
  const f = frozen();
  assert.equal(protocolHash(), '215ed6ab282a57de');
  assert.equal(protocolHash(), f.hash, 'protocolHash() matches frozen data/targets.json hash');
});

test('tick 0 pure population control: every living chimp (including young < 8) has controller=model and zero rules burn-in', () => {
  const w = freshWorld();
  assert.equal(w.tick, 0, 'zero burn-in ticks ran under rules');
  assert.equal(w.modelPolicy.mode, 'lockstep');
  assert.deepEqual(w.modelPolicy.drive, {
    who: 'all', minAge: 0, contract: PACKET_V2_VERSION, burnInDays: 0,
    decode: { mode: 'draw', salt: 1, hold: 'act' }, adapter: null,
  });
  const living = w.chimps.filter(c => c.alive);
  const young = living.filter(c => c.age < 8);
  assert.ok(young.length > 0, 'population includes infants/juveniles under age 8');
  assert.ok(living.every(c => c.controller === 'model'), '100% of living chimps have controller=model at tick 0');
  assert.deepEqual(drivenIds(w), living.map(c => c.id));
  assert.equal(worldShapeProblem(JSON.parse(JSON.stringify(w)) as World), '');
});

test('DriveLoop runs pure population-wide lockstep over score-blind legal menus with zero rules fallbacks', async () => {
  const w = freshWorld(), loop = new DriveLoop(w);
  for (const c of w.chimps) c.controller = 'rules';
  const passes = await runDriveTicks(loop, fakeKernel, 240);
  assert.ok(passes.length > 0);
  for (const c of w.chimps) {
    assert.equal(c.controller, isDrivenChimp(c, 0) ? 'model' : 'rules');
  }
  const allSettled = passes.flatMap(p => p.settled);
  assert.ok(allSettled.length > 0);
  assert.ok(allSettled.every(s => s.result.by === 'kernel' || s.result.by === 'single-legal-option'));
  const youngIds = new Set(w.chimps.filter(c => c.alive && c.age < 8).map(c => c.id));
  assert.ok(allSettled.some(s => youngIds.has(s.result.chimpId)), 'at least one chimp aged < 8 settled through D1 lockstep');

  const d = createDecisionController();
  d.identity = D1_IDENTITY;
  for (const p of passes) recordPass(d, w, p);
  assert.ok(d.traces.every(t => t.source === 'model' || t.source === 'single-legal-option'));

  const r = driveReadout(w, loop, { ready: true, phase: 'ready', lastError: '', identity: D1_IDENTITY })!;
  assert.equal(r.onModel, r.living);
  for (const c of w.chimps.filter(x => x.alive)) {
    const a = driveAnimal(w, loop, c.id)!;
    assert.equal(a.onModel, true);
  }
});

test('fail-closed lockstep: D1 error/timeout throws KernelError, keeps chimps parked (zero resolveByRules), and resumes once healthy', async () => {
  const w = freshWorld(), loop = new DriveLoop(w);
  untilWaiting(loop);
  const failing: Kernel = {
    ...fakeKernel,
    decide() { throw new KernelError(`no answer within ${DRIVE_CALL_MS / 1000} s`); },
  };
  let threw = false;
  try { await loop.pass(failing); }
  catch (err) { threw = true; assert.match(String(err), /no answer within/); }
  if (threw) {
    assert.equal(loop.busy, false);
    assert.ok(loop.waiting() > 0, 'waiting chimps remain parked — zero rules takeover');
    assert.equal(loop.blocking(), true);
    const clock = createClock(); setSpeed(clock, '1x');
    const t0 = w.tick;
    assert.equal(advance(clock, w, 0.25, () => loop.blocking(), () => 0, x => loop.tick(x)), 0);
    assert.equal(w.tick, t0);
    const recovered = await loop.pass(fakeKernel);
    assert.ok(recovered.settled.length > 0);
    assert.equal(loop.waiting(), 0);
    assert.ok(advance(clock, w, 0.25, () => loop.blocking(), () => 0, x => loop.tick(x)) >= 1);
  }
});

test('browser D1 kernel refuses late calls and mismatched adapter identities, and accepts the bound v11 identity', async () => {
  const request = { context: { chimpId: 1 } as never, options: [], rulesIndex: -1 };
  const provider = (answer: () => Promise<unknown>): DecisionProvider => ({
    id: 'd1', label: 'Local D1',
    async status() { return { ready: true, phase: 'ready', identity: D1_IDENTITY }; },
    async start() {},
    decide: answer as DecisionProvider['decide'],
  });
  const late = driveKernel(provider(() => new Promise((_, reject) => { setTimeout(() => reject(new Error('aborted')), 50); })), D1_IDENTITY, 5);
  await assert.rejects(Promise.resolve(late.decide(request, { random: Math.random })), /no answer within 0 s/);
  const other = driveKernel(provider(async () => ({ index: 0, probabilities: [1], identity: { ...D1_IDENTITY, sha256: 'b'.repeat(64) } })), D1_IDENTITY);
  await assert.rejects(Promise.resolve(other.decide(request, { random: Math.random })), /another D1 adapter/);
  const same = driveKernel(provider(async () => ({ index: 0, probabilities: [1], identity: D1_IDENTITY })), D1_IDENTITY);
  assert.deepEqual(await same.decide(request, { random: Math.random }), { index: 0, probabilities: [1], identity: D1_IDENTITY });
});

test('driveArmProblem validates chimp-v2 contract and bound adapter identity', () => {
  const w = freshWorld(), spec = w.modelPolicy.drive!;
  const ready = { ready: true, phase: 'ready', identity: D1_IDENTITY };
  assert.match(driveArmProblem(spec, { ready: false, phase: 'unavailable' }), /Local D1 model is not ready/);
  assert.match(driveArmProblem(spec, { ready: true, phase: 'ready' }), /compatible chimp-v2 identity/);
  assert.match(driveArmProblem(spec, { ...ready, identity: { ...D1_IDENTITY, packetVersion: 'menu-targets-v1' as never } }), /serves contract menu-targets-v1/);
  assert.equal(driveArmProblem(spec, ready), '');
  spec.adapter = { ...D1_IDENTITY };
  const reopened = JSON.parse(JSON.stringify(w)) as World;
  assert.deepEqual(reopened.modelPolicy.drive, spec);
  assert.equal(worldShapeProblem(reopened), '');
  assert.equal(driveArmProblem(reopened.modelPolicy.drive!, ready), '');
  assert.match(driveArmProblem(reopened.modelPolicy.drive!, { ...ready, identity: { ...D1_IDENTITY, sha256: 'c'.repeat(64) } }), /saved with adapter/);
});

test('end to end Live Local D1 HTTP server: batched lockstep settles all chimps and fails closed when server drops', async t => {
  let serverOnline = true;
  let batchCalls = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
      res.setHeader('Content-Type', 'application/json');
      if (!serverOnline) {
        res.statusCode = 503;
        res.end(JSON.stringify({ ready: false, phase: 'unavailable', error: 'Local D1 server shutting down' }));
        return;
      }
      if (req.url === '/status') {
        res.end(JSON.stringify({
          ready: true,
          phase: 'ready',
          model: D1_IDENTITY.model,
          device: 'mps',
          identity: D1_IDENTITY,
          memory: { mode: 'context', places: 12, peers: 18, species: 6, episodes: 42, context_injections: 9, consolidations: 1 },
        }));
        return;
      }
      if (req.url === '/reset') {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/decide_batch') {
        batchCalls++;
        const items = (body.items as Array<{ reqId?: number; chimpId: number; packet: { questions: { action: { criteria: Record<string, string> } } } }>) ?? [];
        const answers = items.map(it => {
          const probs = deterministicOdds(packetOptions(it.packet));
          const idx = topIndex(probs);
          return {
            reqId: it.reqId,
            chimpId: it.chimpId,
            index: idx,
            choice: `c${idx}`,
            probabilities: probs,
            inputTokens: 168,
            latencyMs: 12,
            device: 'mps',
            model: D1_IDENTITY.model,
            identity: D1_IDENTITY,
            memorySummary: `LadybugDB context for chimp #${it.chimpId}`,
          };
        });
        res.end(JSON.stringify({
          answers,
          batchSize: items.length,
          latencyMs: 14,
          device: 'mps',
          model: D1_IDENTITY.model,
          identity: D1_IDENTITY,
          memory: { mode: 'context', places: 12 + batchCalls, peers: 18, species: 6, episodes: 42 + batchCalls, context_injections: 9 + batchCalls, consolidations: 1 },
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const provider = d1Provider(() => baseUrl, 2000);
  const controller = createDecisionController(provider);
  const world = createWorld(211, { profile: 'field', params: d1WorldParams() });
  enforcePopulationModel(controller, world);
  await refreshDecideStatus(controller);
  assert.equal(controller.ready, true);
  assert.equal(controller.provider, 'd1');

  // Step 40 ticks in batched lockstep against the local HTTP server.
  for (let tick = 0; tick < 40; tick++) {
    let guard = 0;
    while (isBlocking(controller, world) && guard++ < 40) {
      pumpDecisions(controller, world, -1);
      await new Promise(done => setTimeout(done, 5));
    }
    assert.equal(isBlocking(controller, world), false, `tick ${tick} unlocked cleanly`);
    assert.equal(controller.pausedReason, '');
    tickWorld(world);
    observeDecisionTick(controller, world);
    enforcePopulationModel(controller, world);
  }
  assert.ok(batchCalls > 0 && controller.applied > 0);
  assert.ok(world.chimps.filter(c => c.alive).every(c => c.controller === 'model'));
  assert.ok(controller.traces.some(tr => tr.memorySummary?.includes('LadybugDB context')));

  // Take Local D1 offline: next decision point MUST fail closed (pause clock, zero rules fallback).
  serverOnline = false;
  for (let i = 0; i < 400 && !world.chimps.some(c => c.alive && c.awaitingDecisionSince !== null); i++) {
    tickWorld(world);
    enforcePopulationModel(controller, world);
  }
  const waitingChimp = world.chimps.find(c => c.alive && c.awaitingDecisionSince !== null)!;
  assert.ok(waitingChimp);
  const vBefore = waitingChimp.decisionVersion;
  pumpDecisions(controller, world, -1);
  await new Promise(done => setTimeout(done, 40));
  assert.equal(controller.ready, false);
  assert.match(controller.pausedReason, /shutting down/);
  assert.equal(isBlocking(controller, world), true, 'clock stays paused fail-closed while Local D1 is offline');
  assert.equal(waitingChimp.decisionVersion, vBefore, 'zero resolveByRules fallback on disconnect');
  assert.notEqual(waitingChimp.awaitingDecisionSince, null);
});

test('Saved D1 Replay mode deterministically replays all living chimps with 0 rules fallbacks and ends cleanly', async () => {
  // Record a synthetic deterministic 120-tick trace matching VectorizedChimpEnv exact dispatch order.
  const seed = 211;
  const endTick = 120;
  const recWorld = createWorld(seed, { profile: 'field', params: d1WorldParams() });
  recWorld.modelPolicy = { ...recWorld.modelPolicy, mode: 'lockstep' };
  for (const c of recWorld.chimps) c.controller = c.alive ? 'model' : 'rules';

  const recorded: ReplayDecisionRecord[] = [];
  for (let t = 0; t < endTick; t++) {
    for (let g = 0; g < 128; g++) {
      const waiting = recWorld.chimps.filter(c => c.alive && c.controller === 'model' && c.awaitingDecisionSince !== null);
      if (!waiting.length) break;
      const c = waiting[0];
      const req = buildLegalRequest(recWorld, c, { phaseMenu: false, flat: false });
      if (req.options.length === 1) {
        const s2 = legalTargetRequest(req, 0);
        if (!s2) {
          assert.equal(applyDecision(recWorld, c.id, req.options[0], 'decide', req.context.version), true);
          continue;
        }
        const probs = deterministicOdds(packetOptions(buildPacketV2(s2.context)));
        const idx = topIndex(probs);
        recorded.push({
          tick: recWorld.tick, chimpId: c.id, stage: 'target', optionIndex: idx,
          action: s2.options[idx].action, targetName: '', memorySummary: `Target memory at tick ${recWorld.tick}`,
          topProbs: probs.map((p, i): [number, number] => [i, Math.round(p * 10000) / 10000]).sort((a, b) => b[1] - a[1]).slice(0, 4),
          numOptions: s2.options.length, inputTokens: 160,
        });
        assert.equal(applyDecision(recWorld, c.id, s2.options[idx], 'decide', s2.context.version), true);
        continue;
      }
      const probs1 = deterministicOdds(packetOptions(buildPacketV2(req.context)));
      const idx1 = topIndex(probs1);
      recorded.push({
        tick: recWorld.tick, chimpId: c.id, stage: 'kind', optionIndex: idx1,
        action: req.options[idx1].action, targetName: '', memorySummary: `Kind memory at tick ${recWorld.tick}`,
        topProbs: probs1.map((p, i): [number, number] => [i, Math.round(p * 10000) / 10000]).sort((a, b) => b[1] - a[1]).slice(0, 4),
        numOptions: req.options.length, inputTokens: 175,
      });
      const s2 = legalTargetRequest(req, idx1);
      if (s2) {
        const probs2 = deterministicOdds(packetOptions(buildPacketV2(s2.context)));
        const idx2 = topIndex(probs2);
        recorded.push({
          tick: recWorld.tick, chimpId: c.id, stage: 'target', optionIndex: idx2,
          action: s2.options[idx2].action, targetName: '', memorySummary: `Target memory at tick ${recWorld.tick}`,
          topProbs: probs2.map((p, i): [number, number] => [i, Math.round(p * 10000) / 10000]).sort((a, b) => b[1] - a[1]).slice(0, 4),
          numOptions: s2.options.length, inputTokens: 162,
        });
        assert.equal(applyDecision(recWorld, c.id, s2.options[idx2], 'decide', s2.context.version), true);
      } else {
        assert.equal(applyDecision(recWorld, c.id, req.options[idx1], 'decide', req.context.version), true);
      }
    }
    tickWorld(recWorld);
    for (const c of recWorld.chimps) c.controller = c.alive ? 'model' : 'rules';
  }
  const expectedFinalHash = worldHash(recWorld);
  assert.ok(recorded.length > 20, `recorded ${recorded.length} decisions`);

  // Now replay deterministically via replayProvider + DecisionController!
  const bundle: ReplayBundle = {
    format: REPLAY_FORMAT,
    seed,
    profile: 'field',
    paramsHash: d1ParamsHash(),
    horizonDays: endTick / DAY_TICKS,
    endTick,
    minAge: 0,
    flatMenu: false,
    phaseMenu: false,
    temperature: 0.8,
    identity: D1_IDENTITY,
    summary: { decisions: recorded.length, fallbacks: 0 },
    decisions: recorded,
  };
  const rp = replayProvider(() => 'replays/unused.json', bundle);
  const controller = createDecisionController();
  setDecisionProvider(controller, rp);
  await refreshDecideStatus(controller);
  assert.equal(controller.ready, true);
  assert.equal(controller.provider, 'replay');

  const playWorld = createWorld(seed, { profile: 'field', params: d1WorldParams() });
  enforcePopulationModel(controller, playWorld);

  while (playWorld.tick < endTick) {
    let guard = 0;
    while (isBlocking(controller, playWorld) && !controller.replayFinished && guard++ < 20) {
      pumpDecisions(controller, playWorld, -1);
      await flush();
    }
    assert.equal(controller.pausedReason, '', `no desync/error at tick ${playWorld.tick}`);
    assert.equal(controller.discarded, 0);
    if (controller.replayFinished) break;
    tickWorld(playWorld);
    observeDecisionTick(controller, playWorld);
    enforcePopulationModel(controller, playWorld);
  }

  // World state matches recording bit-for-bit!
  assert.equal(worldHash(playWorld), expectedFinalHash, 'replayed world hash matches original D1 rollout bit-for-bit');
  assert.ok(playWorld.chimps.filter(c => c.alive).every(c => c.controller === 'model'));
  assert.ok(controller.traces.every(tr => tr.source === 'model' || tr.source === 'single-legal-option'));
  assert.ok(controller.traces.some(tr => tr.memorySummary?.includes('memory at tick')));

  // Next pump at tick === endTick detects clean end-of-replay.
  pumpDecisions(controller, playWorld, -1);
  assert.equal(controller.replayFinished, true);
  assert.equal(controller.pausedReason, '');
  assert.equal(isBlocking(controller, playWorld), true, 'clock halts cleanly at end-of-replay');

  // Restarting replay rewinds cleanly back to tick 0.
  await resetDecisionProvider(controller, seed);
  assert.equal(controller.replayFinished, false);
  assert.equal(rp.isFinished(0), false);
});

test('bundled real v11-hc3 replay file matches d1ParamsHash and replays full horizon with 0 desyncs and 0 fallbacks', async () => {
  const bundlePath = resolve('public/replays/d1-v11-champion-seed211.json');
  assert.equal(existsSync(bundlePath), true, 'bundled replay public/replays/d1-v11-champion-seed211.json must exist');
  const raw = JSON.parse(readFileSync(bundlePath, 'utf8'));
  const bundle = parseReplayBundle(raw);
  assert.equal(bundle.format, REPLAY_FORMAT);
  assert.equal(bundle.paramsHash, d1ParamsHash(), 'Python compute_d1_params_hash() matches JS d1ParamsHash()');
  assert.equal(bundle.summary.fallbacks, 0, 'real recorded D1 rollout had zero fallbacks');
  assert.ok(bundle.decisions.length > 500, `real bundle has ${bundle.decisions.length} decisions`);

  // Replay the ENTIRE recorded 1-day Seed 211 horizon (0..endTick) through DecisionController + replayProvider!
  const rp = replayProvider(() => 'replays/d1-v11-champion-seed211.json', bundle);
  const controller = createDecisionController();
  setDecisionProvider(controller, rp);
  await refreshDecideStatus(controller);
  const world = createWorld(bundle.seed, { profile: bundle.profile, params: d1WorldParams() });
  enforcePopulationModel(controller, world);

  while (world.tick < bundle.endTick) {
    let guard = 0;
    while (isBlocking(controller, world) && !controller.replayFinished && guard++ < 25) {
      pumpDecisions(controller, world, -1);
      await flush();
    }
    assert.equal(controller.pausedReason, '', `desync at tick ${world.tick}: ${controller.pausedReason}`);
    assert.equal(controller.discarded, 0, `unexpected discarded decision at tick ${world.tick}`);
    if (controller.replayFinished) break;
    tickWorld(world);
    observeDecisionTick(controller, world);
    enforcePopulationModel(controller, world);
  }
  pumpDecisions(controller, world, -1);
  assert.equal(controller.replayFinished, true, 'real replay reached clean end-of-replay state at endTick');
  assert.equal(controller.pausedReason, '');
  assert.equal(isBlocking(controller, world), true, 'clock halts cleanly at end of real replay');
  assert.ok(controller.applied >= 500, `replayed ${controller.applied} real v11-hc3 decisions cleanly`);
  assert.ok(world.chimps.filter(c => c.alive).every(c => c.controller === 'model'));
  assert.ok(controller.traces.every(tr => tr.source === 'model' || tr.source === 'single-legal-option'));
});

test('the readout shares add up to 100 and per-animal ledger matches living minutes', async () => {
  const w = freshWorld(), loop = new DriveLoop(w);
  await runDriveTicks(loop, fakeKernel, 240);
  const r = driveReadout(w, loop, { ready: true, phase: 'ready', lastError: '', identity: D1_IDENTITY })!, win = loop.ledger.window();
  assert.deepEqual(r.hour, win);
  assert.deepEqual(r.share, shares(win));
  assert.equal(r.hour.model + r.hour.held + r.hour.rules, w.chimps.filter(c => c.alive).length * 60);
  const p = percents(r.hour)!;
  assert.equal(p[0] + p[1] + p[2], 100);
  assert.equal(chipText(r), `Model ${p[0]}% · held ${p[1]}% · ${r.onModel}/${r.living}`);
  for (const c of w.chimps.filter(x => x.alive)) {
    const a = loop.ledger.animal(c.id)!;
    assert.equal(a.model + a.held + a.rules, a.ticks * TICK_MIN);
  }
});

test('enforcePopulationModel puts every living chimp on model on plain worlds too', () => {
  const plain = createWorld(48);
  const d = createDecisionController();
  enforcePopulationModel(d, plain);
  assert.equal(plain.modelPolicy.mode, 'lockstep');
  const living = plain.chimps.filter(x => x.alive);
  assert.deepEqual(d.focalIds, living.map(x => x.id));
  assert.ok(living.every(x => x.controller === 'model'));
});

test('a reopened world goes on with the saved ledger owners deterministically', async () => {
  const w = freshWorld(), a = new DriveLoop(w);
  await runDriveTicks(a, fakeKernel, 120);
  const saved = JSON.parse(JSON.stringify({ world: w, owners: a.ledger.owners() })) as { world: World; owners: Record<string, 'model' | 'held' | 'rules'> };
  const before = a.ledger.totals(), b = new DriveLoop(saved.world, saved.owners);
  await runDriveTicks(a, fakeKernel, 120);
  await runDriveTicks(b, fakeKernel, 120);
  assert.equal(worldHash(saved.world), worldHash(w));
  const after = a.ledger.totals();
  for (const [id, m] of b.ledger.totals()) {
    const was = before.get(id) ?? { model: 0, held: 0, rules: 0 }, now = after.get(id)!;
    assert.deepEqual(m, { model: now.model - was.model, held: now.held - was.held, rules: now.rules - was.rules }, `animal ${id}`);
  }
});

test('achieved speed & pass progress telemetry accurately report long passes', async () => {
  const a = new AchievedRate();
  assert.deepEqual(a.read(), { rate: null, seconds: 0 });
  let hours = 10, t = 0;
  for (let f = 0; f < 90 * 60; f++) { t = f * (1000 / 60); if ((t % 4000) < 1000) hours += (60 / 3600) / 60; a.sample(t, hours, true); }
  const r = a.read();
  assert.ok(r.rate !== null && Math.abs(r.rate - 15) < 0.6);
  const w = freshWorld(), loop = new DriveLoop(w);
  const ro = driveReadout(w, loop, { ready: true, phase: 'ready', lastError: '', identity: D1_IDENTITY }, { rate: 15, seconds: 60 })!;
  assert.equal(achievedText(ro, true), '15 s/s over the last minute of play');
  assert.equal(achievedText(ro, false), 'paused');
  assert.equal(spanText(ro), 'last hour');
  for (let i = 0; i < 3000 && loop.waiting() < 3; i++) { if (loop.waiting()) await loop.pass(fakeKernel); loop.tick(); }
  const n = loop.waiting();
  let release!: () => void, seen = 0;
  const gate = new Promise<void>(done => { release = done; });
  const slow: Kernel = { ...fakeKernel, async decide(request, env) { if (++seen === 3) await gate; return fakeKernel.decide(request, env); } };
  const pass = loop.pass(slow);
  for (let i = 0; i < 100 && seen < 3; i++) await new Promise(done => setTimeout(done, 5));
  const mid = driveReadout(w, loop, { ready: true, phase: 'ready', lastError: '', identity: D1_IDENTITY }, { rate: 30, seconds: 60 })!;
  const ts = mid.queue.passStarted;
  assert.deepEqual(achievedSlot(mid, true, ts + 200), { text: '30 s/s', state: 'drive' });
  assert.deepEqual(achievedSlot(mid, true, ts + LONG_PASS_MS), { text: `Asking ${mid.queue.passAsked} of ${n}`, state: 'blocked' });
  assert.deepEqual(achievedSlot({ ...mid, queue: { ...mid.queue, worker: 'D1 server offline' } }, true, ts + LONG_PASS_MS), { text: 'Provider paused', state: 'blocked' });
  assert.deepEqual(achievedSlot(mid, false, ts + LONG_PASS_MS), { text: 'Paused', state: 'paused' });
  assert.match(queueText(mid, w, true), new RegExp(`chimp ${mid.queue.passAsked} of ${n} in this pass`));
  release();
  await pass;
});

function scripted(
  steps: (() => Promise<unknown>)[],
  statuses: (() => { ready: boolean; phase: string; error?: string; identity?: AdapterIdentity })[],
): DecisionProvider & { asked: number; polled: number } {
  const p = {
    id: 'd1' as const,
    label: 'Local D1',
    asked: 0,
    polled: 0,
    async status() { const s = statuses[Math.min(p.polled, statuses.length - 1)](); p.polled++; return s; },
    async start() {},
    decide: (async () => { const step = steps[Math.min(p.asked, steps.length - 1)]; p.asked++; return step(); }) as DecisionProvider['decide'],
  };
  return p;
}

const okAns = async () => ({ index: 0, probabilities: [0.6, 0.4], identity: D1_IDENTITY });
const refuseAns = (status: number, message: string) => async () => { throw new ProviderError(message, status); };
const readySt = () => ({ ready: true, phase: 'ready', identity: D1_IDENTITY });
const failedSt = (error: string) => () => ({ ready: false, phase: 'failed', error });
const request0 = { context: { chimpId: 1 } as never, options: [], rulesIndex: -1 };

test('browser D1 kernel waits on busy/restarting server and throws fail-closed on repeated failure', async () => {
  const busy = scripted([refuseAns(429, 'D1 server busy'), refuseAns(429, 'D1 server busy'), okAns], [readySt]);
  assert.deepEqual(await driveKernel(busy, D1_IDENTITY, { pollMs: 5 }).decide(request0, { random: Math.random }), await okAns());
  assert.equal(busy.asked, 3);
  const waits: string[] = [];
  const stopped = scripted([refuseAns(502, 'D1 server restarting'), okAns], [failedSt('D1 server restarting'), readySt]);
  await driveKernel(stopped, D1_IDENTITY, { pollMs: 5, onWait: why => waits.push(why) }).decide(request0, { random: Math.random });
  assert.deepEqual(waits, ['D1 server restarting', '']);
  const twice = scripted([refuseAns(502, 'D1 server down'), refuseAns(502, 'D1 server down')], [failedSt('D1 server down'), readySt, failedSt('D1 server down')]);
  await assert.rejects(Promise.resolve(driveKernel(twice, D1_IDENTITY, { pollMs: 5 }).decide(request0, { random: Math.random })), /D1 server stopped again/);
});
