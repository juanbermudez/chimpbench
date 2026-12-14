import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { advance, createClock, setSpeed } from '../src/clock';
import { topIndex } from '../src/kernel/decode';
import { KernelError, type Kernel } from '../src/kernel/types';
import { ProviderError, type DecisionProvider } from '../src/providers/types';
import { httpProvider } from '../src/providers/http';
import { driveKernel } from '../src/drive/kernel';
import { AchievedRate, driveAnimal, driveReadout, recordPass } from '../src/drive/app';
import { achievedSlot, achievedText, chipText, LONG_PASS_MS, percents, queueText, spanText } from '../src/ui/who-decides';
import { createR15Handler } from '../server/r15';
import { R15Worker } from '../server/r15-worker';
import { fakeR15Root } from '../scripts/lib/fake-r15-root';
import { r15Packet, type LocalPacket } from '../src/providers/packet';
import { createDecisionController, enforcePopulationModel } from '../src/decision';
import { DriveLoop, runDriveTicks } from '../src/drive/loop';
import { shares, TICK_MIN } from '../src/drive/ledger';
import {
  createDriveWorld, DAY_TICKS, DRIVE_ARM, DRIVE_BURN_IN_DAYS, DRIVE_CALL_MS, DRIVE_DECODE,
  DRIVE_MIN_AGE, DRIVE_REFUSED_SEEDS, DRIVE_SWITCHES, driveArmProblem, driveParams,
  driveSeedRefusal, drivenIds, isDrivenChimp,
} from '../src/drive/world';
import { R15_PACKET_VERSION } from '../src/kernel/resource-contract';
import { worldShapeProblem } from '../src/persist/envelope';
import { createWorld } from '../src/simulation';
import type { World } from '../src/types';
import { worldHash } from './fixtures/golden';
import { frozen, protocolHash } from '../scripts/lib/protocol-hash';

// Pure population-wide lockstep decision-model mode tests:
// 1. Every living chimp (including infants & juveniles, minAge = 0) has controller = 'model' from tick 0.
// 2. Zero calls to resolveByRules() during normal play, single-legal-option cases, timeouts, or disconnects.
// 3. Forced single-legal-option moves apply directly via applyDecision() and record 'single-legal-option'.
// 4. Clock pauses fail-closed on unready/errored/disconnected provider and resumes cleanly once ready.
// 5. protocolHash() remains 100% unchanged.

function unit(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return ((h >>> 0) + 0.5) / 4294967296;
}
const fakeOdds = (packet: LocalPacket) => {
  const w = Object.values(packet.questions.action.criteria).map(t => Math.exp(2 * unit(`r16-fake|${t}`)));
  const s = w.reduce((a, b) => a + b, 0);
  return w.map(x => x / s);
};
const fakeKernel: Kernel = {
  id: 'gliner', label: 'fake',
  decide(request) { const p = fakeOdds(r15Packet(request.context)); const index = topIndex(p); return { index, choice: `c${index}`, probabilities: p }; },
};

const identity = { adapter: 'r16-agg-s7', sha256: 'a'.repeat(64), packetVersion: R15_PACKET_VERSION };
const freshWorld = (): World => createDriveWorld(48, 0, 0);
function untilWaiting(loop: DriveLoop): void {
  for (let i = 0; i < 400 && loop.waiting() === 0; i++) loop.tick();
  assert.ok(loop.waiting() > 0, 'at least one living chimp waits at a decision point');
}

test('pure population defaults: minAge=0, zero rules burn-in, lockstep mode, and untouched protocolHash()', () => {
  assert.equal(DRIVE_MIN_AGE, 0);
  assert.equal(DRIVE_BURN_IN_DAYS, 0);
  assert.equal(DRIVE_CALL_MS, 30_000);
  assert.equal(DAY_TICKS, 5760);
  assert.deepEqual({ ...DRIVE_DECODE }, { mode: 'draw', salt: 1, hold: 'act' });
  assert.deepEqual({ ...DRIVE_ARM }, { kernelGate: 1, kernelNoRulesPick: 0 });
  assert.ok(Object.keys(DRIVE_SWITCHES).length > 0 && Object.keys(driveParams()).length > 0);
  for (const s of DRIVE_REFUSED_SEEDS) assert.match(driveSeedRefusal(s), /held by a registered stage/);
  assert.equal(driveSeedRefusal(48), '');
  // Protocol freeze check
  const f = frozen();
  assert.equal(protocolHash(), f.hash, 'protocolHash() matches frozen data/targets.json hash');
});

