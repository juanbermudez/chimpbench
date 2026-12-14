import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import test from 'node:test';
import type { LimbInfo, PackedRows, SupportLoads } from '../src/render/env/env-contract';
import { MAX_BEND } from '../src/render/env/shared';
import {
  BranchBank, BRANCH_FLOATS, BRANCH_SLOTS, GateTracker, type GateInput, type LimbSource, limbStiffness, limbSelfMass, phi, dphi,
  WindWake, LocalBendSources, WIND_N, WIND_DISPATCH, WIND_KERNEL_WGSL, windOrigin, modPositive, bendBlade, bendPolyline, BEND_MAX,
  WavePDE, WAVE_N, WAVE_DX, WAVE_C, WAVE_DT, WAVE_DT_SMOOTH, WAVE_HEIGHT_MAX, WAVE_FLUX_MAX, pmlSigma, waveFade, STAMP_FLOATS,
  CascadePool, CanopyWeather, CASCADE_CAPACITY, PARTICLE_FLOATS, KIND_LEAF, KIND_DROPLET, KIND_CHIP, crownEdge, steamFocalFade,
  ambientWind, WATER_RING_SLOTS, WATER_RING_SECTORS, WATER_RING_REACH_M, chartSolid, WebGL2RingAdapter, type WaterMask,
} from '../src/render/env/physics-env';
import {
  createPhysicsEnv, ledgerTotal, PHYSICS_FIXED, PHYSICS_REMAINING, PHYSICS_BUDGET_BYTES, PHYSICS_REMAINING_BYTES, PHYSICS_KERNELS,
  wgslSamplerCount, samplerBudgetOk, toHalf, type PhysicsGpu, type PhysicsFrameInput, type GpuResource, type GpuFormat,
} from '../src/render/webgpu/physics-env';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Horizontal +X limbs: tree t limb l starts at (10t, 5, 3l), length L(t), radius r(t). */
function limbs(length = (_t: number) => 3, radius = (_t: number) => 0.1): LimbSource {
  const fill = (t: number, l: number, out: LimbInfo) => {
    out.ax = 10 * t; out.ay = 5; out.az = 3 * l;
    out.bx = 10 * t + length(t); out.by = 5; out.bz = 3 * l;
    out.radius = radius(t); out.lobeRadius = 1.2; out.u = 0.6; out.tipRadius = 0.02;
    out.objSlot = t * 8 + l; out.limbIndex = l;
    return true;
  };
  return {
    limbGeometry: (t, l, out) => t >= 0 && l >= 0 && l < 4 && fill(t, l, out),
    limbInfo: (t, seed, out) => t >= 0 && t < 100 && fill(t, Math.floor(seed) % 4, out),
  };
}

function loads(): SupportLoads & { serial: number; count: number } {
  return { serial: 1, count: 0, ids: new Int32Array(160 * 4), values: new Float32Array(160 * 8) };
}
function row(L: SupportLoads & { count: number }, i: number, actor: number, tree: number, limb: number, bits: number,
             u: number, kg: number, approach = 0, weight = 1, shake = 0, wx = 0, wz = 0) {
  L.ids.set([actor, tree, limb, bits], 4 * i);
  L.values.set([u, kg, approach, weight, shake, wx, wz, 0], 8 * i);
  L.count = Math.max(L.count, i + 1);
}

function gateInput(over: Partial<GateInput> = {}): GateInput {
  return { realDt: 1 / 60, elapsed: 0, simRate: 1, focusX: 0, focusZ: 0, farRTS: false, reducedMotion: false, cut: false,
    frozen: false, paused: false, suppressedPlayback: false, backgroundResume: false, ...over };
}

/** Steps a gate with a running clock; the first update is a reset by design. */
class Clock {
  readonly tracker = new GateTracker();
  readonly input = gateInput();
  t = 0;
  tick(dt = 1 / 60, over: Partial<GateInput> = {}) {
    this.t += dt;
    // Overrides last one frame; everything else returns to defaults.
    Object.assign(this.input, gateInput(), { realDt: dt, elapsed: this.t, ...over });
    return this.tracker.update(this.input);
  }
}

const ctx = { elapsed: 0, focusX: 10, focusZ: 0, windX: 0, windZ: 0 };
const v3 = () => ({ x: 0, y: 0, z: 0, set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; return this; } });
const rows = (n: number, stride = 8): PackedRows & { count: number } => ({ count: 0, data: new Float32Array(n * stride) });

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

test('gate clamps dt, never scales it by simRate, and detects every discontinuity', () => {
  const c = new Clock();
  c.tick();
  let g = c.tick(1 / 60, { simRate: 1 });
  assert.equal(g.dt, 1 / 60); assert.equal(g.reset, false); assert.equal(g.impulseScale, 1); assert.equal(g.speedCap, Infinity);
  g = c.tick(1 / 60, { simRate: 1000 });
  assert.equal(g.dt, 1 / 60, 'dt is independent of simulation rate'); assert.equal(g.suppressed, true); assert.equal(g.impulseScale, 0);
  g = c.tick(1 / 60, { simRate: 120 });
  assert.ok(Math.abs(g.impulseScale - 0.5) < 1e-12); assert.equal(g.speedCap, 4.5); assert.equal(g.allowFruit, false);
  g = c.tick(0.08, { simRate: 1 });
  assert.equal(g.dt, 0.05); assert.equal(g.reset, false);
  assert.equal(c.tick(0.11).reset, true, 'dt > 0.1 s');
  c.tick();
  assert.equal(c.tick(1 / 60, { focusX: 16.5 }).reset, true, 'focus jump > 16 m');
  c.tick(1 / 60, { focusX: 16.5 });
  c.t -= 1;
  assert.equal(c.tick(1 / 60, { focusX: 16.5 }).reset, true, 'clock reversal');
  assert.equal(c.tick(1 / 60, { focusX: 16.5, cut: true }).reset, true, 'mode cut');
  assert.equal(c.tick(1 / 60, { focusX: 16.5, backgroundResume: true }).reset, true, 'background resume');
  assert.equal(c.tick(1 / 60, { focusX: 16.5, frozen: true }).dt, 0, 'frozen capture clock');
  g = c.tick(1 / 60, { focusX: 16.5, reducedMotion: true });
  assert.equal(g.displayScale, 0.25);
  g = c.tick(1 / 60, { focusX: 16.5, paused: true });
  assert.equal(g.impulseScale, 0); assert.equal(g.suppressed, false);
  assert.equal(c.tick(1 / 60, { focusX: 16.5, farRTS: true }).suppressed, true);
});

// ---------------------------------------------------------------------------
// Cantilevers
// ---------------------------------------------------------------------------

test('cantilever constants follow Euler-Bernoulli with the Ritz tip mode', () => {
  const r = 0.08, L = 3, rEff = 0.72 * r, I = Math.PI * rEff ** 4 / 4;
  assert.ok(Math.abs(limbStiffness(r, L) - 3 * 2e9 * I / L ** 3) < 1e-9);
  assert.ok(Math.abs(limbSelfMass(r, L) - 0.24 * 650 * Math.PI * rEff * rEff * L) < 1e-12);
  assert.equal(phi(0), 0); assert.equal(phi(1), 1); assert.equal(dphi(0), 0); assert.equal(dphi(1), 1.5);
  // Derivative matches a central difference of phi.
  for (const u of [0.1, 0.45, 0.8]) assert.ok(Math.abs(dphi(u) - (phi(u + 1e-6) - phi(u - 1e-6)) / 2e-6) < 1e-6);
});

test('static sag settles at the generalized gravity equilibrium F/k', () => {
  const bank = new BranchBank(limbs()), L = loads(), c = new Clock();
  row(L, 0, 7, 1, 0, 0, 0.8, 40);
  for (let i = 0; i < 600; i++) { L.serial = i; bank.step(L, c.tick(), ctx); }
  const s = bank.findSlot(1, 0), d = v3(), u = Math.fround(0.8);
  bank.tipDisplacement(s, d);
  const eq = -9.81 * 40 * phi(u) / limbStiffness(0.1, 3);
  assert.ok(Math.abs(d.y - eq) < 1e-6, `${d.y} vs ${eq}`);
  assert.ok(Math.abs(d.x) < 1e-12, 'no axial displacement on a horizontal limb');
  const mEff = limbSelfMass(0.1, 3) + 40 * phi(u) ** 2;
  assert.ok(Math.abs(bank.modalMass(s) - mEff) < 1e-9, `${bank.modalMass(s)} vs ${mEff}`);
});

test('exact damped step decays with zeta 0.24 and is independent of step size', () => {
  const run = (dt: number, seconds: number) => {
    const bank = new BranchBank(limbs()), L = loads(), c = new Clock();
    row(L, 0, 7, 1, 0, 1, 0.9, 30, 3);
    c.tick(dt); bank.step(L, c.tracker.gate, ctx); // reset frame binds the slot at equilibrium
    L.serial = 2; bank.step(L, c.tick(dt), ctx);    // landing impulse
    const s = bank.findSlot(1, 0), d = v3(), eq = v3(), trace: number[] = [];
    bank.equilibrium(s, eq);
    for (let t = dt; t < seconds - 1e-9; t += dt) { bank.step(L, c.tick(dt), ctx); bank.tipDisplacement(s, d); trace.push(d.y - eq.y); }
    return trace;
  };
  const fine = run(1 / 1200, 3);
  const mins: number[] = [];
  for (let i = 1; i < fine.length - 1; i++) if (fine[i] < fine[i - 1] && fine[i] <= fine[i + 1] && fine[i] < 0) mins.push(fine[i]);
  assert.ok(mins.length >= 2);
  const zeta = 0.24, expected = Math.exp(-2 * Math.PI * zeta / Math.sqrt(1 - zeta * zeta));
  assert.ok(Math.abs(mins[1] / mins[0] - expected) < 0.01, `decrement ${mins[1] / mins[0]} vs ${expected}`);
  // Closed form: 60 steps of 1/60 s land on the same state as 1200 steps of 1/1200 s.
  const coarse = run(1 / 60, 1);
  assert.ok(Math.abs(coarse[coarse.length - 1] - fine[1200 - 2]) < 1e-9);
});

test('angular frequency clamps to 4.5 rad/s on a thin long limb', () => {
  const bank = new BranchBank(limbs(() => 6, () => 0.02)), L = loads(), c = new Clock();
  row(L, 0, 7, 1, 0, 1, 0.5, 0.001, 1);
  c.tick(1 / 600); bank.step(L, c.tracker.gate, ctx);
  L.serial = 2;
  const s = 0, d = v3(), eq = v3();
  const crossings: number[] = [];
  let prev = 0;
  for (let i = 0; i < 6000; i++) {
    bank.step(L, c.tick(1 / 600), ctx); L.serial = 2;
    bank.equilibrium(s, eq); bank.tipDisplacement(s, d);
    const e = d.y - eq.y;
    if (i > 0 && prev < 0 && e >= 0) crossings.push(c.t);
    prev = e;
  }
  const period = crossings[2] - crossings[1], expected = 2 * Math.PI / (4.5 * Math.sqrt(1 - 0.24 ** 2));
  assert.ok(Math.abs(period - expected) < 0.01, `${period} vs ${expected}`);
});

test('landing impulse applies once per serial and is capped at 1.8 m/s', () => {
  const bank = new BranchBank(limbs()), L = loads(), c = new Clock(), v = v3();
  row(L, 0, 7, 1, 0, 1, 1, 30, 1);
  c.tick(); bank.step(L, c.tracker.gate, ctx);
  L.serial = 5; bank.step(L, c.tick(), ctx);
  const s = bank.findSlot(1, 0);
  bank.tipVelocity(s, v);
  const first = v.y;
  bank.step(L, c.tick(), ctx); // same serial: no second impulse
  bank.tipVelocity(s, v);
  assert.ok(v.y > first, 'repeated serial does not add more downward velocity');
  const mEff = limbSelfMass(0.1, 3) + 30;
  const dv = Math.min(1.8, 0.45 * 1 * 30 * 1 / mEff);
  assert.ok(first < -0.5 * dv);
  // A huge approach is capped.
  const big = new BranchBank(limbs()), B = loads(), c2 = new Clock();
  row(B, 0, 7, 1, 0, 1, 1, 80, 1000);
  c2.tick(); big.step(B, c2.tracker.gate, ctx);
  B.serial = 9; big.step(B, c2.tick(1e-6), ctx);
  big.tipVelocity(big.findSlot(1, 0), v);
  assert.ok(Math.abs(v.y + 1.8) < 0.01, `${v.y}`);
});

test('split support weights never double-count a rider', () => {
  const sag = (setup: (L: ReturnType<typeof loads>) => void) => {
    const bank = new BranchBank(limbs()), L = loads(), c = new Clock(), eq = v3();
    setup(L);
    c.tick(); bank.step(L, c.tracker.gate, ctx);
    bank.equilibrium(bank.findSlot(1, 0), eq);
    return eq.y;
  };
  const one = sag(L => row(L, 0, 7, 1, 0, 0, 0.7, 40, 0, 1));
  const halves = sag(L => { row(L, 0, 7, 1, 0, 0, 0.7, 40, 0, 0.5); row(L, 1, 7, 1, 0, 0, 0.7, 40, 0, 0.5); });
  const overcounted = sag(L => { row(L, 0, 7, 1, 0, 0, 0.7, 40, 0, 1); row(L, 1, 7, 1, 0, 0, 0.7, 40, 0, 1); });
  const two = sag(L => { row(L, 0, 7, 1, 0, 0, 0.7, 40, 0, 1); row(L, 1, 8, 1, 0, 0, 0.7, 40, 0, 1); });
  assert.ok(Math.abs(halves - one) < 1e-12);
  assert.ok(Math.abs(overcounted - one) < 1e-12, 'weights summing past 1 are normalized');
  assert.ok(Math.abs(two - 2 * one) < 1e-12, 'two distinct riders do add');
});

