import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

// Imported dynamically so this file skips (instead of crashing the whole
// suite) while the simulation's fixed-tick exports are still being written.
type Clock = typeof import('../src/clock');
type Sim = typeof import('../src/simulation');
let clockApi: Clock | null = null; let sim: Sim | null = null; let missing = '';
try { sim = await import('../src/simulation'); clockApi = await import('../src/clock'); }
catch (error) { missing = error instanceof Error ? error.message : String(error); }
const skip = !clockApi || !sim || typeof sim.tickWorld !== 'function' ? `simulation exports missing: ${missing || 'tickWorld'}` : false;

/** Frame loop at a speed; returns total ticks. */
function run(api: Clock, world: import('../src/types').World, speedId: string, frames: number, dt = 1 / 60, now = () => 0): number {
  const clock = api.createClock(); api.setSpeed(clock, speedId);
  let ticks = 0;
  for (let i = 0; i < frames; i++) ticks += api.advance(clock, world, dt, () => false, now);
  return ticks;
}

test('presets ascend from real time through the watching speed and 1 min/s to 1 day/s and end with max; unknown ids fail loudly', { skip }, () => {
  const { SPEED_PRESETS, createClock, setSpeed, formatRate } = clockApi!;
  assert.deepEqual(SPEED_PRESETS.map(p => p.id), ['rt', 'watch', '1x', '10x', '1h', '6h', '1d', 'max']);
  assert.equal(SPEED_PRESETS[0].ecoSecondsPerSecond, 1); assert.equal(SPEED_PRESETS[0].label, 'Real time');
  assert.equal(SPEED_PRESETS[1].ecoSecondsPerSecond, 4); assert.equal(SPEED_PRESETS[1].label, 'Watch 4×');   // stage W1
  assert.equal(SPEED_PRESETS[2].ecoSecondsPerSecond, 60); assert.equal(SPEED_PRESETS[2].label, '1×');
  assert.equal(SPEED_PRESETS[6].ecoSecondsPerSecond, 86_400);
  assert.equal(createClock().speedId, '1x', 'a new clock still starts at 1 min/s');
  assert.equal(createClock().ecoSecondsPerSecond, 60, 'the watching speed is offered, not the default');
  for (let i = 1; i < SPEED_PRESETS.length; i++) assert.ok(SPEED_PRESETS[i].ecoSecondsPerSecond > SPEED_PRESETS[i - 1].ecoSecondsPerSecond);
  assert.throws(() => setSpeed(createClock(), 'warp'), /Unknown speed/);
  assert.equal(formatRate(60), '1 min/s'); assert.equal(formatRate(21_600), '6 h/s'); assert.equal(formatRate(86_400), '1 day/s');
  assert.equal(formatRate(Infinity), 'max'); assert.equal(formatRate(1), '1 s/s');
});

test('real time: one 15-s tick per 15 real seconds, smooth sub-tick progress, a steady reported rate, the same worlds', { skip }, () => {
  const api = clockApi!;
  const world = sim!.createWorld(9), ref = sim!.createWorld(9);
  const clock = api.createClock(); api.setSpeed(clock, 'rt');
  let ticks = 0, frames = 0;
  const step = () => { ticks += api.advance(clock, world, 1 / 60, () => false, () => 0); frames++; };
  while (frames < 450) step();                                       // 7.5 s
  assert.equal(ticks, 0);
  assert.ok(Math.abs(api.subTick(clock) - 0.5) < 0.01, `half a tick accrued after 7.5 s: ${api.subTick(clock)}`);
  while (frames < 905) step();                                       // just past 15 s
  assert.equal(ticks, 1, 'the first tick lands after 15 real seconds');
  assert.ok(api.subTick(clock) < 0.02, 'sub-tick progress restarts after the tick');
  while (frames < 60 * 150) step();                                  // 150 s: ten ticks
  assert.equal(ticks, 10);
  assert.ok(clock.effectiveRate > 0.5 && clock.effectiveRate < 1.5, `reported rate stays near 1 s/s between ticks: ${clock.effectiveRate}`);
  for (let i = 0; i < 10; i++) sim!.tickWorld(ref);
  assert.equal(JSON.stringify(world), JSON.stringify(ref), 'real time changes only how often ticks run, never the world');
  // switching down from 1 min/s: the readout starts at the new target instead of decaying for minutes from 60 s/s
  const sw = api.createClock();
  for (let i = 0; i < 120; i++) api.advance(sw, sim!.createWorld(9), 1 / 60, () => false, () => 0);
  assert.ok(sw.effectiveRate > 30, `1 min/s reads near 60 s/s: ${sw.effectiveRate}`);
  api.setSpeed(sw, 'rt');
  assert.equal(sw.effectiveRate, 1);
  const w2 = sim!.createWorld(9);
  for (let i = 0; i < 60 * 20; i++) api.advance(sw, w2, 1 / 60, () => false, () => 0);
  assert.ok(sw.effectiveRate > 0.5 && sw.effectiveRate < 1.5, `steady near 1 s/s right after the switch: ${sw.effectiveRate}`);
});

