// C4-A secondary springs (src/render/physics/springs.ts): gate GD-2 and the P8 hand-off. The allocation gate runs
// this file as a child process (SPRINGS_ALLOC_PROBE=1) with --expose-gc.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import { ROW, ROW_TEXELS } from '../src/render/creatures/rig';
import {
  type SpringBank, HALF_LIFE_U, SPRING, SPRING_CHANNELS, SPRING_PARAMS, createSpringBank, resetAllSprings, resetSprings, springValue, stepSpring, stepSprings, writeP8,
} from '../src/render/physics/springs';

const ANIMALS = 160;

// Body-space acceleration of a shaking, landing, walking animal: 20 m/s² peaks, several frequencies. Integer frame
// counter in, numbers written to a typed array out, so the probe's own loop allocates nothing.
const ACC = new Float64Array(3);
function shakeInto(acc: Float64Array, f: number, a: number): void {
  const t = f / 60 + a * 0.37;
  acc[0] = 20 * Math.sin(2 * Math.PI * 2.3 * t);
  acc[1] = 20 * Math.sin(2 * Math.PI * 5.1 * t + 1) + (f % 90 === 0 ? 60 : 0);
  acc[2] = 20 * Math.sin(2 * Math.PI * 9.7 * t + 2);
}
const shake = (f: number, a: number) => shakeInto(ACC, f, a);

// One probe frame. Plain function, all state passed in: a closure reaching module-level arrays from its hot loop
// allocated in the harness itself on Node 22.
function probeFrame(bank: SpringBank, row: Float32Array, acc: Float64Array, f: number): void {
  bank.step[0] = f % 7 === 0 ? 1 / 30 : 1 / 60;
  for (let a = 0; a < ANIMALS; a++) {
    shakeInto(acc, f, a);
    stepSprings(bank, a, acc, 0);
    writeP8(bank, a, row, (a * ROW_TEXELS + ROW.P8) * 4);
    if (f % 997 === a) resetSprings(bank, a);
  }
}

// The same frame with nothing in it: the harness's own share of the new space, measured the same way and subtracted.
// On Node 22 the bare loop shows about 66 B a frame whatever it does, which is not the springs'.
function emptyFrame(bank: SpringBank, row: Float32Array, acc: Float64Array, f: number): void {
  bank.step[0] = f % 7 === 0 ? 1 / 30 : 1 / 60;
  for (let a = 0; a < ANIMALS; a++) acc[0] = row[a];
}

type Frame = (bank: SpringBank, row: Float32Array, acc: Float64Array, f: number) => void;
const newSpace = () => { const s = v8.getHeapSpaceStatistics(); for (let i = 0; i < s.length; i++) if (s[i].space_name === 'new_space') return s[i].space_used_size; return -1; };
function measure(collect: () => void, frame: Frame, bank: SpringBank, row: Float32Array, acc: Float64Array): { growth: number; t0: number; t1: number } {
  collect(); collect();
  const p0 = newSpace(), p1 = newSpace(), overhead = p1 - p0;
  const before = newSpace(), t0 = performance.now();
  for (let f = 3000; f < 13000; f++) frame(bank, row, acc, f);
  const t1 = performance.now();
  return { growth: newSpace() - before - overhead, t0, t1 };
}

function probeFrames(collect: () => void): { growth: number; baseline: number; t0: number; t1: number; sum: number } {
  const bank = createSpringBank(ANIMALS), row = new Float32Array(ANIMALS * ROW_TEXELS * 4), acc = new Float64Array(3);
  for (let f = 0; f < 3000; f++) { emptyFrame(bank, row, acc, f); probeFrame(bank, row, acc, f); }
  const base = measure(collect, emptyFrame, bank, row, acc);
  const full = measure(collect, probeFrame, bank, row, acc);
  let sum = 0;
  for (let k = 0; k < row.length; k++) sum += row[k];
  return { growth: full.growth - base.growth, baseline: base.growth, t0: full.t0, t1: full.t1, sum };
}