test('hard clamp min(0.35 m, 0.11 L) with outward velocity projected off', () => {
  for (const len of [2, 3, 5]) {
    const bank = new BranchBank(limbs(() => len)), L = loads(), c = new Clock(), d = v3(), v = v3();
    row(L, 0, 7, 1, 0, 1, 1, 500, 4);
    c.tick(); bank.step(L, c.tracker.gate, ctx);
    const lim = Math.min(0.35, 0.11 * len);
    for (let i = 0; i < 120; i++) {
      L.serial = 10 + (i === 0 ? 0 : 1);
      bank.step(L, c.tick(), ctx);
      bank.tipDisplacement(0, d); bank.tipVelocity(0, v);
      const m = Math.hypot(d.x, d.y, d.z);
      assert.ok(m <= lim + 1e-12, `${m} > ${lim}`);
      if (m > lim - 1e-9) assert.ok((v.x * d.x + v.y * d.y + v.z * d.z) / m <= 1e-12, 'no outward velocity at the limit');
    }
  }
});

test('forage flutter is +/-0.018 m at 9.5 rad/s, 3.5x for display, gone under reduced motion', () => {
  const amp = (bits: number, reduced: boolean) => {
    const a = new BranchBank(limbs()), b = new BranchBank(limbs()), A = loads(), B = loads(), c = new Clock(), da = v3(), db = v3();
    row(A, 0, 7, 1, 0, bits, 0.5, 5, 0, 1, 1);
    row(B, 0, 7, 1, 0, 0, 0.5, 5, 0, 1, 0);
    let peak = 0;
    for (let i = 0; i < 240; i++) {
      const g = c.tick(1 / 60, { reducedMotion: reduced });
      const k = { ...ctx, elapsed: c.t };
      a.step(A, g, k); b.step(B, g, k);
      a.tipDisplacement(0, da); b.tipDisplacement(0, db);
      peak = Math.max(peak, Math.abs(da.y - db.y));
    }
    return peak;
  };
  assert.ok(Math.abs(amp(0, false) - 0.018) < 5e-4, `${amp(0, false)}`);
  assert.ok(Math.abs(amp(4, false) - 0.063) < 2e-3, `${amp(4, false)}`);
  assert.equal(amp(4, true), 0);
});

test('reduced motion scales displayed displacement to 0.25', () => {
  const run = (reduced: boolean) => {
    const bank = new BranchBank(limbs()), L = loads(), c = new Clock(), d = v3();
    row(L, 0, 7, 1, 0, 0, 0.8, 40);
    for (let i = 0; i < 300; i++) bank.step(L, c.tick(1 / 60, { reducedMotion: reduced }), ctx);
    bank.tipDisplacement(0, d);
    return d.y;
  };
  assert.ok(Math.abs(run(true) - 0.25 * run(false)) < 1e-9);
});

test('64 B slot layout and the zero-alloc branchOffset evaluator', () => {
  const bank = new BranchBank(limbs()), L = loads(), c = new Clock();
  row(L, 0, 7, 2, 1, 1, 0.8, 40, 2);
  for (let i = 0; i < 30; i++) { L.serial = i === 0 ? 0 : 1; bank.step(L, c.tick(), ctx); }
  assert.equal(bank.buffer.byteLength, 32 * 64);
  const s = bank.findSlot(2, 1), o = s * BRANCH_FLOATS, b = bank.buffer, d = v3(), p = v3();
  assert.deepEqual([...b.subarray(o, o + 8)], [20, 5, 3, 17, 3, 0, 0, Math.fround(1 / 9)]);
  bank.tipDisplacement(s, d); bank.tipDisplacement(s, p, true);
  assert.deepEqual([b[o + 8], b[o + 9], b[o + 10], b[o + 11]], [Math.fround(d.x), Math.fround(d.y), Math.fround(d.z), Math.fround(1.2)]);
  assert.deepEqual([b[o + 12], b[o + 13], b[o + 14]], [Math.fround(p.x), Math.fround(p.y), Math.fround(p.z)]);
  assert.ok(b[o + 15] > 0, 'peak speed');
  const out = v3(), tan = v3();
  assert.equal(bank.branchOffset(2, 1, out, 0.5, false, tan), true);
  assert.ok(Math.abs(out.y - phi(0.5) * d.y) < 1e-12);
  assert.ok(Math.abs(tan.y - dphi(0.5) / 3 * d.y) < 1e-12);
  bank.branchOffset(2, 5, out); // seed 5 selects limb 1 at its own u = 0.6
  assert.ok(Math.abs(out.y - phi(0.6) * d.y) < 1e-12);
  bank.branchOffset(2, 1, out, 2);
  assert.ok(Math.abs(out.y - d.y) < 1e-12, 'u clamps to 1');
  bank.branchOffset(2, 1, out, 1, true);
  assert.ok(Math.abs(out.y - p.y) < 1e-12, 'previous bank');
  out.set(9, 9, 9); tan.set(9, 9, 9);
  assert.equal(bank.branchOffset(3, 1, out, 0.5, false, tan), false);
  assert.deepEqual([out.x, out.y, out.z, tan.x, tan.y, tan.z], [0, 0, 0, 0, 0, 0]);
  assert.equal(bank.branchOffset(500, 1, out), false);
});

test('bank holds 32 limbs within 45 m and evicts the lowest-energy unoccupied slot', () => {
  const bank = new BranchBank(limbs()), L = loads(), c = new Clock(), wide = { ...ctx, focusX: 40 };
  // 8 trees x 4 limbs, masses rising with index so energies are distinct.
  for (let i = 0; i < 32; i++) row(L, i, 100 + i, i >> 2, i & 3, 0, 0.8, 5 + i);
  c.tick(); bank.step(L, c.tracker.gate, wide);
  bank.step(L, c.tick(), wide);
  assert.equal(bank.activeCount(), BRANCH_SLOTS);
  // Next frame: drop rows 3 (light) and 20 (heavy), add a new limb.
  const N = loads();
  let k = 0;
  for (let i = 0; i < 32; i++) if (i !== 3 && i !== 20) row(N, k++, 100 + i, i >> 2, i & 3, 0, 0.8, 5 + i);
  row(N, k, 999, 8, 0, 0, 0.8, 10);
  bank.step(N, c.tick(), wide);
  assert.equal(bank.findSlot(0, 3), -1, 'the low-energy idle limb was evicted');
  assert.ok(bank.findSlot(5, 0) >= 0, 'the high-energy idle limb stayed');
  assert.ok(bank.findSlot(8, 0) >= 0);
  // A 33rd occupied limb has nowhere to go and is counted.
  row(N, k + 1, 1000, 9, 0, 0, 0.8, 10);
  bank.step(N, c.tick(), wide);
  assert.ok(bank.findSlot(9, 0) >= 0 || bank.dropped > 0);
  // Out of range: tree 20 starts at x=200, 160 m from focus.
  const far = loads();
  row(far, 0, 1, 20, 0, 0, 0.8, 10);
  const fresh = new BranchBank(limbs()), c3 = new Clock();
  c3.tick(); fresh.step(far, c3.tracker.gate, wide);
  assert.equal(fresh.activeCount(), 0); assert.equal(fresh.dropped, 1);
});

test('branch bank: cut settles to equilibrium, suppression rests, simRate never changes the step', () => {
  const run = (rate: number) => {
    const bank = new BranchBank(limbs()), L = loads(), c = new Clock();
    row(L, 0, 7, 1, 0, 1, 0.9, 30, 2);
    for (let i = 0; i < 90; i++) { L.serial = i; bank.step(L, c.tick(1 / 60, { simRate: rate }), ctx); }
    return Float32Array.from(bank.buffer);
  };
  assert.deepEqual(run(1), run(50));
  const bank = new BranchBank(limbs()), L = loads(), c = new Clock(), d = v3(), p = v3(), eq = v3(), v = v3();
  row(L, 0, 7, 1, 0, 1, 0.9, 30, 2);
  for (let i = 0; i < 10; i++) { L.serial = i; bank.step(L, c.tick(), ctx); }
  bank.step(L, c.tick(1 / 60, { cut: true }), ctx);
  bank.tipDisplacement(0, d); bank.tipDisplacement(0, p, true); bank.equilibrium(0, eq); bank.tipVelocity(0, v);
  assert.deepEqual([d.y, p.y, v.y], [eq.y, eq.y, 0]);
  bank.step(L, c.tick(1 / 60, { simRate: 500 }), ctx);
  bank.tipDisplacement(0, d);
  assert.equal(d.y, 0, 'no flex above 180x');
});

