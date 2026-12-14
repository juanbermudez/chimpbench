import assert from 'node:assert/strict';
import test from 'node:test';
import { applyInertia, blinkAt, createBlink, createInertia, inertialize, springStep, startInertia, createHeadLag, stepHeadLag } from '../src/render/creatures/secondary';
import { createFK, createMorph, createPose, solveFK, quat } from '../src/render/creatures/rig';

test('inertialization starts at the offset with its velocity and ends at zero', () => {
  const x0 = 0.8, v0 = -1.5, t1 = 0.5, e = 1e-5;
  assert.ok(Math.abs(inertialize(x0, v0, t1, 0) - x0) < 1e-9);
  assert.ok(Math.abs((inertialize(x0, v0, t1, e) - x0) / e - v0) < 1e-3);
  assert.equal(inertialize(x0, v0, t1, t1), 0);
});

test('inertialization decays monotonically and never overshoots zero', () => {
  for (const [x0, v0] of [[1, 0], [1, -0.5], [-0.6, 2], [0.3, 4], [1, -30]]) {
    let last = Math.abs(x0);
    for (let t = 0; t <= 0.6; t += 0.005) {
      const x = inertialize(x0, v0, 0.5, t);
      assert.ok(x * Math.sign(x0) >= -1e-9, `overshoot for x0=${x0} v0=${v0} at ${t}`);
      assert.ok(Math.abs(x) <= last + 1e-9, `grew for x0=${x0} v0=${v0} at ${t}`);
      last = Math.abs(x);
    }
  }
});

test('pose inertialization blends a whole buffer and skips masked channels', () => {
  const s = createInertia(3);
  const src = new Float32Array([1, 2, 3]), vel = new Float32Array(3), dst = new Float32Array([0, 0, 0]);
  startInertia(s, src, vel, dst, 0.3, new Uint8Array([0, 1, 0]));
  const out = new Float32Array(3);
  applyInertia(s, out, 1e-4);
  assert.ok(Math.abs(out[0] - 1) < 1e-3 && out[1] === 0 && Math.abs(out[2] - 3) < 1e-3);
});

test('the spring is independent of the frame rate', () => {
  const a = { x: 0, v: 0 }, b = { x: 0, v: 0 };
  for (let i = 0; i < 60; i++) { springStep(a, 1, 0.2, 0.008); springStep(a, 1, 0.2, 0.008); springStep(b, 1, 0.2, 0.016); }
  assert.ok(Math.abs(a.x - b.x) < 1e-3 && Math.abs(a.v - b.v) < 1e-3);
});

test('blinks are irregular, deterministic per id and not in sync between animals', () => {
  const times = (id: number) => { const b = createBlink(id), out: number[] = []; let prev = 0; for (let t = 0; t < 60; t += 1 / 60) { const v = blinkAt(b, id, t); if (v > 0 && prev === 0) out.push(t); prev = v; } return out; };
  const a = times(7), a2 = times(7), b = times(8);
  assert.deepEqual(a, a2);
  const iv = a.slice(1).map((t, i) => t - a[i]);
  const m = iv.reduce((x, y) => x + y, 0) / iv.length, sd = Math.sqrt(iv.reduce((x, y) => x + (y - m) ** 2, 0) / iv.length);
  assert.ok(sd / m >= 0.4, `interval CV ${(sd / m).toFixed(2)}`);
  let run = 0, maxRun = 0;
  for (const t of a) { if (b.some(u => Math.abs(u - t) < 0.1)) maxRun = Math.max(maxRun, ++run); else run = 0; }
  assert.ok(maxRun <= 3);
});

test('attention holds its target, yields to higher priorities, and is deterministic per id', async () => {
  const { createAttention, selectAttention } = await import('../src/render/creatures/secondary');
  const s = createAttention();
  selectAttention(s, [{ pri: 1, key: 5 }], 1, 0, 3);
  const held = s.key, until = s.until;
  assert.ok(until >= 1.5 && until <= 6);
  // Same candidates inside the hold: no change.
  assert.equal(selectAttention(s, [{ pri: 1, key: 5 }, { pri: 1, key: 9 }], 2, 1, 3), false);
  assert.equal(s.key, held);
  // A heard call (priority 3) preempts at once.
  assert.equal(selectAttention(s, [{ pri: 1, key: 5 }, { pri: 3, key: 12 }], 2, 1.1, 3), true);
  assert.equal(s.key, 12);
  // Lower priority cannot take over before the hold ends.
  assert.equal(selectAttention(s, [{ pri: 3, key: 12 }, { pri: 2, key: 7 }], 2, 1.2, 3), false);
  const a = createAttention(), b = createAttention();
  for (let t = 0; t < 30; t += 0.5) { selectAttention(a, [{ pri: 1, key: 4 }], 1, t, 11); selectAttention(b, [{ pri: 1, key: 4 }], 1, t, 11); }
  assert.deepEqual(a, b);
});