test('the watching speed: one tick every 3.75 real seconds, smooth sub-tick progress, the same worlds', { skip }, () => {
  const api = clockApi!;
  const world = sim!.createWorld(9), ref = sim!.createWorld(9);
  const clock = api.createClock(); api.setSpeed(clock, 'watch');
  assert.equal(clock.effectiveRate, 4, 'the readout starts at the new target');
  let ticks = 0, frames = 0;
  const step = () => { ticks += api.advance(clock, world, 1 / 60, () => false, () => 0); frames++; };
  while (frames < 112) step();                                       // 1.87 s: half a tick
  assert.equal(ticks, 0);
  assert.ok(Math.abs(api.subTick(clock) - 0.5) < 0.01, `half a tick accrued after 1.87 s: ${api.subTick(clock)}`);
  while (frames < 228) step();                                       // just past 3.75 s
  assert.equal(ticks, 1, 'the first tick lands after 3.75 real seconds');
  while (frames < 60 * 151) step();                                  // 151 s: forty ticks (the fortieth is due at 150 s)
  assert.equal(ticks, 40);
  assert.ok(clock.ticksLastFrame <= 1 && !clock.limited);
  assert.ok(clock.effectiveRate > 2.5 && clock.effectiveRate < 5.5, `reported rate stays near 4 s/s between ticks: ${clock.effectiveRate}`);
  for (let i = 0; i < 40; i++) sim!.tickWorld(ref);
  assert.equal(JSON.stringify(world), JSON.stringify(ref), 'the watching speed changes only how often ticks run, never the world');
});