test('branch step allocates nothing per frame', () => {
  const bank = new BranchBank(limbs()), L = loads(), c = new Clock();
  for (let i = 0; i < 40; i++) row(L, i, i, i % 8, (i >> 3) & 3, i % 3 === 0 ? 5 : 0, 0.7, 30, 1, 0.5, 0.2, 2, 1);
  const g = c.tick();
  const run = () => { for (let i = 0; i < 20000; i++) { L.serial = i; g.reset = false; bank.step(L, g, ctx); bank.branchOffset(1, 2, scratch, 0.4, false, scratch); } };
  const scratch = v3();
  // Warm until TurboFan has settled; concurrent compilation would otherwise
  // be charged to the first measured batch.
  for (let k = 0; k < 4; k++) run();
  getHeapStatistics();
  const heap: number[] = [];
  for (let k = 0; k < 5; k++) {
    const before = getHeapStatistics().used_heap_size;
    run();
    const delta = getHeapStatistics().used_heap_size - before;
    if (delta >= 0) heap.push(delta);
  }
  // One 16 B heap number per step would be 320 KB per batch; the floor
  // covers optimizer bookkeeping that is not per-call.
  assert.ok(heap.length === 0 || Math.min(...heap) < 32768, 'heap growth ' + heap.join(','));
  const src = readFileSync('src/render/env/physics-env/cantilever.ts', 'utf8');
  const hot = src.slice(src.indexOf('  step(loads'), src.indexOf('  private activate('));
  // Math.hypot allocates its argument list in V8, so hot paths use sqrt.
  assert.doesNotMatch(hot, /\bnew\s+|\.(?:map|slice|filter|clone|subarray)\(|Math\.hypot/);
});

// ---------------------------------------------------------------------------
// Wind and wake
// ---------------------------------------------------------------------------

const noGate = () => { const c = new Clock(); c.tick(); return c; };

test('toroidal recenter keeps the world-aligned overlap and clears exposed lanes', () => {
  const w = new WindWake();
  w.recenter(0, 0);
  assert.equal(w.ox, windOrigin(0)); assert.equal(w.ox, -64);
  assert.equal(windOrigin(-0.3), -65, 'floor for negatives');
  w.data.fill(1);
  const before = { x: 0, y: 0, z: 0, w: 0 };
  w.cell(10, 5, before);
  w.recenter(5.2, -3.1); // +10 cells in X, -7 in Z
  assert.equal(w.ox, -54); assert.equal(w.oz, -71);
  const out = { x: 0, y: 0, z: 0, w: 0 };
  assert.equal(w.cell(10, 5, out).x, before.x, 'overlap retained');
  let cleared = 0, kept = 0;
  for (let cz: number = w.oz; cz < w.oz + WIND_N; cz++) for (let cx: number = w.ox; cx < w.ox + WIND_N; cx++) {
    const fresh = cx >= -64 + WIND_N || cz < -64;
    const v: number = w.cell(cx, cz, out).x;
    if (fresh) { assert.equal(v, 0); cleared++; } else { assert.equal(v, 1); kept++; }
  }
  assert.equal(cleared, 128 * 128 - 118 * 121); assert.equal(kept, 118 * 121);
  assert.equal(modPositive(-1, 128), 127);
  w.recenter(500, 0);
  assert.ok(w.data.every(v => v === 0), 'a jump past the window clears everything');
});

test('wake decays to exactly 5% after 4.5 s and to zero below 1%', () => {
  const w = new WindWake(), c = noGate(), none = rows(64);
  w.step(none, c.tracker.gate, 0, 0);
  const i = (modPositive(3, WIND_N) * WIND_N + modPositive(4, WIND_N)) * 4;
  w.data.set([0.6, -0.6, 0.9, 0.8], i);
  // 4.5 s of uneven frames.
  for (let k = 0; k < 90; k++) { w.step(none, c.tick(0.02), 0, 0); w.step(none, c.tick(0.03), 0, 0); }
  assert.ok(Math.abs(w.data[i] - 0.03) < 1e-6, `${w.data[i]}`);
  assert.ok(Math.abs(w.data[i + 2] - 0.045) < 1e-6);
  assert.ok(Math.abs(w.data[i + 3] - 0.04) < 1e-6);
  for (let k = 0; k < 60; k++) w.step(none, c.tick(0.05), 0, 0);
  assert.deepEqual([...w.data.subarray(i, i + 4)], [0, 0, 0, 0]);
});

test('capsule wake: falloff, velocity push, 1.35 m clamp, strongest wins, ambient never feeds back', () => {
  const w = new WindWake(), c = noGate(), wk = rows(64);
  w.step(wk, c.tracker.gate, 0, 0);
  wk.data.set([0.25, 0.25, 0.25, 0.25, 0, 0, 1, 1], 0); wk.count = 1;
  w.step(wk, c.tick(), 0, 0);
  const out = { x: 0, y: 0, z: 0, w: 0 };
  w.cell(1, 0, out); // centre (0.75, 0.25): d = 0.5
  const fall = 1 - (t => t * t * (3 - 2 * t))((0.5 - 0.25) / 1.2);
  assert.ok(Math.abs(out.x - fall) < 1e-6 && Math.abs(out.z) < 1e-6);
  assert.equal(w.cell(3, 0, out).x, 0, 'beyond 1.45 r');
  // Fast motion adds 0.35 v/max(1,|v|) and the total clamps to 1.35.
  wk.data.set([0.25, 0.25, 0.25, 0.25, 30, 0, 1, 1], 0);
  w.step(wk, c.tick(), 0, 0);
  w.cell(1, 0, out);
  assert.ok(Math.hypot(out.x, out.z) <= 1.35 + 1e-6);
  // A weaker later wake does not overwrite the stronger value.
  const strong = w.cell(1, 0, { x: 0, y: 0, z: 0, w: 0 }).x;
  wk.data.set([0.25, 0.25, 0.25, 0.25, 30, 0, 1, 1, 0.25, 0.25, 0.25, 0.25, 0, 0, 1, 0.1], 0); wk.count = 2;
  w.step(wk, c.tick(0), 0, 0);
  assert.ok(Math.abs(w.cell(1, 0, out).x - strong) < 1e-6);
  // Sampling with strong ambient wind never writes into the field.
  const v = new WindWake(), wind = { dirX: 0.8, dirZ: 0.6, strength: 1, drift: 2 };
  v.step(rows(64), c.tick(), 0, 0);
  for (let k = 0; k < 200; k++) { v.sample(k * 0.1, -k * 0.07, k, 0, wind, out); v.step(rows(64), c.tick(), 0, 0); }
  assert.ok(v.data.every(x => x === 0));
  assert.ok(Math.hypot(out.x, out.z) > 0.5, 'ambient arrives at sampling');
  // Shelter: open ground 1.35 to dense cover 0.45 (ratio 3).
  const open = ambientWind(3, 4, 5, 0, wind, { x: 0, y: 0, z: 0, w: 0 }), dense = ambientWind(3, 4, 5, 1, wind, { x: 0, y: 0, z: 0, w: 0 });
  assert.ok(Math.abs(open.x / dense.x - 3) < 1e-9);
});

test('wake sampling masks outside the window and blends to analytic over the outer 2 m', () => {
  const w = new WindWake(), c = noGate();
  w.step(rows(64), c.tracker.gate, 0, 0);
  w.data.fill(0);
  for (let i = 0; i < w.data.length; i += 4) w.data[i] = 1;
  const out = { x: 0, y: 0, z: 0, w: 0 };
  assert.ok(Math.abs(w.sampleWake(0, 0, out).x - 1) < 1e-6);
  assert.ok(Math.abs(w.sampleWake(-31, 0, out).x - 0.5) < 1e-6, '1 m inside the edge');
  assert.equal(w.sampleWake(-33, 0, out).x, 0);
});

test('circular-arc bend: theta <= 1.32, length preserved, straight limit, root pinned', () => {
  const o = { along: 0, up: 0, angle: 0 };
  bendBlade(10, 1, 0.5, 0.5, o);
  assert.ok(Math.abs(o.angle - BEND_MAX) < 1e-12);
  const k = BEND_MAX / 0.5;
  assert.ok(Math.abs(o.along - (1 - Math.cos(BEND_MAX)) / k) < 1e-12 && Math.abs(o.up - Math.sin(BEND_MAX) / k) < 1e-12);
  bendBlade(0, 0, 0.5, 0.3, o);
  assert.deepEqual([o.along, o.up, o.angle], [0, 0.3, 0]);
  // Arc length: 200 samples along the bent blade sum to L.
  let len = 0, px = 0, py = 0;
  for (let i = 1; i <= 200; i++) { bendBlade(0.8, 0.5, 0.5, 0.5 * i / 200, o); len += Math.hypot(o.along - px, o.up - py); px = o.along; py = o.up; }
  assert.ok(Math.abs(len - 0.5) < 1e-5);
  // Polyline of 64 vertical segments matches the analytic arc, keeps lengths.
  const n = 65, rest = new Float32Array(n * 3), out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) rest[3 * i + 1] = 0.5 * i / 64;
  bendPolyline(rest, n, 0.6, 0.8, 0.5, out);
  assert.deepEqual([out[0], out[1], out[2]], [0, 0, 0]);
  for (let i = 1; i < n; i++) {
    const seg = Math.hypot(out[3 * i] - out[3 * i - 3], out[3 * i + 1] - out[3 * i - 2], out[3 * i + 2] - out[3 * i - 1]);
    assert.ok(Math.abs(seg - 0.5 / 64) < 1e-6);
  }
  bendBlade(1, 0.5, 0.5, 0.5, o);
  const tipAlong = Math.hypot(out[3 * 64], out[3 * 64 + 2]);
  assert.ok(Math.abs(tipAlong - o.along) < 2e-4 && Math.abs(out[3 * 64 + 1] - o.up) < 2e-4);
  assert.ok(Math.abs(out[3 * 64] / out[3 * 64 + 2] - 0.75) < 1e-4, 'bends along the push');
});

test('WebGL2 fallback keeps at most 24 decaying local sources', () => {
  assert.equal(MAX_BEND, 24);
  const s = new LocalBendSources(), c = noGate(), wk = rows(64);
  for (let i = 0; i < 64; i++) wk.data.set([0, 0, i * 2, 0, 1, 0, 0.5, 0.2 + i / 100], i * 8);
  wk.count = 64;
  s.step(wk, c.tick());
  assert.equal(s.data.length, 24 * 8); assert.equal(s.count, 24);
  const out = { x: 0, y: 0, z: 0, w: 0 };
  s.sample(126.3, 0, out);
  assert.ok(Math.hypot(out.x, out.z) > 0 && Math.hypot(out.x, out.z) <= 1.35);
  for (let i = 0; i < 300; i++) s.step(rows(64), c.tick(0.05));
  assert.equal(s.count, 0);
});

test('wind kernel: 8x8 groups dispatched 16x16 cover the 128^2 grid with no samplers', () => {
  assert.match(WIND_KERNEL_WGSL, /@workgroup_size\(8, 8, 1\)/);
  assert.equal(WIND_DISPATCH * 8, WIND_N); assert.equal(WIND_DISPATCH, 16);
  assert.equal(wgslSamplerCount(WIND_KERNEL_WGSL), 0);
  assert.match(WIND_KERNEL_WGSL, /texture_storage_2d<rgba16float, write>/);
});

// ---------------------------------------------------------------------------
// Waves
// ---------------------------------------------------------------------------

const openMask: WaterMask = { blocked: () => false };
const noCover = { coverPermille: () => 0 };
const waveIn = (over: Record<string, unknown> = {}) => ({ focusX: 16, focusZ: 16, visible: true, riverDistance: 5, poolDistance: Infinity,
  smooth: false, rain: 0, elapsed: 0, ...over });

function wave(mask: WaterMask = openMask) {
  const w = new WavePDE(mask, noCover), c = noGate();
  w.update(c.tracker.gate, waveIn());
  return { w, c };
}
function pulse(w: WavePDE, x: number, z: number, amp = 0.04) { w.pushStamp(x, z, 0.25, amp); }

test('wave constants: CFL below 1/sqrt(2), PML profile and outer 3 m fade', () => {
  assert.ok(Math.abs(WAVE_C * WAVE_DT / WAVE_DX - 0.22) < 1e-12);
  assert.ok(Math.abs(WAVE_C * WAVE_DT_SMOOTH / WAVE_DX - 0.44) < 1e-12);
  assert.ok(WAVE_C * WAVE_DT_SMOOTH / WAVE_DX < Math.SQRT1_2);
  assert.ok(Math.abs(pmlSigma(0) - 19.2) < 1e-12); assert.equal(pmlSigma(14), 1.2); assert.equal(pmlSigma(128), 1.2);
  assert.ok(Math.abs(pmlSigma(7) - (1.2 + 18 * 0.125)) < 1e-12);
  assert.equal(pmlSigma(255), pmlSigma(0));
  assert.equal(waveFade(128, 128), 1); assert.ok(waveFade(0, 128) < 0.03); assert.equal(waveFade(24, 128), 1);
});

test('PML absorbs at the border where a reflective wall bounces energy back', () => {
  // Reflection = difference from a free-space reference: the same pulse 90
  // cells further in, which no boundary reaches within 5.5 s. Comparing raw
  // energies would count the 2D wake that trails every circular wave.
  const run = (mask: { blocked(cx: number, cz: number): boolean }, x: number) => {
    const { w, c } = wave(mask);
    pulse(w, x, 16);
    for (let i = 0; i < 330; i++) w.update(c.tick(WAVE_DT), waveIn());
    return w;
  };
  const ref = run(openMask, 4.75 + 90 * WAVE_DX);
  const reflected = (w: WavePDE) => {
    let e = 0;
    for (let j = 64; j < 192; j++) for (let i = 14; i < 100; i++) e += (w.height(i, j) - ref.height(i + 90, j)) ** 2;
    return e;
  };
  const pml = reflected(run(openMask, 4.75));
  const wall = reflected(run({ blocked: (cx: number) => cx < 14 }, 4.75));
  assert.ok(wall > 0, 'the wall reflects');
  assert.ok(pml / wall < 0.01, `reflected energy ratio ${pml / wall}`);
});

test('Neumann solids reflect with zero flux and no diagonal leakage', () => {
  // Focus (16,16) puts the tile origin at cell 0, so cells index the grid directly.
  const { w, c } = wave({ blocked: (cx: number) => cx === 150 });
  pulse(w, 17, 16);
  for (let i = 0; i < 200; i++) w.update(c.tick(WAVE_DT), waveIn());
  assert.equal(w.energy(151, 0, 256, 256), 0, 'nothing crosses the wall');
  assert.ok(w.energy(0, 0, 150, 256) > 0);
  // Diagonal staircase touching only at corners is watertight.
  const d = wave({ blocked: (cx: number, cz: number) => cx === cz });
  pulse(d.w, 18, 14);
  for (let i = 0; i < 200; i++) d.w.update(d.c.tick(WAVE_DT), waveIn());
  let below = 0, above = 0;
  for (let j = 0; j < WAVE_N; j++) for (let i = 0; i < WAVE_N; i++) {
    const h = Math.abs(d.w.height(i, j));
    if (i > j) below += h; else if (i < j) above += h;
  }
  assert.ok(below > 0); assert.equal(above, 0);
});

test('sleep/wake hysteresis 24/26 m river and 20/22 m pool; sleep clears everything', () => {
  const w = new WavePDE(openMask, noCover);
  const seq: [number, number, boolean, boolean][] = [
    [25, Infinity, true, false], [23.9, Infinity, true, true], [25.9, Infinity, true, true], [26.1, Infinity, true, false],
    [Infinity, 21, true, false], [Infinity, 19.9, true, true], [Infinity, 21.9, true, true], [Infinity, 22.1, true, false],
    [5, Infinity, true, true], [5, Infinity, false, false],
  ];
  for (const [r, p, vis, expect] of seq) assert.equal(w.updateActivity(vis, r, p), expect, `${r} ${p} ${vis}`);
  const { w: a, c } = wave();
  pulse(a, 16, 16);
  a.update(c.tick(), waveIn());
  a.enqueue({ count: 1, data: Float32Array.of(16, 16, 0.2, 0.32, 0, 0, 0.03, 0) }, c.tracker.gate);
  assert.ok(a.stampCount > 0);
  assert.equal(a.update(c.tick(), waveIn({ riverDistance: 30 })), 0);
  assert.equal(a.awake, false); assert.equal(a.stampCount, 0); assert.equal(a.energy(), 0);
  a.enqueue({ count: 1, data: Float32Array.of(16, 16, 0.2, 0.32, 0, 0, 0.03, 0) }, c.tracker.gate);
  assert.equal(a.stampCount, 0, 'no emitters while asleep');
});

test('heights clamp to +/-0.14 m by scaling splits; fluxes cap at c*0.14', () => {
  const { w, c } = wave();
  w.pushStamp(16, 16, 0.3, 5);
  w.update(c.tick(WAVE_DT), waveIn());
  let maxH = 0, maxQ = 0;
  for (let k = 0; k < WAVE_N * WAVE_N; k++) { maxH = Math.max(maxH, Math.abs(w.ex[k] + w.ez[k])); maxQ = Math.max(maxQ, Math.abs(w.qx[k]), Math.abs(w.qz[k])); }
  assert.ok(maxH <= WAVE_HEIGHT_MAX + 1e-6, `${maxH}`);
  for (let i = 0; i < 5; i++) w.update(c.tick(WAVE_DT), waveIn());
  for (let k = 0; k < WAVE_N * WAVE_N; k++) maxQ = Math.max(maxQ, Math.abs(w.qx[k]), Math.abs(w.qz[k]));
  assert.ok(maxQ <= WAVE_FLUX_MAX + 1e-6 && maxQ > 0.1, `${maxQ}`);
});

