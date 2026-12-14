// Crown leaps (GK-14): a gap over 1.2 m is crossed on a parabola with apex max(0.25, 0.2·d) above the chord that
// arrives exactly at the end; the landing dips at most 6 cm and has settled by 0.35 s.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { LAND_DIP_MAX, LEAP_APEX_K, LEAP_APEX_MIN, LEAP_GAP_M, createLand, landDepth, landDip, leapApex, leapNeeded, leapPoint, leapY, startLanding, stepLanding } from '../src/render/creatures/leap';

const RATES = [30, 60, 144];

test('leap constants are the plan values', () => {
  assert.equal(LEAP_GAP_M, 1.2);
  assert.equal(LEAP_APEX_MIN, 0.25);
  assert.equal(LEAP_APEX_K, 0.2);
  assert.equal(LAND_DIP_MAX, 0.06);
});

test('GK-14: only gaps over 1.2 m are leapt', () => {
  assert.equal(leapNeeded(1.2), false);
  assert.equal(leapNeeded(1.19), false);
  assert.equal(leapNeeded(1.2001), true);
  assert.equal(leapNeeded(4), true);
});

test('GK-14: apex is max(0.25, 0.2·d) above the chord, at mid-flight', () => {
  for (const d of [1.21, 1.25, 2, 3, 5]) {
    const h = Math.max(0.25, 0.2 * d);
    assert.ok(Math.abs(leapApex(d) - h) < 1e-15, `d ${d}`);
    for (const [y0, y1] of [[2, 2], [3, 1.5], [1, 4]]) {
      let peak = -Infinity;
      for (let i = 0; i <= 1000; i++) { const u = i / 1000; peak = Math.max(peak, leapY(u * 0.8, 0.8, y0, y1, d) - (y0 + (y1 - y0) * u)); }
      assert.ok(Math.abs(peak - h) < 1e-12, `d ${d} y ${y0}→${y1}: apex ${peak}`);
    }
  }
});

test('GK-14: the leap starts where it starts and arrives exactly, on the first frame at or past T', () => {
  for (const hz of RATES) for (const T of [0.47, 0.6, 0.93]) {
    const out = new Float64Array(3), dt = 1 / hz;
    leapPoint(0, T, 1, 5, -2, 3.1, 4.2, 0.4, out);
    assert.deepEqual([...out], [1, 5, -2]);
    let t = 0, frames = 0;
    while (t < T) { t += dt; frames++; leapPoint(t, T, 1, 5, -2, 3.1, 4.2, 0.4, out); }
    assert.deepEqual([...out], [3.1, 4.2, 0.4], `${hz} Hz T ${T}`);
    assert.equal(frames, Math.ceil(T / dt - 1e-9), 'within one frame of T');
    const at = new Float64Array(3);
    leapPoint(T, T, 1, 5, -2, 3.1, 4.2, 0.4, at);
    assert.deepEqual([...at], [3.1, 4.2, 0.4]);
  }
});

test('GK-14: the leap moves continuously (no jump at the end) and evenly across the plane', () => {
  const out = new Float64Array(3), T = 0.7;
  let px = 1, py = 5, pz = -2;
  for (let i = 1; i <= 7000; i++) {
    leapPoint(i * T / 7000, T, 1, 5, -2, 3.1, 4.2, 0.4, out);
    assert.ok(Math.hypot(out[0] - px, out[1] - py, out[2] - pz) < 0.002, `step ${i}`);
    px = out[0]; py = out[1]; pz = out[2];
  }
});

test('GK-14: the landing dips at most 6 cm', () => {
  assert.equal(landDepth(40, 1.5), LAND_DIP_MAX);
  assert.ok(landDepth(-2, 1.2) > 0 && landDepth(-2, 1.2) < LAND_DIP_MAX);
  assert.equal(landDepth(-2, 1.2), landDepth(2, 1.2));
  for (const depth of [0.01, 0.03, LAND_DIP_MAX]) {
    let lo = 0;
    for (let i = 0; i <= 20000; i++) lo = Math.min(lo, landDip(i * 1e-4, depth));
    assert.ok(lo >= -depth - 1e-15 && lo <= -depth * 0.999, `depth ${depth}: lowest ${lo}`);
    assert.ok(lo >= -LAND_DIP_MAX - 1e-15);
  }
});