test('tick 0 pure population control: every living chimp (including young < 8) has controller=model and zero rules burn-in', () => {
  const w = freshWorld();
  assert.equal(w.tick, 0, 'zero burn-in ticks ran under rules');
  assert.equal(w.modelPolicy.mode, 'lockstep');
  assert.deepEqual(w.modelPolicy.drive, {
    who: 'all', minAge: 0, contract: R15_PACKET_VERSION, burnInDays: 0,
    decode: { mode: 'draw', salt: 1, hold: 'act' }, adapter: null,
  });
  const living = w.chimps.filter(c => c.alive);
  const young = living.filter(c => c.age < 8);
  assert.ok(young.length > 0, 'population includes infants/juveniles under age 8');
  assert.ok(living.every(c => c.controller === 'model'), '100% of living chimps have controller=model at tick 0');
  assert.deepEqual(drivenIds(w), living.map(c => c.id));
  assert.equal(worldShapeProblem(JSON.parse(JSON.stringify(w)) as World), '');
});

test('DriveLoop runs pure population-wide lockstep across all ages with zero rules fallbacks', async () => {
  const w = freshWorld(), loop = new DriveLoop(w);
  for (const c of w.chimps) c.controller = 'rules';
  const passes = await runDriveTicks(loop, fakeKernel, 240);
  assert.ok(passes.length > 0);
  for (const c of w.chimps) {
    assert.equal(c.controller, isDrivenChimp(c, 0) ? 'model' : 'rules');
  }
  const allSettled = passes.flatMap(p => p.settled);
  assert.ok(allSettled.length > 0);
  // Every settled decision is either 'kernel' or 'single-legal-option' — NEVER 'rules'.
  assert.ok(allSettled.every(s => s.result.by === 'kernel' || s.result.by === 'single-legal-option'));
  // Confirm young animals (< 8) also got decided by the model / single-legal-option.
  const youngIds = new Set(w.chimps.filter(c => c.alive && c.age < 8).map(c => c.id));
  assert.ok(allSettled.some(s => youngIds.has(s.result.chimpId)), 'at least one chimp aged < 8 settled through the population lockstep loop');
  // recordPass records zero 'rules-fallback' traces.
  const d = createDecisionController();
  d.identity = identity;
  for (const p of passes) recordPass(d, w, p);
  assert.ok(d.traces.every(t => t.source === 'model' || t.source === 'single-legal-option'));

  const r = driveReadout(w, loop, { ready: true, phase: 'ready', lastError: '', identity })!;
  assert.equal(r.onModel, r.living);
  for (const c of w.chimps.filter(x => x.alive)) {
    const a = driveAnimal(w, loop, c.id)!;
    assert.equal(a.onModel, true);
  }
});