test('substeps: at most two per frame, excess debt discarded, events kept across zero-step frames', () => {
  const { w, c } = wave();
  assert.equal(w.update(c.tick(1 / 60), waveIn()), 1);
  assert.equal(w.update(c.tick(0.05), waveIn()), 2, '3 due, 2 run');
  assert.equal(w.update(c.tick(0.001), waveIn()), 0, 'debt beyond two steps was dropped');
  pulse(w, 16, 16);
  assert.equal(w.update(c.tick(0, { frozen: true }), waveIn()), 0);
  assert.equal(w.stampCount, 1, 'retained across a zero-step frame');
  w.update(c.tick(1 / 60), waveIn());
  assert.equal(w.stampCount, 0);
  assert.ok(w.energy() > 0);
  const s = wave();
  assert.equal(s.w.update(s.c.tick(1 / 30), waveIn({ smooth: true })), 1);
  assert.equal(s.w.stepDt, WAVE_DT_SMOOTH);
});

test('impulses: zero-volume pairs and hats, Kelvin shoulders at +/-19.47 degrees', () => {
  const { w, c } = wave();
  const g = c.tick();
  w.enqueue({ count: 1, data: Float32Array.of(16, 16, 0.25, 0.32, 0.08, 0, 0.03, 0) }, g);
  assert.equal(w.stampCount, 2, 'slow stroke: a signed pair, no shoulders');
  const st = w.stamps;
  assert.ok(Math.abs((st[0] - 16) - 0.35 * 0.25) < 1e-6 && Math.abs((st[4] - 16) + 0.35 * 0.25) < 1e-6);
  assert.equal(st[3], -st[7]);
  w.stampCount = 0;
  w.enqueue({ count: 1, data: Float32Array.of(16, 16, 0.25, 0.32, 0, 0, 0.03, 0) }, g);
  assert.equal(w.stampCount, 2);
  assert.ok(Math.abs(st[3] * st[2] ** 2 + st[7] * st[6] ** 2) < 1e-9, 'hat volume A sigma^2 cancels');
  w.update(c.tick(WAVE_DT), waveIn());
  let sum = 0, abs = 0;
  for (let k = 0; k < WAVE_N * WAVE_N; k++) { sum += w.ex[k] + w.ez[k]; abs += Math.abs(w.ex[k] + w.ez[k]); }
  assert.ok(Math.abs(sum) < 0.02 * abs, `net ${sum} of ${abs}`);
  w.stampCount = 0;
  w.enqueue({ count: 1, data: Float32Array.of(16, 16, 0.25, 0.32, 1.5, 0, 0.03, 0) }, g);
  assert.equal(w.stampCount, 6);
  for (let s = 2; s < 6; s++) {
    const o = s * STAMP_FLOATS, ang = Math.atan2(st[o + 1] - 16, st[o] - 16) * 180 / Math.PI;
    assert.ok(Math.abs(Math.abs(ang) - (180 - 19.47)) < 1e-3, `${ang}`);
  }
  // 60-180x scales impulses; above 180x nothing is queued.
  w.stampCount = 0;
  w.enqueue({ count: 1, data: Float32Array.of(16, 16, 0.25, 0.32, 0, 0, 0.04, 0) }, c.tick(1 / 60, { simRate: 120 }));
  assert.ok(Math.abs(st[3] - 0.02) < 1e-6);
  w.stampCount = 0;
  w.enqueue({ count: 1, data: Float32Array.of(16, 16, 0.25, 0.32, 0, 0, 0.04, 0) }, c.tick(1 / 60, { simRate: 200 }));
  assert.equal(w.stampCount, 0);
});

test('recenter keeps world-aligned waves and rain is a seeded, cover-shielded 30 Hz clock', () => {
  const { w, c } = wave();
  pulse(w, 20, 18);
  for (let i = 0; i < 20; i++) w.update(c.tick(WAVE_DT), waveIn());
  const h = w.heightAt(20.3, 18.1);
  assert.ok(Math.abs(h) > 1e-4);
  w.update(c.tick(0), waveIn({ focusX: 18.5, focusZ: 17 }));
  assert.equal(w.ox, Math.floor(18.5 / WAVE_DX) - 128);
  assert.ok(Math.abs(w.heightAt(20.3, 18.1) - h) < 1e-7);
  const rain = (cover: number) => {
    const r = new WavePDE(openMask, { coverPermille: () => cover * 1000 }), k = noGate();
    r.update(k.tracker.gate, waveIn());
    r.update(k.tick(0, { frozen: true }), waveIn({ rain: 1, elapsed: 10 }));
    return Float32Array.from(r.stamps.subarray(0, r.stampCount * STAMP_FLOATS));
  };
  assert.equal(rain(0).length, 24 * 2 * STAMP_FLOATS);
  assert.deepEqual(rain(0), rain(0));
  assert.equal(rain(1).length, 0);
});

// ---------------------------------------------------------------------------
// Cascade and canopy weather
// ---------------------------------------------------------------------------

const flat = { groundMm: () => 0 };
function burst(x: number, y: number, z: number, count: number, vx: number, vy: number, vz: number, kind: number): PackedRows {
  return { count: 1, data: Float32Array.of(x, y, z, count, vx, vy, vz, kind) };
}
const noBursts: PackedRows = { count: 0, data: new Float32Array(16 * 8) };

test('cascade pool capacities, determinism and prefix allocation with counted drops', () => {
  assert.deepEqual([CASCADE_CAPACITY.high, CASCADE_CAPACITY.smooth, CASCADE_CAPACITY.webgl2], [4096, 1536, 512]);
  const run = () => {
    const p = new CascadePool('high', flat), c = noGate();
    for (let f = 0; f < 120; f++) {
      const b = f % 7 === 0 ? burst(f * 0.1, 8, 0, 40, 1, 0.5, 0, f % 4) : noBursts;
      p.step(c.tick(), b, null, 0);
    }
    return p;
  };
  const a = run(), b = run();
  assert.equal(Buffer.compare(Buffer.from(a.data.buffer), Buffer.from(b.data.buffer)), 0, 'byte-identical');
  assert.equal(a.data.byteLength, 4096 * 64);
  const small = new CascadePool('webgl2', flat), c = noGate();
  small.step(c.tick(), burst(0, 50, 0, 600, 0, 0, 0, KIND_LEAF), null, 0);
  assert.equal(small.live, 0); assert.equal(small.droppedEvents, 1); assert.equal(small.droppedParticles, 600);
  small.step(c.tick(), { count: 2, data: Float32Array.of(0, 50, 0, 300, 0, 0, 0, 0, 1, 50, 0, 300, 0, 0, 0, 1) }, null, 0);
  assert.equal(small.live, 300, 'second event no longer fits and is dropped whole');
  assert.equal(small.droppedEvents, 2);
  assert.equal(small.highWater, 300, 'prefix ranges are contiguous from slot 0');
});

test('leaves reach 1.35 m/s terminal speed, settle 2 cm above ground and fade in 2 s', () => {
  const p = new CascadePool('high', flat), c = noGate();
  p.step(c.tick(), burst(0, 20, 0, 1, 0, 0, 0, KIND_LEAF), null, 0);
  for (let i = 0; i < 300; i++) p.step(c.tick(), noBursts, null, 0);
  assert.ok(Math.abs(p.data[5] + 1.35) < 1e-3, `${p.data[5]}`);
  for (let i = 0; i < 1800 && p.phase(0) === 0; i++) p.step(c.tick(), noBursts, null, 0);
  assert.equal(p.phase(0), 1); assert.ok(Math.abs(p.data[1] - 0.02) < 1e-6, `${p.data[1]}`);
  assert.ok(p.data[3] <= 2 + 1e-6, `${p.data[3]}`);
  for (let i = 0; i < 121; i++) p.step(c.tick(), noBursts, null, 0);
  assert.equal(p.live, 0);
});

test('droplets follow exact 0.25/s drag; chips bounce once at restitution 0.25', () => {
  const p = new CascadePool('high', flat), c = noGate();
  p.step(c.tick(), burst(0, 500, 0, 1, 0, 0, 0, KIND_DROPLET), null, 0);
  const v0 = p.data[5];
  for (let i = 0; i < 60; i++) p.step(c.tick(), noBursts, null, 0);
  const vT = -9.81 / 0.25, expected = vT + (v0 - vT) * Math.exp(-0.25);
  assert.ok(Math.abs(p.data[5] - expected) < 1e-3, `${p.data[5]} vs ${expected}`);
  const q = new CascadePool('high', flat), k = noGate();
  q.step(k.tick(), burst(0, 2, 0, 1, 0, -3, 0, KIND_CHIP), null, 0);
  let before = 0, bounced = false;
  for (let i = 0; i < 400 && q.phase(0) !== 2; i++) {
    const vy = q.data[5];
    q.step(k.tick(), noBursts, null, 0);
    if (!bounced && q.phase(0) === 1) {
      bounced = true;
      // Velocity just before contact (after this frame's drag), reflected at 0.25.
      before = vy;
      assert.ok(q.data[5] > 0 && q.data[5] < -0.25 * before + 0.1, `${q.data[5]} from ${before}`);
    }
  }
  assert.ok(bounced); assert.equal(q.phase(0), 2);
  assert.deepEqual([q.data[4], q.data[5], q.data[6], q.data[1]], [0, 0, 0, 0]);
});

test('cascade gates: 60-180x scales counts and speed, >180x and cuts clear, reduced motion emits nothing', () => {
  const p = new CascadePool('high', flat), c = noGate();
  p.step(c.tick(1 / 60, { simRate: 120 }), burst(0, 5, 0, 10, 30, 0, 0, KIND_DROPLET), null, 0);
  assert.equal(p.live, 5);
  for (let i = 0; i < 5; i++) assert.ok(Math.hypot(p.data[i * 16 + 4], p.data[i * 16 + 5], p.data[i * 16 + 6]) <= 4.5 + 1e-5);
  p.step(c.tick(1 / 60, { simRate: 200 }), burst(0, 5, 0, 10, 0, 0, 0, KIND_LEAF), null, 0);
  assert.equal(p.live, 0);
  p.step(c.tick(), burst(0, 5, 0, 10, 0, 0, 0, KIND_LEAF), null, 0);
  assert.equal(p.live, 10);
  p.step(c.tick(1 / 60, { cut: true }), noBursts, null, 0);
  assert.equal(p.live, 0);
  p.step(c.tick(1 / 60, { reducedMotion: true }), burst(0, 5, 0, 10, 0, 0, 0, KIND_LEAF), null, 0);
  assert.equal(p.live, 0);
  // Branch rising edges emit leaves at the tip, plus droplets when wet.
  const bank = new BranchBank(limbs()), L = loads(), k = new Clock(), q = new CascadePool('high', flat);
  row(L, 0, 7, 1, 0, 1, 1, 40, 4);
  k.tick(); bank.step(L, k.tracker.gate, ctx);
  L.serial = 3; const g = k.tick(); bank.step(L, g, ctx);
  assert.equal(bank.burst[0], 1);
  q.step(g, noBursts, bank, 0.5);
  assert.ok(q.live >= 6 + 5, `${q.live}`);
});

test('canopyWet charges in 4 s, discharges in 45 s; drips cap at 2048/800 and stop 45-60 s after rain', () => {
  const w = new CanopyWeather('high'), c = noGate();
  const input = { rain: 1, daylight: 1, cover: 0.3, sunVisible: 1 };
  for (let i = 0; i < 80; i++) w.step(c.tick(0.05), input);
  assert.ok(Math.abs(w.canopyWet - (1 - Math.exp(-1))) < 1e-9);
  for (let i = 0; i < 2000; i++) w.step(c.tick(0.05), input);
  assert.ok(w.dripCount <= 2048 && w.dripCount > 2000);
  assert.ok(Math.abs(w.rivuletScroll - 0.53) < 1e-12); assert.ok(w.rivuletDarken <= 0.15 && w.rivuletDarken > 0.14);
  assert.ok(Math.abs(w.rivuletRoughness(0.8) - 0.18) < 1e-12, 'wet bark roughness reaches 0.18');
  const wet0 = w.canopyWet;
  input.rain = 0;
  for (let i = 0; i < 900; i++) w.step(c.tick(0.05), input);
  assert.ok(Math.abs(w.canopyWet - wet0 * Math.exp(-1)) < 1e-6);
  assert.ok(w.dripCount > 0, 'still dripping at 45 s');
  for (let i = 0; i < 300; i++) w.step(c.tick(0.05), input);
  assert.equal(w.dripCount, 0, 'stopped by 60 s');
  const s = new CanopyWeather('smooth'), k = noGate();
  for (let i = 0; i < 2000; i++) s.step(k.tick(0.05), { rain: 1, daylight: 1, cover: 0.3, sunVisible: 1 });
  assert.ok(s.dripCount <= 800 && s.dripCount > 750);
  assert.equal(crownEdge(0.1), 0); assert.equal(crownEdge(0.6), 1); assert.equal(crownEdge(0.95), 0);
});

test('steam: <=192 sunlit wisps on High only, never under moonlight, rain, cover or reduced motion', () => {
  const steam = (tier: 'high' | 'smooth', over: Partial<{ rain: number; daylight: number; cover: number; sunVisible: number }>, reduced = false) => {
    const w = new CanopyWeather(tier), c = noGate();
    for (let i = 0; i < 400; i++) w.step(c.tick(0.05), { rain: 1, daylight: 1, cover: 0.3, sunVisible: 1 });
    w.step(c.tick(0.05, { reducedMotion: reduced }), { rain: 0, daylight: 1, cover: 0.3, sunVisible: 1, ...over });
    return w.steamCount;
  };
  assert.ok(steam('high', {}) > 0 && steam('high', {}) <= 192);
  assert.equal(steam('smooth', {}), 0);
  assert.equal(steam('high', { sunVisible: 0 }), 0);
  assert.equal(steam('high', { daylight: 0.1 }), 0);
  assert.equal(steam('high', { rain: 0.3 }), 0);
  assert.equal(steam('high', { cover: 0.6 }), 0);
  assert.equal(steam('high', {}, true), 0);
  assert.equal(steamFocalFade(0), 0); assert.equal(steamFocalFade(5), 1);
});