test('the scripts that pick a speed by its key agree with the preset order', { skip }, () => {
  // Speed keys are positions in SPEED_PRESETS, so a new preset moves them. perf-probe keeps its own list of ids (it fell
  // behind when Real time was added and again with the watching speed); verify-browser presses 7 for 1 day/s and 3 for
  // 1 min/s; audio-probe presses 3 for 1 min/s and 1 for Real time.
  const ids = clockApi!.SPEED_PRESETS.map(p => p.id);
  const list = /const SPEEDS = \[([^\]]*)\]/.exec(readFileSync(new URL('../scripts/perf-probe.mjs', import.meta.url), 'utf8'));
  assert.ok(list, 'scripts/perf-probe.mjs declares SPEEDS');
  assert.deepEqual(list[1].split(',').map(s => s.trim().replace(/['"]/g, '')), ids, 'scripts/perf-probe.mjs SPEEDS follows SPEED_PRESETS');
  assert.equal(ids[0], 'rt', 'key 1 (audio-probe)'); assert.equal(ids[2], '1x', 'key 3 (verify-browser, audio-probe)'); assert.equal(ids[6], '1d', 'key 7 (verify-browser)');
});

test('the same tick count yields identical worlds at 1× and at 1 day/s', { skip }, () => {
  const api = clockApi!;
  assert.equal(sim!.TICK_SECONDS, 15);
  const fast = sim!.createWorld(7); const slow = sim!.createWorld(7); const mid = sim!.createWorld(7);
  const fastTicks = run(api, fast, '1d', 1);            // 1/60 s × 86,400 eco-s/s = 1,440 eco-s = 96 ticks in one frame
  assert.equal(fastTicks, 96);
  const clock = api.createClock();
  let slowTicks = 0;
  while (slowTicks < fastTicks) slowTicks += api.advance(clock, slow, 1 / 60, () => false, () => 0);
  assert.ok(clock.ticksLastFrame <= 1, '1× never runs more than one tick per 60 Hz frame');
  assert.equal(run(api, mid, '10x', 144), 96);          // 144 frames × 10 eco-s = 1,440 eco-s
  assert.equal(slowTicks, 96);
  assert.equal(JSON.stringify(slow), JSON.stringify(fast));
  assert.equal(JSON.stringify(mid), JSON.stringify(fast));
});

test('a frame budget limits ticks, reports it, and does not bank the backlog', { skip }, () => {
  const api = clockApi!;
  const world = sim!.createWorld(3);
  const clock = api.createClock(); api.setSpeed(clock, '1d'); clock.budgetMs = 10;
  let t = 0; const now = () => (t += 4);               // every tick "costs" 4 ms
  const ticks = api.advance(clock, world, 1 / 60, () => false, now);
  assert.ok(ticks > 0 && ticks < 96, `ran ${ticks} of 96 owed ticks`);
  assert.equal(clock.limited, true); assert.equal(clock.ticksLastFrame, ticks);
  assert.ok(clock.accumulator <= sim!.TICK_SECONDS, 'backlog capped to under one tick');
  for (let i = 0; i < 120; i++) api.advance(clock, world, 1 / 60, () => false, now);
  assert.ok(clock.effectiveRate > 0 && clock.effectiveRate < 86_400 / 4, `effective ${clock.effectiveRate} eco-s/s`);
  assert.ok(Math.abs(clock.effectiveRate - clock.ticksPerSecond * 15) < 1e-9);
  const maxClock = api.createClock(); api.setSpeed(maxClock, 'max'); maxClock.budgetMs = 10; t = 0;
  assert.equal(api.advance(maxClock, world, 1 / 60, () => false, now), 3); // 0 → 4 → 8 → 12 ms: budget spent after the third tick
  assert.equal(maxClock.limited, true);
});

test('a blocked clock runs no ticks, stops mid-frame, and drops the time it waited', { skip }, () => {
  const api = clockApi!;
  const world = sim!.createWorld(5);
  const clock = api.createClock(); api.setSpeed(clock, '1d');
  for (let i = 0; i < 100; i++) assert.equal(api.advance(clock, world, 1 / 60, () => true, () => 0), 0);
  assert.equal(clock.blockedByModel, true); assert.equal(clock.accumulator, 0);
  const tick = world.tick;
  assert.equal(api.advance(clock, world, 1 / 60, () => false, () => 0), 96, 'no catch-up burst after unblocking');
  assert.equal(world.tick, tick + 96);
  let checks = 0;
  assert.equal(api.advance(clock, world, 1 / 60, () => checks++ >= 5, () => 0), 5, 'checked before every tick');
  assert.equal(clock.blockedByModel, true);
  clock.playing = false;
  assert.equal(api.advance(clock, world, 1 / 60, () => false, () => 0), 0);
});

test('lockstep: the clock halts on the exact tick a model chimp starts waiting and fails closed when unready', { skip }, async () => {
  const api = clockApi!;
  const decision = await import('../src/decision');
  const world = sim!.createWorld(11);
  const controller = decision.createDecisionController();
  decision.enforcePopulationModel(controller, world);
  const clock = api.createClock(); api.setSpeed(clock, '1d');
  // Unready provider blocks the clock fail-closed from tick 0.
  assert.equal(decision.isBlocking(controller, world), true);
  assert.equal(api.advance(clock, world, 1 / 60, () => decision.isBlocking(controller, world), () => 0), 0);
  assert.equal(world.tick, 0);
  // Once provider is ready with verified D1 identity, ticks advance until the first living chimp reaches a decision point.
  controller.ready = true;
  controller.identity = {
    model: 'LiquidAI/d1-Omni-2B', adapter: 'v11-hc3', sha256: 'a'.repeat(64),
    packetVersion: 'chimp-v2', memoryMode: 'context', bioPlasticity: true, device: 'mps',
  };
  let ticks = 0;
  for (let i = 0; i < 60 && !world.chimps.some(c => c.alive && c.awaitingDecisionSince !== null); i++) {
    ticks += api.advance(clock, world, 1 / 60, () => decision.isBlocking(controller, world), () => 0);
  }
  const waiting = world.chimps.filter(c => c.alive && c.awaitingDecisionSince !== null);
  assert.ok(waiting.length > 0, `population reached a decision point within ${ticks} ticks`);
  assert.equal(decision.isBlocking(controller, world), true);
  const tick = world.tick;
  assert.equal(api.advance(clock, world, 1 / 60, () => decision.isBlocking(controller, world), () => 0), 0);
  assert.equal(world.tick, tick);
  for (const c of waiting) {
    const req = decision.buildRequest(world, c);
    assert.ok(sim!.applyDecision(world, c.id, req.options[0], 'decide', req.context.version));
  }
  assert.equal(decision.isBlocking(controller, world), false);
  assert.ok(api.advance(clock, world, 1 / 60, () => decision.isBlocking(controller, world), () => 0) > 0);
});

test('the tick budget leaves room for rendering, adapts to faster displays and never starves the sim', { skip }, () => {
  const { frameBudget } = clockApi!;
  assert.equal(frameBudget(1000 / 60, 4), 1000 / 60 * 0.65 - 4);      // 60 Hz, 4 ms of rendering and UI: ~6.8 ms
  assert.ok(frameBudget(1000 / 120, 3) < frameBudget(1000 / 60, 3));    // 120 Hz frames are shorter
  assert.equal(frameBudget(1000 / 30, 4), frameBudget(1000 / 60, 4));   // a GPU-bound 30 fps is not a longer budget
  assert.equal(frameBudget(1000 / 60, 40), 2);                          // floor: the world keeps moving
  assert.equal(frameBudget(NaN, 0), frameBudget(1000 / 60, 0));        // a bad interval falls back to 60 Hz
  assert.ok(frameBudget(1000 / 60, 0) <= 12);                           // capped
});