if (process.env.SPRINGS_ALLOC_PROBE === '1') {
  const collect = (globalThis as { gc?: () => void }).gc;
  if (!collect) throw new Error('the probe needs --expose-gc');
  const at: number[] = [];
  const obs = new PerformanceObserver(list => { for (const e of list.getEntries()) at.push(e.startTime); });
  obs.observe({ entryTypes: ['gc'] });
  const { growth, baseline, t0, t1, sum } = probeFrames(collect);
  await new Promise(res => setTimeout(res, 50));
  obs.disconnect();
  process.stdout.write(JSON.stringify({ frames: 10000, animals: ANIMALS, gc: at.filter(t => t >= t0 && t <= t1).length, growth, baseline, finite: Number.isFinite(sum) }) + '\n');
} else {

test('half-life constant: (1 + u)·e^(−u) = ½', () => {
  assert.ok(Math.abs((1 + HALF_LIFE_U) * Math.exp(-HALF_LIFE_U) - 0.5) < 1e-14);
});

test('GD-2: every channel falls to half its released displacement within 5% of its half-life', () => {
  assert.equal(SPRING_PARAMS.halfLife[SPRING.earL], 0.045); assert.equal(SPRING_PARAMS.halfLife[SPRING.earR], 0.045);
  assert.equal(SPRING_PARAMS.halfLife[SPRING.infantCling], 0.08);
  for (let ch = 0; ch < SPRING_CHANNELS; ch++) {
    const bank = createSpringBank(1), x0 = 0.5 * SPRING_PARAMS.clamp[ch], dt = 1 / 4000;
    bank.x[ch] = x0;
    let t = 0;
    while (bank.x[ch] > 0.5 * x0 && t < 1) { stepSpring(bank, 0, ch, 0, dt); t += dt; }
    const hl = SPRING_PARAMS.halfLife[ch];
    assert.ok(Math.abs(t - hl) / hl < 0.05, `channel ${ch}: half at ${(t * 1000).toFixed(2)} ms, constant ${(hl * 1000).toFixed(1)} ms`);
    assert.ok(bank.x[ch] >= 0, 'critically damped: no overshoot past rest');
  }
});

test('exact solution: the same state after 90 ms in 1 step, 9 steps or 900 steps', () => {
  const run = (n: number) => {
    const bank = createSpringBank(1);
    bank.x[SPRING.ruff] = 0.1; bank.v[SPRING.ruff] = -2;
    for (let k = 0; k < n; k++) stepSpring(bank, 0, SPRING.ruff, 3, 0.09 / n);
    return [bank.x[SPRING.ruff], bank.v[SPRING.ruff]];
  };
  const a = run(1), b = run(9), c = run(900);
  assert.ok(Math.abs(a[0] - c[0]) < 1e-5 && Math.abs(b[0] - c[0]) < 1e-5, `${a[0]} ${b[0]} ${c[0]}`);
  assert.ok(Math.abs(a[1] - c[1]) < 1e-3 && Math.abs(b[1] - c[1]) < 1e-3);
});

test('GD-2: clamps hold under a 20 rad/s² shake and a 20 m/s² body shake (ears ±0.16, infant cling ±0.14)', () => {
  assert.equal(SPRING_PARAMS.clamp[SPRING.earL], 0.16); assert.equal(SPRING_PARAMS.clamp[SPRING.infantCling], 0.14);
  // Direct angular drive of 20 rad/s², swept through each channel's resonance, then the same through the gains.
  for (let ch = 0; ch < SPRING_CHANNELS; ch++) {
    // x is stored as float32, so the clamp holds at float32 precision.
    const bank = createSpringBank(1), lim = Math.fround(SPRING_PARAMS.clamp[ch]);
    for (let f = 0; f < 6000; f++) {
      const w = (2 * Math.PI) * (0.5 + 30 * f / 6000);
      stepSpring(bank, 0, ch, 20 * Math.sign(Math.sin(w * f / 1000)), 1 / 1000);
      assert.ok(Math.abs(bank.x[ch]) <= lim, `channel ${ch} at ${bank.x[ch]}`);
    }
  }
  const bank = createSpringBank(1);
  let peakEar = 0, peakCling = 0;
  for (let f = 0; f < 3600; f++) {
    shake(f, 0);
    bank.step[0] = f % 5 === 0 ? 1 / 30 : 1 / 60;
    stepSprings(bank, 0, ACC, 0);
    for (let ch = 0; ch < SPRING_CHANNELS; ch++) assert.ok(Math.abs(springValue(bank, 0, ch)) <= Math.fround(SPRING_PARAMS.clamp[ch]), `channel ${ch} past its clamp`);
    peakEar = Math.max(peakEar, Math.abs(springValue(bank, 0, SPRING.earL)), Math.abs(springValue(bank, 0, SPRING.earR)));
    peakCling = Math.max(peakCling, Math.abs(springValue(bank, 0, SPRING.infantCling)));
  }
  assert.equal(peakEar, Math.fround(0.16), 'the shake reaches the ear clamp');
  assert.equal(peakCling, Math.fround(0.14), 'and the cling clamp');
});

test('inertial response: tissue lags opposite to the body, and P8 carries the lagged acceleration and the infant rock', () => {
  const bank = createSpringBank(4), row = new Float32Array(4 * ROW_TEXELS * 4), off = (2 * ROW_TEXELS + ROW.P8) * 4;
  writeP8(bank, 2, row, off);
  assert.deepEqual(Array.from(row.subarray(off, off + 4)), [0, 0, 0, 0], 'exactly neutral at rest');
  bank.step[0] = 1 / 60;
  for (let f = 0; f < 600; f++) stepSprings(bank, 2, Float64Array.of(0.6, -1, 0.4), 0);
  assert.ok(springValue(bank, 2, SPRING.bellyY) > 0, 'downward body acceleration lifts the belly');
  assert.ok(springValue(bank, 2, SPRING.earL) > 0);
  writeP8(bank, 2, row, off);
  const p8 = Array.from(row.subarray(off, off + 4));
  assert.ok(Math.abs(p8[0] - 0.6) < 1e-4 && Math.abs(p8[1] + 1) < 1e-4 && Math.abs(p8[2] - 0.4) < 1e-4, `steady state equals the input: ${p8}`);
  assert.equal(p8[3], springValue(bank, 2, SPRING.infantCling));
  assert.ok(p8[3] < 0, 'forward and lateral acceleration rocks the infant back');
  // Only the P8 texel of that row was written.
  for (let k = 0; k < row.length; k++) if (k < off || k >= off + 4) assert.equal(row[k], 0);
  // The neighbours are untouched, and a step transient lags the input.
  assert.equal(springValue(bank, 1, SPRING.bellyY), 0);
  const fresh = createSpringBank(1);
  fresh.step[0] = 1 / 60;
  stepSprings(fresh, 0, Float32Array.of(0, -1, 0), 0);
  writeP8(fresh, 0, row, 0);
  assert.ok(row[1] > -1 && row[1] < 0, `one frame in, P8.y ${row[1]} has not caught up with −1`);
});

test('cut reset, junk input, determinism', () => {
  const bank = createSpringBank(3);
  bank.step[0] = 1 / 60;
  for (let f = 0; f < 100; f++) { shake(f, 1); stepSprings(bank, 1, ACC, 0); }
  assert.ok(bank.x.some(v => v !== 0));
  resetSprings(bank, 1);
  assert.ok(bank.x.every(v => v === 0) && bank.v.every(v => v === 0));
  bank.step[0] = NaN; stepSprings(bank, 0, Float64Array.of(NaN, Infinity, -Infinity), 0);
  bank.step[0] = -1; stepSprings(bank, 0, Float64Array.of(1, 1, 1), 0);
  bank.step[0] = 10; stepSprings(bank, 0, Float64Array.of(1, 1, 1), 0);
  assert.ok(bank.x.every(Number.isFinite) && bank.v.every(Number.isFinite));
  resetAllSprings(bank);
  assert.ok(bank.x.every(v => v === 0));
  const run = () => { const b = createSpringBank(8); for (let f = 0; f < 2000; f++) { b.step[0] = f % 3 ? 1 / 60 : 1 / 144; for (let a = 0; a < 8; a++) { shake(f, a); stepSprings(b, a, ACC, 0); } } return Buffer.from(b.x.buffer).toString('base64') + Buffer.from(b.v.buffer).toString('base64'); };
  assert.equal(run(), run());
});

test('GD-2: 10,000 frames of 160 animals allocate nothing (0 collections, new space growth ≤ 64 KiB)', () => {
  const file = fileURLToPath(import.meta.url);
  // Synchronous compilation: optimized code lands at the same frame on every run, so the numbers repeat.
  const res = spawnSync(process.execPath, ['--expose-gc', '--no-concurrent-recompilation', '--import', 'tsx', file], { encoding: 'utf8', timeout: 300000, env: { ...process.env, SPRINGS_ALLOC_PROBE: '1' } });
  assert.equal(res.status, 0, res.stderr.slice(-2000));
  const p = JSON.parse(res.stdout.trim().split('\n').pop()!) as { frames: number; animals: number; gc: number; growth: number; baseline: number; finite: boolean };
  assert.equal(p.frames, 10000); assert.equal(p.animals, 160); assert.ok(p.finite);
  assert.equal(p.gc, 0, `${p.gc} garbage collections in 10,000 frames`);
  assert.ok(p.growth <= 64 * 1024, `new space grew ${p.growth} B more than the bare harness loop (${p.baseline} B)`);
});

}