// ---------------------------------------------------------------------------
// Coordinator, budgets and source hygiene
// ---------------------------------------------------------------------------

class FakeGpu implements PhysicsGpu {
  dispatches: { kernel: string; x: number; y: number; z: number; bind: string[] }[] = [];
  writes: { label: string; bytes: number; ints: Int32Array | null }[] = [];
  copies = 0;
  live = new Set<GpuResource>();
  createBuffer(label: string, bytes: number) { const r = { label, bytes }; this.live.add(r); return r; }
  createTexture(label: string, w: number, h: number, format: GpuFormat) {
    const r = { label, bytes: w * h * (format === 'r8unorm' ? 1 : 8) }; this.live.add(r); return r;
  }
  createKernel(label: string, wgsl: string) { assert.ok(wgsl.includes('@compute'), 'check 1'); return { label }; }
  writeBuffer(t: GpuResource, d: ArrayBufferView, n: number) {
    // Uniform bytes are copied, as a batching scheduler would see them at submit.
    const ints = t.label.includes('Params') ? new Int32Array(d.buffer.slice(d.byteOffset, d.byteOffset + n)) : null;
    this.writes.push({ label: t.label, bytes: n, ints });
  }
  writeTexture(t: GpuResource, d: ArrayBufferView) { this.writes.push({ label: t.label, bytes: d.byteLength, ints: null }); }
  copyTexture() { this.copies++; }
  dispatch(k: { label: string }, b: readonly GpuResource[], x: number, y: number, z: number) {
    this.dispatches.push({ kernel: k.label, x, y, z, bind: b.map(r => r.label) });
  }
  destroy(r: GpuResource) { this.live.delete(r); }
  reset() { this.dispatches.length = 0; this.writes.length = 0; this.copies = 0; }
  /** Int32 view of the last upload to a params buffer. */
  params(label: string): Int32Array {
    for (let i = this.writes.length - 1; i >= 0; i--) if (this.writes[i].label === label && this.writes[i].ints) return this.writes[i].ints as Int32Array;
    throw new Error(`no upload to ${label}`);
  }
}

function frameInput(over: Partial<PhysicsFrameInput> = {}): PhysicsFrameInput {
  return { ...gateInput(), focusX: 16, focusZ: 16, windX: 1, windZ: 0, rain: 0, daylight: 1, cover: 0.3, sunVisible: 1,
    waterVisible: true, riverDistance: 5, poolDistance: Infinity, ...over };
}
const snapshot = () => ({ serial: 1, count: 0, rows: [], wakes: { count: 0, data: new Float32Array(64 * 8) },
  water: { count: 0, data: new Float32Array(32 * 8) }, bursts: { count: 0, data: new Float32Array(16 * 8) } });
/** The two water records Astra used for the GPU repro. */
const TWO_ROWS = [17, 17, 0.25, 0.32, 0.8, 0.2, 0.02, 0, 15, 18, 0.2, 0.32, 0, 0, -0.03, 1];

/** A coordinator on the recording port, stepped by explicit display dt. */
function rig(opts: Partial<Parameters<typeof createPhysicsEnv>[0]> = {}) {
  const env = createPhysicsEnv({ tier: 'high', limbs: limbs(), mask: openMask, cover: noCover, ground: flat, ...opts });
  const gpu = new FakeGpu(), L = loads(), poses = snapshot();
  if (opts.tier !== 'webgl2') env.mount(gpu);
  let t = 0;
  const frame = (dt = 1 / 60, over: Partial<PhysicsFrameInput> = {}) => {
    t += dt; gpu.reset(); poses.serial++;
    env.begin(frameInput({ realDt: dt, elapsed: t, ...over }), L);
    env.compute(poses);
  };
  return { env, gpu, poses, frame };
}
const waveDispatches = (gpu: FakeGpu) => gpu.dispatches.filter(d => d.kernel.startsWith('physics.wave'));

test('GPU ledger fits 3.5 MiB with one shared chart, one R8 caustic tile and no added samplers', () => {
  assert.deepEqual({ ...PHYSICS_FIXED }, { wind: 262_144, wave: 1_572_864, sharedChart: 524_288, caustics: 65_536, cascade: 262_144 });
  assert.equal(PHYSICS_BUDGET_BYTES, 3_670_016); assert.equal(PHYSICS_REMAINING_BYTES, 1_048_576);
  const { fixed, remaining, total } = ledgerTotal();
  assert.equal(fixed, 2_686_976);
  assert.ok(remaining <= 1_048_576, `${remaining}`); assert.ok(total <= 3_670_016, `${total}`);
  assert.equal(total, 2_966_272);
  assert.equal(PHYSICS_REMAINING.branches, 2048); assert.equal(PHYSICS_REMAINING.waveFlux, 256 * 256 * 4);
  assert.equal(PHYSICS_REMAINING.streamBitset, 8192); assert.equal(PHYSICS_REMAINING.waveParams, 2 * 256);
  assert.equal('caustics' in PHYSICS_REMAINING, false, 'no caustic storage buffer');
  for (const [name, src] of Object.entries(PHYSICS_KERNELS)) assert.equal(wgslSamplerCount(src), 0, name);
  assert.equal(wgslSamplerCount('@group(0) @binding(1) var s: sampler; @group(0) @binding(2) var c : sampler_comparison;'), 2);
  assert.equal(samplerBudgetOk(6), true); assert.equal(samplerBudgetOk(7), false);
  // Unit isolation: a mask-filled fallback occupies the ledgered chart slot.
  const { env, gpu } = rig();
  let bytes = 0;
  for (const r of gpu.live) bytes += r.bytes;
  assert.equal(env.bytesAllocated, bytes); assert.equal(bytes, total);
  const labels = [...gpu.live].map(r => r.label);
  assert.equal(labels.filter(l => l === 'physics.caustics').length, 1);
  assert.ok(labels.includes('physics.chart.fallback'), 'check 2');
  assert.ok(!labels.some(l => l === 'physics.flow' || l.includes('rainSeeds') || l.includes('compactedIds')), labels.join());
  assert.equal(env.sharedResources()?.caustics.bytes, 65_536); assert.equal(env.sharedResources()?.streamBitset.bytes, 8192);
  env.dispose();
  assert.equal(gpu.live.size, 0);
  // With E3's chart bound nothing duplicates it.
  const shared = rig({ chart: { texture: { label: 'e3.chart', bytes: 524_288 }, originX: 0, originZ: 0 } });
  assert.equal(shared.env.bytesAllocated, total - PHYSICS_FIXED.sharedChart);
  assert.ok(![...shared.gpu.live].some(r => r.label.includes('chart')), 'no duplicate chart texture');
});

test('coordinator: wind every frame, wave work only while awake, zero wave work asleep', () => {
  const env = createPhysicsEnv({ tier: 'high', limbs: limbs(), mask: openMask, cover: noCover, ground: flat }), gpu = new FakeGpu();
  env.mount(gpu);
  const L = loads(), poses = snapshot();
  let t = 0;
  const frame = (over: Partial<PhysicsFrameInput> = {}) => {
    t += 1 / 60; gpu.reset();
    env.begin(frameInput({ elapsed: t, ...over }), L);
    env.compute(poses);
  };
  frame(); frame();
  const wind = gpu.dispatches.filter(d => d.kernel === 'physics.wind').map(({ kernel, x, y, z }) => ({ kernel, x, y, z }));
  assert.deepEqual(wind, [{ kernel: 'physics.wind', x: 16, y: 16, z: 1 }]);
  assert.equal(env.lastWaveDispatches, 2);
  assert.deepEqual(waveDispatches(gpu).map(d => [d.x, d.y, d.z]), [[32, 32, 1], [32, 32, 1]]);
  frame({ realDt: 0.05 });
  assert.equal(env.lastWaveDispatches, 4, 'two substeps');
  frame({ riverDistance: 40 });
  assert.equal(env.lastWaveDispatches, 0);
  assert.equal(waveDispatches(gpu).length, 0);
  assert.equal(gpu.writes.filter(w => w.label.includes('wave') || w.label.includes('chart')).length, 0, 'no wave uploads asleep');
  assert.equal(gpu.copies, 0);
  assert.equal(env.waveBinding(), null);
  frame({ simRate: 500, riverDistance: 5 });
  assert.equal(env.lastWaveDispatches, 0, 'waves suppressed above 180x');
  const webgl = createPhysicsEnv({ tier: 'webgl2', limbs: limbs(), mask: openMask, cover: noCover, ground: flat });
  assert.throws(() => webgl.mount(gpu));
  webgl.begin(frameInput(), L); webgl.compute(poses);
  assert.ok(webgl.localBend && webgl.localBend.count <= 24, 'check 3');
});

test('published fields keep their own origin across skipped steps and pans; each substep has its own uniforms', () => {
  const { env, gpu, poses, frame } = rig();
  poses.water.data.set(TWO_ROWS);
  frame(); // the first update is a reset: fresh history, rows of the cut frame dropped
  let wv = env.waveBinding();
  assert.ok(wv, 'first valid step publishes');
  assert.equal(wv.previous, wv.current, 'previous = current on the first valid result');
  assert.equal(wv.originX, 0); assert.equal(wv.previousOriginX, 0);
  poses.water.count = 2;
  frame();
  wv = env.waveBinding();
  assert.ok(wv && wv.previous.label === 'physics.wave.displayed' && wv.previous !== wv.current, 'check 4');
  assert.ok(gpu.writes.some(w => w.label === 'physics.waveStamps' && w.bytes > 0), 'impulse uploaded');
  // 1/240 s: no step. Previous aliases current and the origin stays.
  poses.water.count = 0;
  frame(1 / 240);
  assert.equal(waveDispatches(gpu).length, 0);
  wv = env.waveBinding();
  assert.ok(wv && wv.previous === wv.current && wv.originX === 0 && wv.previousOriginX === 0, 'check 5');
  // +1 m pan without a step: the tile origin is pending, the published one holds.
  frame(1 / 240, { focusX: 17 });
  assert.equal(env.wave.ox, 8, 'pending origin moved'); assert.equal(env.wave.shiftX, 8);
  wv = env.waveBinding();
  assert.ok(wv && wv.originX === 0 && wv.previous === wv.current, 'published origin waits for the pixels');
  // The step that shifts pixels consumes the shift once and publishes both origins.
  frame(1 / 120, { focusX: 17 });
  assert.equal(waveDispatches(gpu).length, 2);
  assert.equal(gpu.params('physics.waveParams0')[0], 8, 'shift applied by the first substep');
  assert.equal(env.wave.shiftX, 0);
  wv = env.waveBinding();
  assert.ok(wv && wv.originX === 8 && wv.previousOriginX === 0 && wv.previous.label === 'physics.wave.displayed', 'check 6');
  assert.equal(gpu.copies, 1, 'displayed field preserved once, before the first substep');
  frame(1 / 60, { focusX: 17 });
  assert.equal(gpu.params('physics.waveParams0')[0], 0, 'never consumed twice');
  // Two substeps write and bind two different uniform buffers.
  frame(1 / 30, { focusX: 17 });
  const flux = gpu.dispatches.filter(d => d.kernel === 'physics.wave.flux');
  assert.deepEqual(flux.map(d => d.bind[0]), ['physics.waveParams0', 'physics.waveParams1']);
  assert.equal(gpu.params('physics.waveParams0')[10] & 2, 2, 'first substep flag');
  assert.equal(gpu.params('physics.waveParams1')[10] & 2, 0, 'second substep sees its own bytes');
  assert.equal(gpu.copies, 1);
  // Wind: a zero-step frame keeps the field; previous aliases current.
  frame(0, { frozen: true, focusX: 17 });
  const wd = env.windBinding();
  assert.equal(gpu.dispatches.filter(d => d.kernel === 'physics.wind').length, 0);
  assert.ok(wd && wd.previous === wd.current && wd.previousOriginX === wd.originX, 'check 7');
});

test('cuts, resets, suppression and remount invalidate both histories and drop stale wakes', () => {
  const { env, gpu, poses, frame } = rig();
  poses.wakes.count = 1; poses.wakes.data.set([15, 15, 15.5, 15.2, 1, 0, 0.4, 0.8]);
  poses.water.count = 2; poses.water.data.set(TWO_ROWS);
  frame(); frame(); frame();
  let wd = env.windBinding();
  assert.ok(wd && wd.previous !== wd.current, 'normal wind history');
  assert.ok(env.waveBinding(), 'check 8');
  // Cut with no wave step: no stale wave field is exposed.
  frame(1 / 240, { cut: true });
  assert.equal(env.waveBinding(), null, 'flat/null until a fresh step');
  wd = env.windBinding();
  assert.ok(wd && wd.previous === wd.current && wd.previousOriginX === wd.originX, 'wind restarts with previous = current');
  assert.equal(gpu.params('physics.windParams')[6] & 1, 0, 'wind reads no prior field');
  assert.equal(gpu.params('physics.windParams')[5], 0, 'no wake injection on the cut frame');
  assert.ok(!gpu.writes.some(w => w.label === 'physics.wakeEvents'), 'check 9');
  frame();
  const wv = env.waveBinding();
  assert.ok(wv && wv.previous === wv.current, 'first valid wave result publishes previous = current');
  assert.equal(gpu.params('physics.waveParams0')[10] & 1, 0, 'wave reads no prior field');
  assert.equal(gpu.params('physics.windParams')[5], 1, 'wakes resume after the cut');
  // Suppression: no work, no fields.
  frame(1 / 60, { simRate: 181 });
  assert.equal(gpu.dispatches.length, 0, 'nothing dispatched at 181x');
  assert.equal(env.windBinding(), null); assert.equal(env.waveBinding(), null);
  frame();
  wd = env.windBinding();
  assert.ok(wd && wd.previous === wd.current, 'fresh wind history after suppression');
  assert.equal(gpu.params('physics.windParams')[6] & 1, 0);
  // Hidden water and remount.
  frame(1 / 60, { waterVisible: false });
  assert.equal(env.waveBinding(), null); assert.equal(waveDispatches(gpu).length, 0);
  env.mount(gpu);
  assert.equal(env.windBinding(), null); assert.equal(env.waveBinding(), null);
});