test('GK-14: the landing has settled (under 2 % of its depth) from 0.35 s, at any frame rate, and is dropped after 1 s', () => {
  for (const hz of RATES) {
    const s = createLand(4), out = new Float64Array(1), dt = 1 / hz, depth = landDepth(9, 1.4);
    startLanding(s, 2, 9, 1.4);
    let t = 0, deepest = 0;
    for (let i = 0; i < hz * 1.5; i++) {
      stepLanding(s, 2, dt, out); t += dt;
      deepest = Math.min(deepest, out[0]);
      assert.ok(out[0] <= 0 && out[0] >= -LAND_DIP_MAX, `${hz} Hz t ${t}: ${out[0]}`);
      if (t >= 0.35 - 1e-9) assert.ok(Math.abs(out[0]) < 0.02 * depth, `${hz} Hz t ${t.toFixed(3)}: ${out[0]}`);
    }
    assert.ok(deepest < -0.5 * depth, `${hz} Hz: the dip shows (${deepest})`);
    assert.equal(out[0], 0);
    assert.equal(s.depth[2], 0);
    stepLanding(s, 0, dt, out);
    assert.equal(out[0], 0, 'an idle slot writes 0');
  }
});

test('leaps and landings are deterministic', () => {
  const run = () => {
    const out = new Float64Array(3 * 300), s = createLand(1), o = new Float64Array(300);
    startLanding(s, 0, 5, 1.2);
    for (let i = 0; i < 300; i++) { leapPoint(i / 240, 1.1, 0, 2, 0, 2.4, 1.6, 0.8, out, 3 * i); stepLanding(s, 0, 1 / 144, o, i); }
    return Buffer.from(out.buffer).toString('hex') + Buffer.from(o.buffer).toString('hex');
  };
  assert.equal(run(), run());
});

function allocPerCall(setup: string, n = 1e7): number {
  const code = `import { PerformanceObserver } from 'node:perf_hooks';\n${setup}\nrun(${n / 5});\nglobalThis.gc(); globalThis.gc();\nlet gcs = 0; const obs = new PerformanceObserver(l => { gcs += l.getEntries().length; }); obs.observe({ entryTypes: ['gc'] });\nconst h0 = process.memoryUsage().heapUsed; run(${n}); const h1 = process.memoryUsage().heapUsed;\nawait new Promise(r => setTimeout(r, 20)); obs.disconnect();\nconsole.log(JSON.stringify({ grow: h1 - h0, gcs }));`;
  const r = spawnSync(process.execPath, ['--expose-gc', '--max-semi-space-size=1', '--import', 'tsx', '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const p = JSON.parse(r.stdout.trim().split('\n').pop()!) as { grow: number; gcs: number };
  return (Math.max(0, p.grow) + p.gcs * 1048576) / n;
}

test('the leap helpers allocate nothing per call', () => {
  const HEAD = `const L = await import('./src/render/creatures/leap.ts');
const st = L.createLand(8), out = new Float64Array(3), sink = new Float64Array(1);
for (let k = 0; k < 8; k++) L.startLanding(st, k, 4, 1.2);`;
  for (const call of ['L.leapPoint(s, 0.9, 0, 2, 0, 2.4, 1.6, 0.8, out, 0)', 'acc += L.leapY(s, 0.9, 2, 1.6, 2.5)', 'acc += L.landDip(s, 0.04)', 'acc += L.landDepth(s * 9, 1.3)', 'acc += L.leapApex(s * 5)', 'L.stepLanding(st, i & 7, 1e-9, out, 0)']) {
    const per = allocPerCall(`${HEAD}\nfunction run(n) { let acc = 0; for (let i = 0; i < n; i++) { const s = (i % 997) / 997; ${call}; } sink[0] = acc; }`);
    assert.ok(per < 1, `${call}: ${per.toFixed(3)} B a call`);
  }
});