test('head lag follows the shortest chest turn once and survives repeated FK solves', () => {
  const values: number[][] = [];
  for (const hz of [30, 60, 120]) for (const sign of [1, -1]) {
    const s = createHeadLag(), q = new Float32Array(4), trace = [];
    for (let i = 0; i <= hz; i++) {
      const yaw = 3 + Math.min(i / hz, 0.5);
      quat.fromEuler(q, 0, 0, yaw > Math.PI ? yaw - 2 * Math.PI : yaw, 0);
      if (i % 2) for (let j = 0; j < 4; j++) q[j] *= sign;
      stepHeadLag(s, q, 1 / hz, 1, false);
      assert.ok(Math.hypot(...s.lag) <= 0.100001);
      if (i % (hz / 30) === 0) trace.push(s.lag[1]);
      if (i === hz / 2) {
        assert.ok(s.lag[1] < -0.04);
        const fk = createFK(), m = createMorph(), p = createPose();
        solveFK(p, m, fk, null, undefined, s.lag);
        const before = fk.q.slice(); solveFK(p, m, fk, null, undefined, s.lag);
        assert.deepEqual(fk.q, before);
      }
    }
    assert.ok(Math.abs(s.lag[1]) < 0.002);
    stepHeadLag(s, q, 1 / hz, 1, true);
    assert.deepEqual([...s.lag], [0, 0, 0]); values.push(trace);
  }
  for (const trace of values) trace.forEach((v, i) => assert.ok(Math.abs(v - values[0][i]) < 0.003));
});

// ---------------------------------------------------------------------------
// Wave C2-D, gate GK-16 (PLAN-FABLE-CHAR-MOTION §1.5, §4.2): ear flicks are discrete hashed events, never a sine.
// ---------------------------------------------------------------------------
import { readFileSync as readSecondarySource } from 'node:fs';
import v8 from 'node:v8';
import vm from 'node:vm';
import { B as BONE } from '../src/render/creatures/rig';
import { EAR_FLICK_RAD, EAR_FLICK_S, EAR_GAP, EF, addEarFlick, createEarFlick, earFlickAt, earFlickGap, earFlickStep, hashUnit } from '../src/render/creatures/secondary';