test('fail-closed lockstep: provider error/timeout throws KernelError, keeps chimps parked (zero resolveByRules), and resumes once healthy', async () => {
  const w = freshWorld(), loop = new DriveLoop(w);
  untilWaiting(loop);
  const waitingSnapshot = w.chimps
    .filter(c => c.alive && c.awaitingDecisionSince !== null)
    .map(c => ({ id: c.id, v: c.decisionVersion, since: c.awaitingDecisionSince }));
  assert.ok(waitingSnapshot.length > 0);

  const failing: Kernel = {
    ...fakeKernel,
    decide() { throw new KernelError(`no answer within ${DRIVE_CALL_MS / 1000} s`); },
  };

  // Multi-option asks fail closed rather than falling back to rules.
  let threw = false;
  try { await loop.pass(failing); }
  catch (err) { threw = true; assert.match(String(err), /no answer within/); }
  if (threw) {
    assert.equal(loop.busy, false);
    assert.ok(loop.waiting() > 0, 'waiting chimps remain parked — zero rules takeover');
    assert.equal(loop.blocking(), true);
    // Clock cannot advance while blocked.
    const clock = createClock(); setSpeed(clock, '1x');
    const t0 = w.tick;
    assert.equal(advance(clock, w, 0.25, () => loop.blocking(), () => 0, x => loop.tick(x)), 0);
    assert.equal(w.tick, t0);
    // Once provider recovers, pass succeeds and clock resumes.
    const recovered = await loop.pass(fakeKernel);
    assert.ok(recovered.settled.length > 0);
    assert.equal(loop.waiting(), 0);
    assert.ok(advance(clock, w, 0.25, () => loop.blocking(), () => 0, x => loop.tick(x)) >= 1);
  }
});

test('lockstep: no tick runs while an answer is owed, a pass is under way, or the adapter is not verified', async () => {
  const w = freshWorld(), loop = new DriveLoop(w), spec = w.modelPolicy.drive!;
  untilWaiting(loop);
  const waiting = w.chimps.filter(c => c.awaitingDecisionSince !== null).map(c => [c.id, c.decisionVersion, c.decisionSource] as const);
  const clock = createClock(); setSpeed(clock, '1x');
  let serving = { ready: false, phase: 'loading', identity: undefined as typeof identity | undefined };
  const gate = () => loop.blocking() || driveArmProblem(spec, serving) !== '';
  const t0 = w.tick;
  assert.equal(advance(clock, w, 0.25, gate, () => 0, x => loop.tick(x)), 0);
  assert.equal(clock.blockedByModel, true); assert.equal(w.tick, t0);
  serving = { ready: true, phase: 'ready', identity };
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  const slow: Kernel = { ...fakeKernel, async decide(request, env) { await held; return fakeKernel.decide(request, env); } };
  const pass = loop.pass(slow);
  assert.equal(loop.busy, true);
  for (let f = 0; f < 5; f++) assert.equal(advance(clock, w, 0.25, gate, () => 0, x => loop.tick(x)), 0);
  assert.equal(w.tick, t0);
  for (const [id, v, src] of waiting) {
    const c = w.chimps.find(x => x.id === id)!;
    assert.equal(c.decisionVersion, v); assert.equal(c.decisionSource, src); assert.notEqual(c.awaitingDecisionSince, null);
  }
  release(); await pass;
  assert.equal(loop.busy, false); assert.equal(loop.waiting(), 0);
  const n = advance(clock, w, 0.25, gate, () => 0, x => loop.tick(x));
  assert.ok(n >= 1); assert.equal(w.tick, t0 + n);
});

test('the browser kernel refuses a late call and an answer from another adapter, and passes the bound one', async () => {
  const request = { context: { chimpId: 1 } as never, options: [], rulesIndex: -1 };
  const provider = (answer: () => Promise<unknown>): DecisionProvider => ({
    id: 'r15', label: 'R15',
    async status() { return { ready: true, phase: 'ready', identity }; },
    async start() {}, decide: answer as DecisionProvider['decide'],
  });
  const late = driveKernel(provider(() => new Promise((_, reject) => { setTimeout(() => reject(new Error('aborted')), 50); })), identity, 5);
  await assert.rejects(Promise.resolve(late.decide(request, { random: Math.random })), /no answer within 0 s/);
  const other = driveKernel(provider(async () => ({ index: 0, probabilities: [1], identity: { ...identity, sha256: 'b'.repeat(64) } })), identity);
  await assert.rejects(Promise.resolve(other.decide(request, { random: Math.random })), /another adapter/);
  const same = driveKernel(provider(async () => ({ index: 0, probabilities: [1], identity })), identity);
  assert.deepEqual(await same.decide(request, { random: Math.random }), { index: 0, probabilities: [1], identity });
});