test('the first water rows on a hidden -> visible frame reach the field immediately, once', () => {
  const two = { count: 2, data: Float32Array.from(TWO_ROWS) };
  const w = new WavePDE(openMask, noCover), c = noGate();
  w.frame(c.tick(1 / 60, { focusX: 16 }), waveIn({ visible: false }), two);
  assert.equal(w.awake, false); assert.equal(w.stampCount, 0);
  w.frame(c.tick(1 / 60), waveIn(), two);
  assert.ok(w.awake && w.energy() > 0, 'non-flat on the wake frame');
  // Pending rows survive a zero-step frame and are consumed once.
  assert.equal(w.frame(c.tick(1 / 240), waveIn(), two), 0);
  assert.ok(w.stampCount > 0, 'rows queued on a no-step frame');
  const queued = w.stampCount;
  assert.equal(w.frame(c.tick(1 / 240), waveIn(), null), 0);
  assert.equal(w.stampCount, queued, 'no rows, nothing added');
  w.frame(c.tick(1 / 60), waveIn(), null);
  assert.equal(w.stampCount, 0);
  // Rows on a cut frame predate it; suppression clears everything.
  w.frame(c.tick(1 / 60, { cut: true }), waveIn(), two);
  assert.equal(w.energy(), 0, 'cut drops stale rows');
  w.frame(c.tick(0, { frozen: true }), waveIn(), two);
  w.frame(c.tick(1 / 60, { simRate: 181 }), waveIn(), null);
  assert.equal(w.stampCount, 0); assert.equal(w.awake, false);
  // Coordinator: hide one frame, then show it with two impulses.
  const { env, gpu, poses, frame } = rig();
  poses.water.data.set(TWO_ROWS);
  frame(); frame();
  frame(1 / 60, { riverDistance: 40 });
  assert.equal(env.waveBinding(), null);
  poses.water.count = 2;
  frame();
  assert.ok(gpu.writes.some(x => x.label === 'physics.waveStamps' && x.bytes >= 2 * 16), 'wake-frame rows uploaded');
  assert.ok(gpu.params('physics.waveParams0')[9] > 0, 'and stamped by the first substep');
  assert.ok(env.waveBinding(), 'published on the wake frame');
});

test('shared chart: B <= 0 is solid, B > 0 open, chart origin honoured, XY flow advects', () => {
  const N = WAVE_N;
  const chart = (fx: number, fz: number, solidCol = -1, bSolid = -0.5) => {
    const c = new Float32Array(N * N * 4);
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const o = (j * N + i) * 4;
      c[o] = fx; c[o + 1] = fz; c[o + 2] = i === solidCol ? bSolid : 1; c[o + 3] = 0.7;
    }
    return c;
  };
  assert.deepEqual([chartSolid(1), chartSolid(0.01), chartSolid(0), chartSolid(-1), chartSolid(NaN)], [false, false, true, true, true]);
  // Negative signed metres block: nothing crosses the column.
  const { w, c } = wave();
  w.setChart(chart(0, 0, 150), 0, 0);
  assert.equal(w.solid[10 * N + 150], 1); assert.equal(w.solid[10 * N + 149], 0);
  assert.equal(w.flowActive, false);
  pulse(w, 17, 16);
  for (let i = 0; i < 200; i++) w.update(c.tick(WAVE_DT), waveIn());
  assert.equal(w.energy(151, 0, 256, 256), 0, 'B < 0 reflects');
  assert.ok(w.energy(0, 0, 150, 256) > 0, 'check 11');
  // B = 0 is solid too; positive +1 m open water is not.
  const z = wave();
  z.w.setChart(chart(0, 0, 100, 0), 0, 0);
  assert.equal(z.w.solid[100], 1); assert.equal(z.w.solid[101], 0);
  // The chart may sit at its own origin: tile cell i reads chart texel i + (tile - chart origin).
  z.w.setChart(chart(0, 0, 150), 8, 0);
  assert.equal(z.w.solid[158], 1, 'shifted by the chart origin'); assert.equal(z.w.solid[150], 0);
  assert.equal(z.w.solid[N - 1], 0); assert.equal(z.w.solid[3], 1, 'outside the chart is dry');
  // Recenter re-reads the chart at the new origin and zeroes cells that turned solid.
  z.w.update(z.c.tick(0, { frozen: true }), waveIn({ focusX: 17 }));
  assert.equal(z.w.ox, 8); assert.equal(z.w.solid[150], 1);
  // Nonzero XY flow carries the pulse: (0.5, 0.1) m/s for 1 s is (4, 0.8) cells.
  const centroid = (fx: number, fz: number) => {
    const r = wave();
    r.w.setChart(chart(fx, fz), 0, 0);
    pulse(r.w, 16, 16);
    for (let i = 0; i < 60; i++) r.w.update(r.c.tick(WAVE_DT), waveIn());
    let m = 0, mx = 0, mz = 0;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const h = r.w.height(i, j); m += h; mx += h * i; mz += h * j; }
    assert.ok(r.w.flowActive === (fx !== 0 || fz !== 0), 'check 12');
    return [mx / m, mz / m];
  };
  const [x0, z0] = centroid(0, 0), [x1, z1] = centroid(0.5, 0.1);
  assert.ok(Math.abs(x1 - x0 - 4) < 0.8, `x drift ${x1 - x0} cells`);
  assert.ok(Math.abs(z1 - z0 - 0.8) < 0.3, `z drift ${z1 - z0} cells`);
  // GPU kernels classify the shared chart the same way and read XY flow from it.
  const flux = PHYSICS_KERNELS.waveFlux;
  assert.match(flux, /!\(chartAt\(c\)\.z > 0\.0\)/);
  assert.match(flux, /let flow = chartAt\(c\)\.xy/);
  assert.match(flux, /fn waveFade\(c: vec2i\) -> f32/);
  assert.doesNotMatch(flux, /flowMask/);
});

test('coordinator binds E3\'s chart view, syncs its origin before the first flux pass, falls back only in isolation', () => {
  const chart = { texture: { label: 'e3.chart', bytes: 524_288 }, originX: -4, originZ: 2 };
  const { env, gpu, frame } = rig({ chart });
  frame();
  const flux = gpu.dispatches.find(d => d.kernel === 'physics.wave.flux');
  assert.equal(flux?.bind[2], 'e3.chart');
  let p = gpu.params('physics.waveParams0');
  assert.deepEqual([p[4], p[5]], [env.wave.ox + 4, env.wave.oz - 2], 'tile - chart origin');
  assert.equal(p[10] & 4, 4, 'flow read from the chart');
  assert.ok(!gpu.writes.some(w => w.label.includes('chart')), 'E4 never uploads E3\'s chart');
  chart.originX = 0;
  frame();
  p = gpu.params('physics.waveParams0');
  assert.equal(p[4], env.wave.ox, 'moved chart origin synced on the next step');
  env.bindFlowChart(null);
  assert.equal(env.waveBinding(), null, 'rebinding invalidates history');
  frame();
  assert.equal(gpu.dispatches.find(d => d.kernel === 'physics.wave.flux')?.bind[2], 'physics.chart.fallback');
  assert.ok(gpu.writes.some(w => w.label === 'physics.chart.fallback'), 'fallback filled from the mask');
  env.bindFlowChart(chart);
  assert.ok(![...gpu.live].some(r => r.label === 'physics.chart.fallback'), 'fallback released');
});

test('WebGL2 ring adapter: 16 slots, once per serial, obstacle-masked, cleared on cuts, sleep and suppression', () => {
  // A stone spanning x 17.5..18.0 m, z 15..17 m.
  const stone: WaterMask = { blocked: (cx: number, cz: number) => cx >= 140 && cx < 144 && cz >= 120 && cz < 136 };
  const { env, poses, frame } = rig({ tier: 'webgl2', mask: stone });
  const rings = env.readWaterRings();
  assert.ok(rings && rings.rings.length === WATER_RING_SLOTS * 4 && rings.reach.length === WATER_RING_SLOTS * WATER_RING_SECTORS, 'check 13');
  assert.equal(createPhysicsEnv({ tier: 'high', limbs: limbs(), mask: openMask, cover: noCover, ground: flat }).readWaterRings(), null);
  frame(); // reset frame
  const put = (i: number, x: number, z: number, amp = 0.03) => poses.water.data.set([x, z, 0.25, 0.32, 0, 0, amp, 0], i * 8);
  poses.water.data = new Float32Array(32 * 8);
  for (let i = 0; i < 17; i++) put(i, 16 + 0.05 * i, 16);
  poses.water.count = 17;
  frame();
  assert.equal(rings.forwarded, 17); assert.equal(rings.active(0.034), 16, 'capped at 16 live slots');
  assert.equal(rings.next, 1); assert.ok(Math.abs(rings.rings[0] - (16 + 0.05 * 16)) < 1e-5, '17th overwrote the oldest');
  assert.ok(Math.abs(rings.rings[3] - 0.03 / 0.045) < 1e-6, 'strength = |displacement| / 4.5 cm');
  // The same snapshot serial is never forwarded twice.
  rings.step(env.tracker.gate, { focusX: 16, focusZ: 16, visible: true, riverDistance: 5, poolDistance: Infinity, smooth: false, rain: 0, elapsed: 0 },
    poses.water, poses.serial);
  assert.equal(rings.forwarded, 17);
  // Obstacle masking: rejected source, line of sight and sector reach.
  poses.water.count = 2; put(0, 17.3, 16); put(1, 17.7, 16);
  frame();
  assert.equal(rings.forwarded, 18); assert.equal(rings.rejected, 1, 'source inside the stone');
  const s = (rings.next + WATER_RING_SLOTS - 1) % WATER_RING_SLOTS;
  assert.equal(rings.receiver(s, 16.6, 16), 1, 'open water receives');
  assert.equal(rings.receiver(s, 18.1, 16), 0, 'masked behind the stone');
  assert.equal(rings.receiver(s, 17.3 + WATER_RING_REACH_M + 0.1, 15), 0, 'beyond 0.875 m');
  assert.ok(rings.reach[s * WATER_RING_SECTORS] <= 0.2 + 1e-6 && rings.reach[s * WATER_RING_SECTORS + 4] === WATER_RING_REACH_M,
    `sector reach ${rings.reach[s * WATER_RING_SECTORS]} / ${rings.reach[s * WATER_RING_SECTORS + 4]}`);
  // Cut, sleep and suppression clear every slot.
  const idle = () => rings.active(1) === 0 && rings.rings[2] === -99 && rings.rings[3] === 0 && rings.next === 0;
  put(0, 16, 16); poses.water.count = 1;
  frame(1 / 60, { cut: true });
  assert.ok(idle(), 'cut clears and drops its rows');
  frame();
  assert.equal(rings.active(rings.rings[2] + 0.1), 1);
  frame(1 / 60, { simRate: 181 });
  assert.ok(idle(), 'suppression clears');
  frame();
  frame(1 / 60, { riverDistance: 40 });
  assert.ok(idle() && !rings.awake, 'sleep clears and forwards nothing');
});

/** One forwarded ring at (x, z) on a fresh adapter over `mask` (slot 0). */
function ringAt(mask: WaterMask, x: number, z: number): WebGL2RingAdapter {
  const a = new WebGL2RingAdapter(mask), c = noGate();
  a.step(c.tick(), waveIn(), { count: 1, data: Float32Array.of(x, z, 0.25, 0.32, 0, 0, 0.03, 0) }, 1);
  assert.equal(a.forwarded, 1, `ring at (${x}, ${z}) forwarded`);
  return a;
}
/** Wet where a cell centre lies inside any disc (x, z, radius); everything else is dry. */
function pools(...discs: [number, number, number][]): WaterMask {
  return { blocked: (cx: number, cz: number) => {
    const x = (cx + 0.5) * WAVE_DX, z = (cz + 0.5) * WAVE_DX;
    return !discs.some(([px, pz, r]) => (x - px) ** 2 + (z - pz) ** 2 < r * r);
  } };
}

