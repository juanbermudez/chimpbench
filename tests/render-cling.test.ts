// Infant cling (GK-12): the rider turns with its mother 60–150 ms late at any frame rate, never more than ±0.14 rad
// behind, its root stays within 6 cm of the seat, and its hand targets sit on the fur cylinder.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { CLING_CLAMP, CLING_HALF_LIFE, CLING_ZETA, FUR_RADIUS_K, clingRoot, createCling, furTarget, resetCling, stepCling } from '../src/render/creatures/cling';

const RATES = [30, 60, 144];

/** Seconds until the infant has turned half of a mother's step turn of `step` rad (linear between frames). */
function halfTurnTime(hz: number, step: number): number {
  const s = createCling(1), dt = 1 / hz;
  stepCling(s, 0, 0, 0, 0, dt);
  stepCling(s, 0, step, 0, 0, 0); // the turn happens at t = 0
  let prev = s.out[0], t = 0;
  for (let i = 0; i < hz * 2; i++) {
    stepCling(s, 0, step, 0, 0, dt);
    const y = s.out[0];
    if (y >= step / 2) return t + dt * (step / 2 - prev) / (y - prev);
    prev = y; t += dt;
  }
  return Infinity;
}

test('cling constants are the plan values', () => {
  assert.equal(CLING_HALF_LIFE, 0.08);
  assert.equal(CLING_ZETA, 0.7);
  assert.equal(CLING_CLAMP, 0.14);
  assert.equal(FUR_RADIUS_K, 0.12);
});

test('GK-12: a small step turn reaches the infant 60–150 ms late, the same at 30, 60 and 144 Hz', () => {
  const ts = RATES.map(hz => halfTurnTime(hz, 0.1));
  for (const t of ts) assert.ok(t >= 0.06 && t <= 0.15, `half-turn lag ${(t * 1000).toFixed(1)} ms`);
  // (The crossing is interpolated between frames, so coarse rates read it a fraction of a millisecond off.)
  assert.ok(Math.max(...ts) - Math.min(...ts) < 0.001, `rates disagree: ${ts.map(t => (t * 1000).toFixed(3)).join(', ')} ms`);
});

test('GK-12: the spring is exact, so the lag at a shared instant is the same at 30, 60 and 144 Hz', () => {
  // 1/6 s is a whole number of frames at every rate.
  const at = (hz: number, sec: number) => {
    const s = createCling(1), dt = 1 / hz;
    stepCling(s, 0, 0, 0, 0, dt); stepCling(s, 0, 0.1, -0.05, 0.03, 0);
    for (let i = 0; i < Math.round(sec * hz); i++) stepCling(s, 0, 0.1, -0.05, 0.03, dt);
    return [...s.lag];
  };
  for (const sec of [1 / 6, 1 / 3, 1 / 2]) {
    const ref = at(30, sec);
    for (const hz of [60, 144]) at(hz, sec).forEach((v, k) => assert.ok(Math.abs(v - ref[k]) < 1e-12, `${hz} Hz t ${sec} axis ${k}: ${v} vs ${ref[k]}`));
  }
});

test('GK-12: under a steady turn the infant trails its mother by 60–150 ms', () => {
  for (const hz of RATES) {
    const s = createCling(1), dt = 1 / hz, w = 0.8;
    let yaw = 0;
    for (let i = 0; i < hz * 3; i++) { yaw += w * dt; stepCling(s, 0, yaw, 0, 0, dt); }
    const delay = (yaw - s.out[0]) / w;
    assert.ok(delay >= 0.06 && delay <= 0.15, `${hz} Hz: steady delay ${(delay * 1000).toFixed(1)} ms`);
  }
});

test('GK-12: the lag never exceeds ±0.14 rad on any axis, and recovers to zero once the mother stops', () => {
  for (const hz of RATES) {
    const s = createCling(1), dt = 1 / hz;
    let yaw = 0, pitch = 0, roll = 0, worst = 0;
    for (let i = 0; i < hz * 4; i++) {
      const t = i * dt;
      if (t < 2) { yaw += 4 * Math.sin(3 * t) * dt; pitch = 0.5 * Math.sin(5 * t); roll = (i % 20 < 10 ? 0.6 : -0.6); }
      stepCling(s, 0, yaw, pitch, roll, dt);
      for (let k = 0; k < 3; k++) worst = Math.max(worst, Math.abs(s.lag[k]));
    }
    assert.ok(worst <= CLING_CLAMP + 1e-15, `${hz} Hz: lag ${worst}`);
    assert.ok(worst > 0.13, `${hz} Hz: the clamp is reached on the sharp turns (${worst})`);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(s.lag[k]) < 1e-4, `${hz} Hz axis ${k}: settled lag ${s.lag[k]}`);
  }
});

test('GK-12: a turn across ±π takes the short way round', () => {
  const s = createCling(1);
  stepCling(s, 0, Math.PI - 0.02, 0, 0, 1 / 60);
  stepCling(s, 0, -Math.PI + 0.02, 0, 0, 1 / 60);
  assert.ok(Math.abs(s.lag[0]) < 0.05, `lag ${s.lag[0]}`);
});