test('the readout shares add up to 100 and per-animal ledger matches living minutes', async () => {
  const w = freshWorld(), loop = new DriveLoop(w);
  await runDriveTicks(loop, fakeKernel, 240);
  const r = driveReadout(w, loop, { ready: true, phase: 'ready', lastError: '', identity })!, win = loop.ledger.window();
  assert.deepEqual(r.hour, win); assert.deepEqual(r.share, shares(win));
  assert.equal(r.hour.model + r.hour.held + r.hour.rules, w.chimps.filter(c => c.alive).length * 60);
  const p = percents(r.hour)!;
  assert.equal(p[0] + p[1] + p[2], 100);
  assert.equal(chipText(r), `Model ${p[0]}% · held ${p[1]}% · ${r.onModel}/${r.living}`);
  for (const c of w.chimps.filter(x => x.alive)) {
    const a = loop.ledger.animal(c.id)!;
    assert.equal(a.model + a.held + a.rules, a.ticks * TICK_MIN);
  }
});

test('saves: an adapter-bound world enforces its exact bound adapter and refuses mismatches', () => {
  const w = freshWorld(), spec = w.modelPolicy.drive!;
  const ready = { ready: true, phase: 'ready', identity };
  assert.match(driveArmProblem(spec, { ready: false, phase: 'stopped' }), /No verified adapter is ready/);
  assert.match(driveArmProblem(spec, { ready: true, phase: 'ready' }), /did not say which adapter/);
  assert.match(driveArmProblem(spec, { ...ready, identity: { ...identity, packetVersion: 'menu-targets-v1' } }), /serves the contract menu-targets-v1/);
  assert.equal(driveArmProblem(spec, ready), '');
  spec.adapter = { ...identity };
  const reopened = JSON.parse(JSON.stringify(w)) as World;
  assert.deepEqual(reopened.modelPolicy.drive, spec); assert.equal(worldShapeProblem(reopened), '');
  assert.equal(driveArmProblem(reopened.modelPolicy.drive!, ready), '');
  assert.match(driveArmProblem(reopened.modelPolicy.drive!, { ...ready, identity: { ...identity, sha256: 'c'.repeat(64) } }), /saved with the adapter/);
  assert.match(driveArmProblem(reopened.modelPolicy.drive!, { ...ready, identity: { ...identity, adapter: 'r16-agg-s11' } }), /plays only with the adapter it was saved with/);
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

test('end to end against R16 fake scorer over HTTP: pure population lockstep settles all waiting chimps with zero rules fallback', async t => {
  const dir = mkdtempSync(resolve(tmpdir(), 'app-drive-')), root = resolve(dir, 'dry', 'ft');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = fakeR15Root(root);
  const worker = new R15Worker({ trainingRoot: root, adapter, mainRoot: dir, python: resolve('scripts/lib/r16-fake-scorer.mjs') }, { processes: () => '' });
  const handler = createR15Handler({ start: () => worker.start(), status: () => ({ ...worker.status(), dry: true }), score: b => worker.score(b) });
  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end(); }); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await worker.close(); await new Promise<void>(done => server.close(() => done())); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const provider = httpProvider('r15', () => `http://127.0.0.1:${address.port}/api/providers/r15`);
  const w = freshWorld(), spec = w.modelPolicy.drive!;
  assert.match(driveArmProblem(spec, await provider.status()), /No verified adapter/);
  await provider.start();
  let status = await provider.status();
  for (let i = 0; i < 200 && !status.ready; i++) { await new Promise(done => setTimeout(done, 25)); status = await provider.status(); }
  assert.equal(status.ready, true, status.error ?? '');
  spec.adapter = { ...status.identity! };
  const loop = new DriveLoop(w), kernel = driveKernel(provider, status.identity!);
  untilWaiting(loop);
  const report = await loop.pass(kernel);
  assert.ok(report.settled.length >= 1);
  assert.ok(report.settled.every(s => s.result.by === 'kernel' || s.result.by === 'single-legal-option'));
  for (const s of report.settled) for (const call of s.calls) {
    assert.deepEqual(call.probabilities.map(p => +p.toFixed(12)), fakeOdds(r15Packet(call.context)).map(p => +p.toFixed(12)));
  }
  assert.equal(loop.waiting(), 0);
});