test('WebGL2 rings: an exact cell walk stops diagonal rings at dry gaps, small stones and corner ties', () => {
  // Astra's repro: two 0.30 m pools at (-0.25,-0.25) and (0.25,0.25) with a
  // 0.107 m dry gap. The 45 degree ray enters dry cell (0,-1) at 0.282843 m and
  // leaves at 0.296985 m, between two 0.0625 m march samples. Mirrored into
  // every quadrant: +45, +135, -135 and -45 degrees use sectors 1, 3, 5, 7.
  for (const [a, b, sector] of [[1, 1, 1], [-1, 1, 3], [-1, -1, 5], [1, -1, 7]] as const) {
    const mask = pools([-0.25 * a, -0.25 * b, 0.3], [0.25 * a, 0.25 * b, 0.3]);
    // Mirror (x, z) -> (a x, b z); the dry gap cell (0,-1) maps with it.
    const rings = ringAt(mask, -0.2 * a, -0.21 * b);
    const gx = a > 0 ? 0 : -1, gz = b > 0 ? -1 : 0;
    assert.equal(mask.blocked(gx, gz), true, 'the gap cell is dry');
    assert.equal(rings.receiver(0, 0.2 * a, 0.19 * b), 0, `receiver across the gap (${a}, ${b})`);
    const reach = rings.reach[sector];
    assert.ok(reach <= 0.282843 && reach > 0.27, `sector ${sector} reach ${reach} stops at the gap`);
    assert.equal(rings.receiver(0, -0.15 * a, -0.15 * b), 1, 'open water in the same pool still receives');
  }
  // A single 0.10 m stone (B = -0.10 in E3's chart) in an open stream: only
  // cell (2,2) is dry. Diagonal rays grazing its corner must stop before it.
  const stone: WaterMask = { blocked: (cx: number, cz: number) => Math.abs(cz) > 8 || (cx === 2 && cz === 2) };
  for (const [sx, sz] of [[0, 0.07], [0.07, 0], [0.01, 0.0]]) {
    const rings = ringAt(stone, sx, sz);
    // 45 degrees from (sx, sz) enters cell (2,2) where x or z first reaches 0.25.
    const enter = Math.max(0.25 - sx, 0.25 - sz) * Math.SQRT2;
    assert.equal(rings.receiver(0, sx + 0.5, sz + 0.5), 0, `ray from (${sx}, ${sz}) blocked by the stone`);
    assert.ok(rings.reach[1] <= enter + 1e-6 && rings.reach[1] > enter - 1e-6, `stone sector reach ${rings.reach[1]} vs ${enter}`);
    assert.equal(rings.reach[5], WATER_RING_REACH_M, 'the opposite sector is clear');
  }
  // Exact corner tie: the ray from cell (0,0)'s centre passes through the
  // corner (0.125, 0.125). With side cell (1,0) dry it may not slip through
  // to (1,1), even though it never crosses (1,0)'s interior.
  const corner = (dry: [number, number]): WaterMask => ({ blocked: (cx: number, cz: number) => cx === dry[0] && cz === dry[1] });
  for (const dry of [[1, 0], [0, 1]] as [number, number][]) {
    const rings = ringAt(corner(dry), 0.0625, 0.0625);
    assert.equal(rings.receiver(0, 0.1875, 0.1875), 0, `corner tie with (${dry}) dry`);
    assert.ok(Math.abs(rings.reach[1] - 0.0625 * Math.SQRT2) < 1e-6, `corner reach ${rings.reach[1]}`);
  }
  // A diagonal pair of dry cells touching only at a corner is a barrier too.
  const pair: WaterMask = { blocked: (cx: number, cz: number) => (cx === 1 && cz === 0) || (cx === 0 && cz === 1) };
  assert.equal(ringAt(pair, 0.0625, 0.0625).receiver(0, 0.3, 0.3), 0, 'no tunnelling between touching corners');
  // Negative control: an open channel keeps full reach and every receiver.
  const open = ringAt(openMask, 0.03, -0.04);
  assert.ok(open.reach.subarray(0, WATER_RING_SECTORS).every(r => r === WATER_RING_REACH_M), 'full reach in open water');
  for (let k = 0; k < 16; k++) {
    const th = (k * Math.PI) / 8;
    assert.equal(open.receiver(0, 0.03 + 0.8 * Math.cos(th), -0.04 + 0.8 * Math.sin(th)), 1, `open receiver at ${k * 22.5} deg`);
  }
  assert.equal(open.receiver(0, 0.03, -0.04), 1, 'receiver at the source');
  // The endpoint cell itself is checked.
  const dryEnd: WaterMask = { blocked: (cx: number, cz: number) => cx === 4 && cz === 0 };
  assert.equal(ringAt(dryEnd, 0.0625, 0.0625).receiver(0, 0.55, 0.0625), 0, 'dry endpoint');
  assert.equal(ringAt(dryEnd, 0.0625, 0.0625).receiver(0, 0.45, 0.0625), 1, 'wet endpoint short of it');
});

test('a warmed coordinator frame (wind, wave, cascade, uploads) allocates nothing', (t) => {
  const r = (label: string, bytes: number) => ({ label, bytes });
  const gpu: PhysicsGpu = { createBuffer: r, createTexture: (l, w, h) => r(l, w * h * 8), createKernel: label => ({ label }),
    writeBuffer() {}, writeTexture() {}, copyTexture() {}, dispatch() {}, destroy() {} };
  const env = createPhysicsEnv({ tier: 'high', limbs: limbs(), mask: { blocked: (cx: number) => cx === 160 },
    cover: { coverPermille: () => 300 }, ground: flat });
  env.mount(gpu);
  const L = loads();
  row(L, 0, 1, 1, 0, 1, 0.7, 30, 1, 1, 0.3); row(L, 1, 2, 1, 1, 4, 0.6, 20, 0, 1, 0.5);
  const poses = snapshot();
  poses.wakes.count = 2; poses.wakes.data.set([15, 15, 15.5, 15.2, 1, 0, 0.4, 0.8, 16, 16, 16, 16.5, 0, 1, 0.5, 1]);
  poses.water.data.set(TWO_ROWS);
  poses.bursts.data.set([16, 8, 16, 4, 0.5, 0.2, 0, 0]);
  const input = frameInput({ rain: 0.6, focusX: 12, focusZ: 16 });
  // Clock in a typed array: a closure `let` holding a double is boxed on every
  // write that crosses an opaque call, which would be charged to physics.
  const clock = new Float64Array(1);
  const frames = (n: number, moving: boolean, physics: boolean) => {
    for (let i = 0; i < n; i++) {
      clock[0] += 1 / 60; input.elapsed = clock[0]; input.focusX = moving ? 12 + 3 * Math.sin(clock[0] * 0.3) : 12;
      L.serial = i; poses.serial = i; poses.bursts.count = moving && i % 30 === 0 ? 1 : 0; poses.water.count = moving ? 2 : 0;
      if (physics) { env.begin(input, L); env.compute(poses); }
    }
  };
  const growth = (moving: boolean, physics: boolean) => {
    const before = getHeapStatistics().used_heap_size;
    frames(600, moving, physics);
    return getHeapStatistics().used_heap_size - before;
  };
  // 40 warm-up blocks of 600 frames: the moving cascade/recenter paths tier up
  // late, so prewarm them explicitly before sampling. Cold growth (the first
  // block) is reported, never gated.
  const measure = (moving: boolean, physics: boolean) => {
    const cold = growth(moving, physics);
    for (let k = 1; k < 40; k++) frames(600, moving, physics);
    const heap: number[] = [];
    for (let k = 0; k < 5; k++) { const d = growth(moving, physics); if (d >= 0) heap.push(d); }
    return { cold, warm: heap.length ? Math.min(...heap) : 0 };
  };
  // The harness itself boxes inputs; charge physics only the excess. Inner
  // loops are allocation-free; what remains is V8 running once-per-frame glue
  // in a lower tier, about one boxed number per frame at worst.
  const stillP = measure(false, true), stillH = measure(false, false);
  const still = stillP.warm - stillH.warm;
  t.diagnostic(`steady: cold ${stillP.cold} B, warm ${stillP.warm} B, harness ${stillH.warm} B / 600 frames`);
  assert.ok(still < 16384, `steady frame heap growth ${still} B / 600 frames`);
  // Moving focus recenters the wave tile, forwards water rows and emits bursts.
  const movingP = measure(true, true), movingH = measure(true, false);
  const moving = movingP.warm - movingH.warm;
  t.diagnostic(`moving: cold ${movingP.cold} B, warm ${movingP.warm} B, harness ${movingH.warm} B / 600 frames`);
  assert.ok(moving < 32768, `moving frame heap growth ${moving} B / 600 frames`);
  assert.ok(env.cascade.live > 0 && env.wave.awake, 'the measured frames exercised cascade and waves');
});

test('physics sources contain no Math.random and toHalf rounds like IEEE binary16', () => {
  for (const f of ['src/render/env/physics-env/cantilever.ts', 'src/render/env/physics-env/wind-wake.ts', 'src/render/env/physics-env/wave-pde.ts',
    'src/render/env/physics-env/cascade.ts', 'src/render/env/physics-env/index.ts', 'src/render/webgpu/physics-env.ts']) {
    assert.doesNotMatch(readFileSync(f, 'utf8'), /Math\.random/, f);
  }
  assert.deepEqual([toHalf(1), toHalf(-2), toHalf(0.5), toHalf(65504), toHalf(1e6), toHalf(0), toHalf(1 / 3)],
    [0x3c00, 0xc000, 0x3800, 0x7bff, 0x7c00, 0, 0x3555]);
  assert.equal(toHalf(2 ** -24), 1, 'smallest subnormal');
  assert.equal(PARTICLE_FLOATS * 4, 64);
});

// ---------------------------------------------------------------------------
// Opt-in Chrome WebGPU check (E4_WEBGPU=1): compile and short readbacks only
// ---------------------------------------------------------------------------

const chromeBin = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwrightCore = homedir() + '/.cache/chimpbench/playwright/node_modules/playwright-core/index.mjs';