test('the first step and a reset start with no lag', () => {
  const s = createCling(2);
  stepCling(s, 1, 1.3, 0.2, -0.1, 1 / 60);
  assert.deepEqual([...s.out.subarray(3)], [1.3, 0.2, -0.1]);
  stepCling(s, 1, 1.4, 0.2, -0.1, 1 / 60);
  assert.ok(s.lag[3] < 0);
  resetCling(s, 1);
  stepCling(s, 1, -2, 0, 0, 1 / 60);
  assert.deepEqual([...s.out.subarray(3)], [-2, 0, 0]);
  assert.deepEqual([...s.out.subarray(0, 3)], [0, 0, 0], 'slot 0 untouched');
});

test('GK-12: the root swings about the grip and stays within 6 cm of the seat', () => {
  // An infant's seat anchor sits at most ~0.3 m from its grip; at the clamp that is 2·0.3·sin(0.07) = 4.2 cm.
  for (const r of [0.08, 0.18, 0.3]) for (const lag of [-CLING_CLAMP, -0.05, 0, 0.09, CLING_CLAMP]) for (const a of [0, 1.1, 2.7]) {
    const out = new Float64Array(3), gx = 3, gy = 1.2, gz = -2, ax = gx + r * Math.cos(a), az = gz + r * Math.sin(a);
    clingRoot(ax, gy + 0.05, az, gx, gy, gz, lag, out);
    const d = Math.hypot(out[0] - ax, out[1] - (gy + 0.05), out[2] - az);
    assert.ok(d <= 0.06, `r ${r} lag ${lag}: ${d}`);
    assert.ok(Math.abs(d - 2 * r * Math.sin(Math.abs(lag) / 2)) < 1e-12, 'a chord of the swing');
    assert.ok(Math.abs(Math.hypot(out[0] - gx, out[2] - gz) - r) < 1e-12, 'distance to the grip kept');
  }
});

test('GK-12: hand targets lie on the fur cylinder (gap ≤ 1 cm), also from the axis', () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const out = new Float64Array(3);
  for (let i = 0; i < 400; i++) {
    const size = 0.9 + 0.6 * rnd(), ax = rnd(), ay = 0.5 + rnd(), az = rnd();
    const bx = ax + 0.4 * (rnd() - 0.5), by = ay + 0.2 * rnd(), bz = az + 0.4 + 0.2 * rnd();
    const onAxis = i % 10 === 0, t = rnd();
    const hx = onAxis ? ax + (bx - ax) * t : ax + 0.5 * (rnd() - 0.5), hy = onAxis ? ay + (by - ay) * t : ay + 0.5 * (rnd() - 0.5), hz = onAxis ? az + (bz - az) * t : az + 0.6 * rnd();
    furTarget(hx, hy, hz, ax, ay, az, bx, by, bz, size, 1, 0, out);
    const ux = bx - ax, uy = by - ay, uz = bz - az, L2 = ux * ux + uy * uy + uz * uz;
    const tt = Math.min(1, Math.max(0, ((out[0] - ax) * ux + (out[1] - ay) * uy + (out[2] - az) * uz) / L2));
    const dist = Math.hypot(out[0] - ax - ux * tt, out[1] - ay - uy * tt, out[2] - az - uz * tt);
    assert.ok(Math.abs(dist - FUR_RADIUS_K * size) <= 0.01, `#${i}: gap ${Math.abs(dist - FUR_RADIUS_K * size)}`);
    assert.ok(Math.abs(dist - FUR_RADIUS_K * size) < 1e-9, `#${i}: on the surface`);
  }
});

test('cling is deterministic', () => {
  const run = () => {
    const s = createCling(3), dt = 1 / 60;
    for (let i = 0; i < 600; i++) for (let k = 0; k < 3; k++) stepCling(s, k, Math.sin(i * 0.05 + k) * 2, 0.1 * Math.cos(i * 0.1), 0, dt);
    return Buffer.from(s.out.buffer).toString('hex') + Buffer.from(s.rate.buffer).toString('hex');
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

test('the cling helpers allocate nothing per call', () => {
  const HEAD = `const C = await import('./src/render/creatures/cling.ts');
const st = C.createCling(8), out = new Float64Array(3);`;
  // (Arguments are literals: stepCling is too large for V8 to inline, and a number computed in the loop and handed to a
  // call that is not inlined is boxed by the caller, as for any number argument; the function itself must add nothing.
  // Alternating 0.3 / -0.4 rad still turns the mother every frame, so the take-up and the clamp run.)
  for (const call of ['if (i & 1) C.stepCling(st, i & 7, 0.3, 0.2, -0.1, 1 / 60); else C.stepCling(st, i & 7, -0.4, -0.2, 0.1, 1 / 60)', 'C.clingRoot(1, 2, 3, 1.1, 2, 3.2, 0.1, out, 0)', 'C.furTarget(0.3, 1.1, 0.2, 0, 1, 0, 0, 1.1, 0.5, 1.2, 1, 0, out, 0)']) {
    const per = allocPerCall(`${HEAD}\nfunction run(n) { for (let i = 0; i < n; i++) { const s = (i % 997) / 997; ${call}; } }`);
    assert.ok(per < 1, `${call}: ${per.toFixed(3)} B a call`);
  }
});