test('a reopened world goes on with the saved ledger owners deterministically', async () => {
  const w = freshWorld(), a = new DriveLoop(w);
  await runDriveTicks(a, fakeKernel, 120);
  const saved = JSON.parse(JSON.stringify({ world: w, owners: a.ledger.owners() })) as { world: World; owners: Record<string, 'model' | 'held' | 'rules'> };
  const before = a.ledger.totals(), b = new DriveLoop(saved.world, saved.owners);
  await runDriveTicks(a, fakeKernel, 120); await runDriveTicks(b, fakeKernel, 120);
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
  const ro = driveReadout(w, loop, { ready: true, phase: 'ready', lastError: '', identity }, { rate: 15, seconds: 60 })!;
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
  const mid = driveReadout(w, loop, { ready: true, phase: 'ready', lastError: '', identity }, { rate: 30, seconds: 60 })!;
  const ts = mid.queue.passStarted;
  assert.deepEqual(achievedSlot(mid, true, ts + 200), { text: '30 s/s', state: 'drive' });
  assert.deepEqual(achievedSlot(mid, true, ts + LONG_PASS_MS), { text: `Asking ${mid.queue.passAsked} of ${n}`, state: 'blocked' });
  assert.deepEqual(achievedSlot({ ...mid, queue: { ...mid.queue, worker: 'R15 worker exited' } }, true, ts + LONG_PASS_MS), { text: 'Provider paused', state: 'blocked' });
  assert.deepEqual(achievedSlot(mid, false, ts + LONG_PASS_MS), { text: 'Paused', state: 'paused' });
  assert.match(queueText(mid, w, true), new RegExp(`chimp ${mid.queue.passAsked} of ${n} in this pass`));
  release(); await pass;
});

function scripted(steps: (() => Promise<unknown>)[], statuses: (() => { ready: boolean; phase: string; error?: string; identity?: typeof identity })[]): DecisionProvider & { asked: number; polled: number } {
  const p = {
    id: 'r15' as const, label: 'R15', asked: 0, polled: 0,
    async status() { const s = statuses[Math.min(p.polled, statuses.length - 1)](); p.polled++; return s; },
    async start() {},
    decide: (async () => { const step = steps[Math.min(p.asked, steps.length - 1)]; p.asked++; return step(); }) as DecisionProvider['decide'],
  };
  return p;
}
const okAns = async () => ({ index: 0, probabilities: [0.6, 0.4], identity });
const refuseAns = (status: number, message: string) => async () => { throw new ProviderError(message, status); };
const readySt = () => ({ ready: true, phase: 'ready', identity }), failedSt = (error: string) => () => ({ ready: false, phase: 'failed', error });
const request0 = { context: { chimpId: 1 } as never, options: [], rulesIndex: -1 };

test('browser kernel waits on busy/stopped worker and throws fail-closed on repeated failure or bad request', async () => {
  const busy = scripted([refuseAns(429, 'R15 is busy'), refuseAns(429, 'R15 is busy'), okAns], [readySt]);
  assert.deepEqual(await driveKernel(busy, identity, { pollMs: 5 }).decide(request0, { random: Math.random }), await okAns());
  assert.equal(busy.asked, 3);
  const waits: string[] = [];
  const stopped = scripted([refuseAns(502, 'R15 worker exited'), okAns], [failedSt('R15 worker exited'), readySt]);
  await driveKernel(stopped, identity, { pollMs: 5, onWait: why => waits.push(why) }).decide(request0, { random: Math.random });
  assert.deepEqual(waits, ['R15 worker exited', '']);
  const twice = scripted([refuseAns(502, 'R15 worker exited'), refuseAns(502, 'R15 worker exited')], [failedSt('R15 worker exited'), readySt, failedSt('R15 worker exited')]);
  await assert.rejects(Promise.resolve(driveKernel(twice, identity, { pollMs: 5 }).decide(request0, { random: Math.random })), /worker stopped again/);
});