// Browser entry, built in memory by Vite. It drives the committed PhysicsEnv
// through a real WebGPU implementation of its port; every dispatch is its own
// submit, so each sees its own uniform upload.
const e4Entry = String.raw`
import { createPhysicsEnv, toHalf } from '../src/render/webgpu/physics-env';
import { WAVE_N, WIND_N, WAVE_DX, BRANCH_WGSL, AMBIENT_WIND_WGSL } from '../src/render/env/physics-env';

const U = GPUBufferUsage, T = GPUTextureUsage;
function fromHalf(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}

export async function probe() {
  const problems = [], compile = [];
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) return { skip: 'no WebGPU adapter' };
  const device = await adapter.requestDevice();
  device.onuncapturederror = e => problems.push('uncaptured: ' + e.error.message);
  const pipelines = new Map(), infos = [];
  const checkModule = (label, m) => infos.push(m.getCompilationInfo().then(info => {
    for (const msg of info.messages) if (msg.type === 'error') compile.push(label + ': ' + msg.message + ' @' + msg.lineNum);
  }));
  const gpu = {
    createBuffer(label, bytes, usage) {
      const buf = device.createBuffer({ label, size: Math.max(16, bytes), usage: (usage === 'uniform' ? U.UNIFORM : U.STORAGE) | U.COPY_DST | U.COPY_SRC });
      return { label, bytes, buf };
    },
    createTexture(label, w, h, format) {
      const tex = device.createTexture({ label, size: [w, h], format,
        usage: T.TEXTURE_BINDING | T.COPY_DST | T.COPY_SRC | (format === 'rgba16float' ? T.STORAGE_BINDING : 0) });
      return { label, bytes: w * h * (format === 'r8unorm' ? 1 : 8), tex, format, w };
    },
    createKernel(label, wgsl) {
      const module = device.createShaderModule({ label, code: wgsl });
      checkModule(label, module);
      pipelines.set(label, device.createComputePipeline({ label, layout: 'auto', compute: { module, entryPoint: 'main' } }));
      return { label };
    },
    writeBuffer(t, d, n) { if (n > 0) device.queue.writeBuffer(t.buf, 0, d.buffer, d.byteOffset, n); },
    writeTexture(t, d, w, h) { device.queue.writeTexture({ texture: t.tex }, d, { bytesPerRow: w * (t.format === 'r8unorm' ? 1 : 8) }, [w, h]); },
    copyTexture(src, dst) {
      const e = device.createCommandEncoder();
      e.copyTextureToTexture({ texture: src.tex }, { texture: dst.tex }, [src.w, src.w]);
      device.queue.submit([e.finish()]);
    },
    dispatch(k, bindings, x, y, z) {
      const p = pipelines.get(k.label);
      const group = device.createBindGroup({ layout: p.getBindGroupLayout(0),
        entries: bindings.map((r, i) => ({ binding: i, resource: r.buf ? { buffer: r.buf } : r.tex.createView() })) });
      const e = device.createCommandEncoder(), pass = e.beginComputePass();
      pass.setPipeline(p); pass.setBindGroup(0, group); pass.dispatchWorkgroups(x, y, z); pass.end();
      device.queue.submit([e.finish()]);
    },
    destroy(r) { r.buf?.destroy(); r.tex?.destroy(); },
  };
  async function read(r) {
    const w = r.w, bpr = w * 8, out = device.createBuffer({ size: bpr * w, usage: U.MAP_READ | U.COPY_DST });
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({ texture: r.tex }, { buffer: out, bytesPerRow: bpr }, [w, w]);
    device.queue.submit([e.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const h = new Uint16Array(out.getMappedRange().slice(0));
    out.unmap(); out.destroy();
    return Float32Array.from(h, fromHalf);
  }
  const eta = f => { const n = f.length / 4, o = new Float32Array(n); for (let k = 0; k < n; k++) o[k] = f[4 * k] + f[4 * k + 1]; return o; };
  const peak = a => { let m = 0, at = -1; for (let k = 0; k < a.length; k++) if (Math.abs(a[k]) > m) { m = Math.abs(a[k]); at = k; } return { m, at }; };
  const finite = f => f.every(Number.isFinite);
  const energy = f => { let e = 0; for (let k = 0; k < f.length; k += 4) { const h = f[k] + f[k + 1]; e += 0.5 * (2.7225 * h * h + f[k + 2] ** 2 + f[k + 3] ** 2); } return e; };

  // Vertex evaluator: branch + ambient wind, compiled and validated once.
  const vs = BRANCH_WGSL + AMBIENT_WIND_WGSL + [
    '@group(0) @binding(0) var<storage, read> slot: BranchSlot;',
    'struct VOut { @builtin(position) pos: vec4f, @location(0) v: vec4f }',
    '@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {',
    '  let p = vec3f(f32(i) * 0.5, 0.0, 0.0);',
    '  let o = branchOffset(slot, p, false) + branchTangentDelta(slot, p);',
    '  let a = ambientWind(p.xz, 1.0, 0.3, AmbientWind(vec2f(1.0, 0.0), 0.5, 0.3));',
    '  var out: VOut; out.pos = vec4f(0.0, 0.0, 0.0, 1.0); out.v = vec4f(o, 0.0) + a; return out;',
    '}',
    '@fragment fn fs(@location(0) v: vec4f) -> @location(0) vec4f { return v; }',
  ].join('\n');
  const vmod = device.createShaderModule({ label: 'branch+ambient vertex', code: vs });
  checkModule('branch+ambient vertex', vmod);
  device.pushErrorScope('validation');
  device.createRenderPipeline({ layout: 'auto', vertex: { module: vmod, entryPoint: 'vs' },
    fragment: { module: vmod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] }, primitive: { topology: 'point-list' } });
  const vErr = await device.popErrorScope();
  if (vErr) problems.push('vertex pipeline: ' + vErr.message);

  const limbs = { limbInfo: () => false, limbGeometry: () => false };
  const open = { blocked: () => false }, none = { coverPermille: () => 0 }, ground = { groundMm: () => 0 };
  const rig = (opts = {}) => {
    const env = createPhysicsEnv({ tier: 'high', limbs, mask: open, cover: none, ground, ...opts });
    if (opts.tier !== 'webgl2') env.mount(gpu);
    const L = { serial: 0, count: 0, ids: new Int32Array(640), values: new Float32Array(1280) };
    const poses = { serial: 0, count: 0, rows: [], wakes: { count: 0, data: new Float32Array(512) },
      water: { count: 0, data: new Float32Array(256) }, bursts: { count: 0, data: new Float32Array(128) } };
    let t = 0;
    const frame = (dt = 1 / 60, over = {}) => {
      t += dt; poses.serial++;
      env.begin({ realDt: dt, elapsed: t, simRate: 1, focusX: 16, focusZ: 16, farRTS: false, reducedMotion: false, cut: false,
        frozen: false, paused: false, suppressedPlayback: false, backgroundResume: false, windX: 1, windZ: 0, rain: 0,
        daylight: 1, cover: 0.3, sunVisible: 1, waterVisible: true, riverDistance: 5, poolDistance: Infinity, ...over }, L);
      env.compute(poses);
    };
    return { env, poses, frame };
  };
  const out = {};

  // Origins: impulse, skipped step, pan without a step, then the shifting step.
  {
    const { env, poses, frame } = rig();
    poses.water.data.set([17, 17, 0.25, 0.32, 0.8, 0.2, 0.02, 0, 15, 18, 0.2, 0.32, 0, 0, -0.03, 1]);
    frame(); poses.water.count = 2; frame(); poses.water.count = 0;
    const b0 = env.waveBinding(), p0 = peak(eta(await read(b0.current)));
    frame(1 / 240);
    const b1 = env.waveBinding(), skippedAlias = b1.previous === b1.current && b1.originX === 0;
    frame(1 / 240, { focusX: 17 });
    const b2 = env.waveBinding(), panHeld = b2.originX === 0 && b2.previous === b2.current;
    frame(1 / 120, { focusX: 17 });
    const b3 = env.waveBinding(), cur = await read(b3.current), prev = await read(b3.previous);
    const p3 = peak(eta(cur)), pp = peak(eta(prev));
    const worldX = (origin, k) => (origin + (k % WAVE_N) + 0.5) * WAVE_DX;
    out.origin = { peak0: p0.at, peak3: p3.at, origin3: b3.originX, prevOrigin3: b3.previousOriginX, skippedAlias, panHeld,
      worldShift: Math.abs(worldX(b3.originX, p3.at) - worldX(0, p0.at)), prevWorldShift: Math.abs(worldX(b3.previousOriginX, pp.at) - worldX(0, p0.at)),
      amp: p0.m, finite: finite(cur) && finite(prev) };
    // Cut: nothing stale is exposed; the first valid step publishes previous = current.
    frame(1 / 240, { cut: true, focusX: 17 });
    const cutNull = env.waveBinding() === null;
    frame(1 / 60, { focusX: 17 });
    const b4 = env.waveBinding(), c4 = peak(eta(await read(b4.current)));
    out.cut = { cutNull, alias: b4.previous === b4.current, peakAfter: c4.m };
    env.dispose();
  }

  // Wind wake injection, cut reset and suppression.
  {
    const { env, poses, frame } = rig();
    poses.wakes.count = 1; poses.wakes.data.set([15, 15, 16, 16, 1, 0, 0.4, 0.8]);
    frame(); frame();
    const w0 = env.windBinding(), f0 = await read(w0.current);
    let wake = 0; for (let k = 0; k < f0.length; k += 4) wake = Math.max(wake, Math.hypot(f0[k], f0[k + 1]));
    frame(1 / 60, { cut: true });
    const w1 = env.windBinding(), f1 = await read(w1.current);
    out.wind = { wake, finite: finite(f0), cutAlias: w1.previous === w1.current, cutMax: Math.max(...f1.map(Math.abs)) };
    frame(1 / 60, { simRate: 181 });
    out.wind.suppressedNull = env.windBinding() === null;
    env.dispose();
  }

  // E3's shared chart: flow (0.5, 0.1) m/s, B = +1 m open, a B = -0.5 m column at cell 145.
  {
    const chartTex = gpu.createTexture('e3.chart', WAVE_N, WAVE_N, 'rgba16float');
    const half = new Uint16Array(WAVE_N * WAVE_N * 4);
    for (let j = 0; j < WAVE_N; j++) for (let i = 0; i < WAVE_N; i++) {
      const o = (j * WAVE_N + i) * 4;
      half[o] = toHalf(0.5); half[o + 1] = toHalf(0.1); half[o + 2] = toHalf(i === 145 ? -0.5 : 1); half[o + 3] = toHalf(0.25);
    }
    gpu.writeTexture(chartTex, half, WAVE_N, WAVE_N);
    const { env, poses, frame } = rig({ chart: { texture: chartTex, originX: 0, originZ: 0 } });
    poses.water.data.set([17, 17, 0.25, 0.32, 0.8, 0.2, 0.02, 0, 15, 18, 0.2, 0.32, 0, 0, -0.03, 1]);
    frame(); poses.water.count = 2; frame(); poses.water.count = 0;
    for (let i = 0; i < 70; i++) frame();
    const f = await read(env.waveBinding().current), e = eta(f);
    let solidMax = 0, beyond = 0, open = 0;
    for (let j = 0; j < WAVE_N; j++) for (let i = 0; i < WAVE_N; i++) {
      const v = Math.abs(e[j * WAVE_N + i]);
      if (i === 145) solidMax = Math.max(solidMax, v); else if (i > 145) beyond += v; else open = Math.max(open, v);
    }
    out.chart = { finite: finite(f), solidMax, beyond, open, bytes: env.bytesAllocated };
    env.dispose(); gpu.destroy(chartTex);
  }

  // PML: a pulse launched inside the absorbing strip loses far more energy
  // than the same pulse in the interior over the same 1.5 s.
  {
    const run = async x => {
      const { env, frame } = rig();
      frame();
      env.wave.pushStamp(x, 16, 0.25, 0.04);
      for (let i = 0; i < 90; i++) frame();
      const f = await read(env.waveBinding().current);
      env.dispose();
      return { e: energy(f), finite: finite(f) };
    };
    const edge = await run(0.9), mid = await run(16);
    out.pml = { ratio: edge.e / mid.e, finite: edge.finite && mid.finite };
  }

  // Forced WebGL2 tier: the 16-slot ring adapter.
  {
    const stone = { blocked: (cx, cz) => cx >= 140 && cx < 144 && cz >= 120 && cz < 136 };
    const { env, poses, frame } = rig({ tier: 'webgl2', mask: stone });
    const rings = env.readWaterRings();
    frame();
    for (let i = 0; i < 17; i++) poses.water.data.set([16 + 0.05 * i, 16, 0.25, 0.32, 0, 0, 0.03, 0], i * 8);
    poses.water.count = 17; frame();
    const capped = rings.active(rings.rings[2] + 0.01);
    poses.water.data.set([17.3, 16, 0.25, 0.32, 0, 0, 0.03, 0], 0); poses.water.count = 1; frame();
    const s = (rings.next + 15) % 16;
    const masked = rings.receiver(s, 18.1, 16), visible = rings.receiver(s, 16.6, 16);
    frame(1 / 60, { cut: true });
    out.rings = { forwarded: rings.forwarded, capped, masked, visible, cleared: rings.active(1e3) === 0 && rings.rings[3] === 0 && rings.next === 0 };
  }

  await Promise.all(infos);
  await device.queue.onSubmittedWorkDone();
  return { problems, compile, ...out };
}
`;

test('E4 WebGPU: kernels compile, origins, wakes, shared chart and PML read back; WebGL2 rings cap at 16', {
  skip: process.env.E4_WEBGPU !== '1' ? 'set E4_WEBGPU=1 to run in Chrome'
    : !(existsSync(chromeBin) && existsSync(playwrightCore)) && 'needs installed Chrome and cached Playwright',
  timeout: 120_000,
}, async t => {
  const { build } = await import('vite');
  const { chromium } = await import(pathToFileURL(playwrightCore).href);
  const name = process.cwd() + '/tests/physics-env-webgpu-probe.ts';
  const result = await build({
    configFile: false, envDir: false, publicDir: false, logLevel: 'error',
    plugins: [{ name: 'e4-webgpu', resolveId: (id: string) => id === name ? name : null, load: (id: string) => id === name ? e4Entry : null }],
    build: { write: false, minify: false, lib: { entry: name, formats: ['es'] } },
  });
  if (!Array.isArray(result)) throw Error('Expected in-memory ESM output');
  const js = result[0].output[0].code;
  const browser = await chromium.launch({ executablePath: chromeBin, headless: true,
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  page.on('console', (msg: { type(): string; text(): string }) => { if (msg.type() === 'error') errors.push(msg.text().slice(0, 500)); });
  await page.route('**/*', (r: { request(): { url(): string }; fulfill(x: { contentType: string; body: string }): Promise<void> }) =>
    r.request().url().endsWith('.js') ? r.fulfill({ contentType: 'text/javascript', body: js })
      : r.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }));
  await page.goto('http://localhost/');
  const d = await page.evaluate("import('/env.js').then(m=>m.probe())").catch((e: Error) => {
    throw Error([e.message, ...errors.slice(0, 4)].join('\n'));
  });
  if (d.skip) { t.skip(d.skip); return; }
  t.diagnostic(JSON.stringify({ origin: d.origin, cut: d.cut, wind: d.wind, chart: d.chart, pml: d.pml, rings: d.rings }));
  assert.deepEqual([...d.compile, ...d.problems, ...errors].slice(0, 5), [], 'zero compiler or validation errors');
  const o = d.origin;
  assert.ok(o.finite && o.amp > 1e-3, `impulse ${o.amp}`);
  assert.ok(o.skippedAlias && o.panHeld, 'skipped step aliases previous; a pan without a step keeps the origin');
  assert.equal(o.origin3, 8, 'origin moves with the shifting step'); assert.equal(o.prevOrigin3, 0, 'previous keeps its own origin');
  assert.ok(o.worldShift <= 0.25 && o.prevWorldShift <= 0.25, `peak world drift ${o.worldShift} / ${o.prevWorldShift} m`);
  assert.ok(d.cut.cutNull && d.cut.alias, 'cut exposes nothing stale, then previous = current');
  assert.ok(d.wind.finite && d.wind.wake > 0.1, `wake ${d.wind.wake}`);
  assert.ok(d.wind.cutAlias && d.wind.cutMax === 0, `wind after cut ${d.wind.cutMax}`);
  assert.ok(d.wind.suppressedNull, 'no wind field at 181x');
  assert.ok(d.chart.finite && d.chart.solidMax === 0 && d.chart.beyond === 0 && d.chart.open > 1e-4,
    `chart solid ${d.chart.solidMax} beyond ${d.chart.beyond} open ${d.chart.open}`);
  assert.equal(d.chart.bytes, ledgerTotal().total - PHYSICS_FIXED.sharedChart, 'no duplicate chart allocation');
  assert.ok(d.pml.finite && d.pml.ratio < 0.7, `PML energy ratio ${d.pml.ratio}`);
  assert.equal(d.rings.forwarded, 18, 'forwarded once each'); assert.equal(d.rings.capped, 16, '17 events capped at 16 slots');
  assert.ok(d.rings.masked === 0 && d.rings.visible === 1 && d.rings.cleared, 'masked receivers and reset');
});