v8.setFlagsFromString('--expose-gc');
const collect = vm.runInNewContext('gc') as () => void;
const newSpaceUsed = () => { for (const s of v8.getHeapSpaceStatistics()) if (s.space_name === 'new_space') return s.space_used_size; return -1; };
function bytesAllocated(fn: (i: number) => void, n = 200000, warm = n): number {
  for (let i = 0; i < warm; i++) fn(i);
  collect();
  const prof = new v8.GCProfiler(); prof.start();
  const a = newSpaceUsed();
  for (let i = 0; i < n; i++) fn(i);
  const b = newSpaceUsed(), gcs = prof.stop()?.statistics.length ?? 0;
  return gcs > 0 ? Infinity : b - a;
}
/** Flick onsets of one animal read off the drawn weights over `seconds` at `fps`: [time, left, right] when either ear starts to move. */
function flicks(id: number, seconds: number, fps: number): [number, boolean, boolean][] {
  const e = createEarFlick(id), out = new Float32Array(2), on: [number, boolean, boolean][] = [];
  let was = false;
  for (let f = 0; f <= seconds * fps; f++) {
    earFlickAt(e, id, f / fps, out);
    const moving = out[0] > 0 || out[1] > 0;
    if (moving && !was) on.push([f / fps, out[0] > 0, out[1] > 0]);
    was = moving;
  }
  return on;
}
function autocorr(x: number[], lag: number): number {
  const n = x.length, m = x.reduce((s, v) => s + v, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { den += (x[i] - m) ** 2; if (i + lag < n) num += (x[i] - m) * (x[i + lag] - m); }
  return num / den;
}

test('GK-16: ear-flick gaps lie in [3, 15] s, their autocorrelation at lags 1 to 5 is under 0.2, and they are not periodic', () => {
  const fps = 120;
  for (const id of [1, 2, 7, 42, 99, 1234]) {
    const on = flicks(id, 3600, fps), gaps = on.slice(1).map((f, i) => f[0] - on[i][0]);
    assert.ok(gaps.length > 300, `id ${id}: ${gaps.length} gaps in an hour`);
    const lo = Math.min(...gaps), hi = Math.max(...gaps);
    assert.ok(lo >= EAR_GAP[0] - 1 / fps && hi <= EAR_GAP[1] + 1 / fps, `id ${id}: gaps from ${lo.toFixed(3)} to ${hi.toFixed(3)} s`);
    for (let lag = 1; lag <= 5; lag++) { const r = autocorr(gaps, lag); assert.ok(Math.abs(r) < 0.2, `id ${id}, lag ${lag}: autocorrelation ${r.toFixed(3)}`); }
    // A sine (or any fixed rhythm) has one gap; these spread like a uniform draw over [3, 15] (sd 3.46 s).
    const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length, sd = Math.sqrt(gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length);
    assert.ok(Math.abs(mean - 9) < 0.6 && sd > 3 && sd < 3.9, `id ${id}: gaps ${mean.toFixed(2)} ± ${sd.toFixed(2)} s`);
    // Both ears, one at a time and together.
    const left = on.filter(f => f[1] && !f[2]).length, right = on.filter(f => !f[1] && f[2]).length, both = on.filter(f => f[1] && f[2]).length;
    assert.ok(left > 0.2 * on.length && right > 0.2 * on.length && both > 0.15 * on.length, `id ${id}: ${left} left, ${right} right, ${both} both`);
  }
  // Two animals never share a schedule.
  const a = flicks(1, 300, fps).map(f => f[0]), b = flicks(2, 300, fps).map(f => f[0]);
  assert.ok(a.filter(t => b.some(u => Math.abs(u - t) < 0.05)).length <= 2);
  // The schedule the step keeps is earFlickGap's, flick after flick.
  const sched = createEarFlick(5), o2 = new Float32Array(2);
  for (let k = 0; k < 200; k++) { sched[EF.t] = sched[EF.next]; earFlickStep(sched, 5, o2); assert.ok(Math.abs(sched[EF.next] - sched[EF.start] - earFlickGap(5, sched[EF.n] + 1)) < 1e-9 && sched[EF.n] === k); }
  // The gap function is the plan's: 3 + 12 hashUnit(id, n).
  for (let n = 0; n < 50; n++) { const g = earFlickGap(5, n); assert.ok(g >= 3 && g <= 15 && Math.abs(g - (3 + 12 * hashUnit(5, 9101 + n))) < 1e-12); }
  assert.ok(!/Math\.random/.test(readSecondarySource(new URL('../src/render/creatures/secondary.ts', import.meta.url), 'utf8')));
});

test('a flick snaps back and settles within EAR_FLICK_S, is the same at any frame rate, and moves only the ear bones', () => {
  const id = 17, e = createEarFlick(id), out = new Float32Array(2);
  const t0 = e[EF.next];   // the first flick
  let peak = 0, peakAt = 0;
  for (let t = t0 - 0.05; t < t0 + EAR_FLICK_S + 0.05; t += 1 / 1000) { earFlickAt(e, id, t, out); const f = Math.max(out[0], out[1]); if (f > peak) { peak = f; peakAt = t - t0; } if (t < t0 || t >= t0 + EAR_FLICK_S) assert.equal(f, 0); }
  assert.ok(peak >= 0.6 && peak <= 1 && peakAt > 0.05 && peakAt < 0.1, `peak ${peak} at ${peakAt}`);
  // 30 Hz and 144 Hz sample the same function of time.
  const a = createEarFlick(id), b = createEarFlick(id), oa = new Float32Array(2), ob = new Float32Array(2);
  for (let f = 0; f < 30 * 120; f++) { const t = f / 30; earFlickAt(a, id, t, oa); for (let k = 0; k < 4; k++) earFlickAt(b, id, t - (3 - k) / 144, ob); earFlickAt(b, id, t, ob); assert.deepEqual(oa, ob); }
  const v = new Float32Array(BONE.earR * 3 + 3);
  addEarFlick(v, 1, 0.5);
  assert.ok(Math.abs(v[BONE.earL * 3 + 1] - EAR_FLICK_RAD) < 1e-7 && Math.abs(v[BONE.earR * 3 + 1] + 0.5 * EAR_FLICK_RAD) < 1e-7);
  assert.equal(v.filter(x => x !== 0).length, 2);
});

test('ear flicks allocate nothing once warm', () => {
  const e = createEarFlick(3), out = new Float32Array(2);
  // (The clock lives in the state array: a number kept in a closure variable would be boxed by the test itself.)
  // The scheduling branch runs once a flick (every 3 to 15 s). Until the step has been optimized with that branch in
  // it, unoptimized code boxes numbers there (measured: up to 0.5 MB per 200,000 steps in the first million), so the
  // warm-up is 4 million steps at 60 Hz, about 7,400 flicks. Warm, 200,000 steps allocate what an empty loop does.
  const bytes = bytesAllocated(() => { e[EF.t] += 1 / 60; earFlickStep(e, 3, out); }, 200000, 4000000);
  assert.ok(bytes < 16 * 1024, `${bytes} B over 200,000 steps`);
});
