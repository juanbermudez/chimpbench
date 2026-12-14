// C4-A visual dynamics (src/render/physics): gates GD-1, GD-3, GD-4 and the lock §3 vine and fruit hand-off.
// The allocation gate runs this same file as a child process (XPBD_ALLOC_PROBE=1) with --expose-gc, so the test
// runner's own garbage is not counted.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import v8 from 'node:v8';
import {
  type ContactSurface, type Dynamics, type DynamicsEnv, type DynamicsQueries, type FruitEvents, type GroundQueries, type VineAnchors,
  FRUIT, FRUIT_ID_MAX, FRUIT_ROW, MAX_SUBSTEPS, NODE_COUNT, NODE_STRIDE, SLOT_COUNT, SUBSTEP, TRUNK_ROW, VINE_ROW, WATER_KIND_FRUIT, WATER_ROW, XPBD,
  CLOCK, S, advanceClock, cacheContact, createClock, createDynamics, createTrunkCapsules, flushRodImpulses, fruitInFlight, impulseScale, isValidFruitId, kineticEnergy,
  rodImpulse, rodImpulseAt, rodNode0, rodStretch, setRod, slotNode0, slotNodes, updateDynamics, vineStretch,
} from '../src/render/physics';

// ---------------------------------------------------------------------------
// Fixture env: flat ground at y = 0 (or a slope), a stream x ∈ [5, 8] with its surface at 0.32 and its bed at 0,
// where the pose floor `y` is held at the surface (kind 4) and only `solidY` is the bed. Nothing here allocates.
// ---------------------------------------------------------------------------
class Ground implements GroundQueries {
  slope = 0;
  contactSurface(x: number, z: number, out: ContactSurface): boolean {
    if (!(Math.abs(x) <= 200 && Math.abs(z) <= 200)) { out.y = 0; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = 0; return false; }
    out.kind = 0; out.objectId = -1; out.nz = 0;
    if (this.slope !== 0) {
      const k = 1 / Math.sqrt(1 + this.slope * this.slope);
      out.solidY = this.slope * x; out.y = out.solidY; out.nx = -this.slope * k; out.ny = k; out.waterY = -Infinity;
      return true;
    }
    // Flat ground stores only constants: a computed double stored in an object field allocates, and this fixture
    // must not charge garbage to the dynamics in the allocation probe.
    const wet = x >= 5 && x <= 8;
    out.solidY = 0; out.nx = 0; out.ny = 1;
    out.waterY = wet ? 0.32 : -Infinity;
    out.y = wet ? 0.32 : 0;
    if (wet) out.kind = 4;
    return true;
  }
  contactSurfaceAt(q: Float64Array, o: number, out: ContactSurface): boolean {
    const x = q[o], z = q[o + 1];
    if (!(Math.abs(x) <= 200 && Math.abs(z) <= 200)) { out.y = 0; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = 0; return false; }
    out.kind = 0; out.objectId = -1; out.nz = 0;
    if (this.slope !== 0) {
      const k = 1 / Math.sqrt(1 + this.slope * this.slope);
      out.solidY = this.slope * x; out.y = out.solidY; out.nx = -this.slope * k; out.ny = k; out.waterY = -Infinity;
      return true;
    }
    const wet = x >= 5 && x <= 8;
    out.solidY = 0; out.nx = 0; out.ny = 1;
    out.waterY = wet ? 0.32 : -Infinity;
    out.y = wet ? 0.32 : 0;
    if (wet) out.kind = 4;
    return true;
  }
}

class Queries implements DynamicsQueries {
  readonly ids = new Int32Array(32).fill(-1);
  readonly ends = new Float32Array(32 * VINE_ROW);
  readonly drops = new Float32Array(64 * FRUIT_ROW);
  dropCount = 0;
  serial = 0;
  settledTotal = 0;
  readonly settledCount = new Uint8Array(1 << 16);
  readonly lastSettle = new Float64Array(4);
  vineAnchors(out: VineAnchors): void {
    out.serial = ++this.serial;
    let c = 0;
    for (let s = 0; s < 32; s++) { out.ids[s] = this.ids[s]; if (this.ids[s] >= 0) c++; }
    out.count = c;
    out.ends.set(this.ends);
  }
  fruitDrops(out: FruitEvents): void {
    out.count = this.dropCount;
    for (let k = 0; k < this.dropCount * FRUIT_ROW; k++) out.data[k] = this.drops[k];
    this.dropCount = 0;
  }
  fruitSettled(id: number, x: number, y: number, z: number): void {
    this.settledTotal++;
    this.settledCount[id & 0xffff]++;
    this.lastSettle[0] = id; this.lastSettle[1] = x; this.lastSettle[2] = y; this.lastSettle[3] = z;
  }
  fruitSettledAt(id: number, p: Float32Array, o: number): void {
    this.settledTotal++;
    this.settledCount[id & 0xffff]++;
    this.lastSettle[0] = id; this.lastSettle[1] = p[o]; this.lastSettle[2] = p[o + 1]; this.lastSettle[3] = p[o + 2];
  }
  drop(id: number, x: number, y: number, z: number, r = 0.02, vx = 0, vy = 0, vz = 0): void {
    const o = this.dropCount++ * FRUIT_ROW, d = this.drops;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = r; d[o + 4] = vx; d[o + 5] = vy; d[o + 6] = vz; d[o + 7] = id;
  }
  vine(s: number, id: number, ax: number, ay: number, az: number, r: number, bx: number, by: number, bz: number, arc: number): void {
    this.ids[s] = id;
    const o = s * VINE_ROW, e = this.ends;
    e[o] = ax; e[o + 1] = ay; e[o + 2] = az; e[o + 3] = r; e[o + 4] = bx; e[o + 5] = by; e[o + 6] = bz; e[o + 7] = arc;
  }
  free(s: number): void { this.ids[s] = -1; for (let k = 0; k < VINE_ROW; k++) this.ends[s * VINE_ROW + k] = 0; }
}

class GroundScalar implements GroundQueries {
  slope = 0;
  contactSurface(x: number, z: number, out: ContactSurface): boolean {
    if (!(Math.abs(x) <= 200 && Math.abs(z) <= 200)) { out.y = 0; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = 0; return false; }
    out.kind = 0; out.objectId = -1; out.nz = 0;
    if (this.slope !== 0) {
      const k = 1 / Math.sqrt(1 + this.slope * this.slope);
      out.solidY = this.slope * x; out.y = out.solidY; out.nx = -this.slope * k; out.ny = k; out.waterY = -Infinity;
      return true;
    }
    const wet = x >= 5 && x <= 8;
    out.solidY = 0; out.nx = 0; out.ny = 1;
    out.waterY = wet ? 0.32 : -Infinity;
    out.y = wet ? 0.32 : 0;
    if (wet) out.kind = 4;
    return true;
  }
}

class QueriesScalar implements DynamicsQueries {
  readonly ids = new Int32Array(32).fill(-1);
  readonly ends = new Float32Array(32 * VINE_ROW);
  readonly drops = new Float32Array(64 * FRUIT_ROW);
  dropCount = 0;
  serial = 0;
  settledTotal = 0;
  readonly settledCount = new Uint8Array(1 << 16);
  readonly lastSettle = new Float64Array(4);
  vineAnchors(out: VineAnchors): void {
    out.serial = ++this.serial;
    let c = 0;
    for (let s = 0; s < 32; s++) { out.ids[s] = this.ids[s]; if (this.ids[s] >= 0) c++; }
    out.count = c;
    out.ends.set(this.ends);
  }
  fruitDrops(out: FruitEvents): void {
    out.count = this.dropCount;
    for (let k = 0; k < this.dropCount * FRUIT_ROW; k++) out.data[k] = this.drops[k];
    this.dropCount = 0;
  }
  fruitSettled(id: number, x: number, y: number, z: number): void {
    this.settledTotal++;
    this.settledCount[id & 0xffff]++;
    this.lastSettle[0] = id; this.lastSettle[1] = x; this.lastSettle[2] = y; this.lastSettle[3] = z;
  }
  drop(id: number, x: number, y: number, z: number, r = 0.02, vx = 0, vy = 0, vz = 0): void {
    const o = this.dropCount++ * FRUIT_ROW, d = this.drops;
    d[o] = x; d[o + 1] = y; d[o + 2] = z; d[o + 3] = r; d[o + 4] = vx; d[o + 5] = vy; d[o + 6] = vz; d[o + 7] = id;
  }
  vine(s: number, id: number, ax: number, ay: number, az: number, r: number, bx: number, by: number, bz: number, arc: number): void {
    this.ids[s] = id;
    const o = s * VINE_ROW, e = this.ends;
    e[o] = ax; e[o + 1] = ay; e[o + 2] = az; e[o + 3] = r; e[o + 4] = bx; e[o + 5] = by; e[o + 6] = bz; e[o + 7] = arc;
  }
  free(s: number): void { this.ids[s] = -1; for (let k = 0; k < VINE_ROW; k++) this.ends[s * VINE_ROW + k] = 0; }
}

interface Rig { d: Dynamics; q: QueriesScalar; g: GroundScalar; env: DynamicsEnv }
function rig(packed = true): Rig {
  const d = createDynamics(), q = packed ? new Queries() : new QueriesScalar(), g = packed ? new Ground() : new GroundScalar(), trunks = createTrunkCapsules();
  return { d, q, g, env: { ground: g, queries: q, trunks } };
}
function addTrunk(r: Rig, ax: number, ay: number, az: number, bx: number, by: number, bz: number, radius: number): void {
  const t = r.env.trunks, o = t.count++ * TRUNK_ROW;
  t.data[o] = ax; t.data[o + 1] = ay; t.data[o + 2] = az; t.data[o + 3] = bx; t.data[o + 4] = by; t.data[o + 5] = bz; t.data[o + 6] = radius;
}
/** Full stage: 32 vines (every fourth from a lobe to the ground), 8 display rods, 8 dragged rods, one trunk. */
function stage(r: Rig): void {
  for (let s = 0; s < 32; s++) {
    const ax = -12 + s * 0.8;
    if (s % 4 === 0) r.q.vine(s, 100 + s, ax, 6, 0, 0.015, ax + 1.2, 0.05, 1, 7.5);
    else r.q.vine(s, 100 + s, ax, 6, 0, 0.012, ax + 1.2, 5.5, 1, 2.5);
  }
  for (let i = 0; i < 8; i++) setRod(r.d.core, r.d.rods, i, 10 + i, 2, -3, 0.3, 0.2, 1, 1.2, 0.025, true);
  for (let i = 8; i < 16; i++) setRod(r.d.core, r.d.rods, i, i - 8, 0.6, -6, 1, -0.4, 0, 1.5, 0.03, false);
  addTrunk(r, -6, 0, 0.45, -6, 10, 0.45, 0.3);
}
const frame = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
function stepRaw(r: Rig, dt: number, simRate: number, epoch: number, cut: boolean): number {
  frame.dt = dt; frame.simRate = simRate; frame.serial++; frame.epoch = epoch; frame.cut = cut;
  return updateDynamics(r.d, frame, r.env);
}
// Allocation-free stepping for the probe: storing a double into an object field allocates in V8, so the two frame
// times the script uses each get their own frame object and only integers and booleans are written per frame.
const F60 = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false }, F05 = { dt: 0.05, simRate: 1, serial: 0, epoch: 1, cut: false };
let serial = 0;
function stepInt(r: Rig, long: boolean, simRate: number, epoch: number, cut: boolean): void {
  const fr = long ? F05 : F60;
  fr.simRate = simRate; fr.serial = ++serial; fr.epoch = epoch; fr.cut = cut;
  updateDynamics(r.d, fr, r.env);
}
function step(r: Rig, dt = 1 / 60, simRate = 1, opts?: { epoch?: number; cut?: boolean }): number {
  return stepRaw(r, dt, simRate, opts?.epoch ?? 1, opts?.cut ?? false);
}
const node = (r: Rig, i: number) => { const q = i * NODE_STRIDE, p = r.d.banks.current; return [p[q], p[q + 1], p[q + 2], p[q + 3]]; };
const allFinite = (a: Float32Array) => { for (let k = 0; k < a.length; k++) if (!Number.isFinite(a[k])) return false; return true; };

const ROD_IMP = new Float32Array([0, 0, 1.5, 0.2, 0, 0]);

// Scripted run shared by the determinism test and the allocation probe: fruit releases, shakes, drags, rate changes
// through the fade and the suppression band, and epoch changes. Allocation-free once warm.
function script(r: Rig, f: number): void {
  if (f % 20 === 0) {
    // Written straight into the row: a call with computed numbers would allocate in the harness itself.
    const o = r.q.dropCount++ * FRUIT_ROW, d = r.q.drops;
    d[o] = (f % 7 < 3 ? 6.5 : 1) + (f % 5) * 0.1; d[o + 1] = 7 + (f % 3); d[o + 2] = 2 + (f % 4) * 0.2; d[o + 3] = 0.015 + (f % 3) * 0.005;
    d[o + 4] = 0.5; d[o + 5] = 0; d[o + 6] = -0.3; d[o + 7] = f & 0xffff;
  }
  if (f % 7 === 0) rodImpulseAt(r.d.rods, f % 8, 4, ROD_IMP, 0);
  if (f % 11 === 0) rodImpulseAt(r.d.rods, 8 + (f % 8), 4, ROD_IMP, 3);
  const phase = f % 900;
  const rate = phase < 600 ? 1 : phase < 700 ? 120 : phase < 760 ? 240 : 4;
  stepInt(r, f % 13 === 0, rate, 1 + ((f / 2500) | 0), f % 3000 === 2999);
}

// ---------------------------------------------------------------------------
// Allocation probe (child process)
// ---------------------------------------------------------------------------
const newSpace = () => { const s = v8.getHeapSpaceStatistics(); for (let i = 0; i < s.length; i++) if (s[i].space_name === 'new_space') return s[i].space_used_size; return -1; };
function runScript(r: Rig, from: number, to: number): void { for (let f = from; f < to; f++) script(r, f); }

// The probe's frames, all synchronous inside ordinary functions: top-level module code that awaits is compiled
// differently and would charge its own boxing to the dynamics.
function probeFrames(collect: () => void, packed: boolean): { growth: number; t0: number; t1: number; r: Rig } {
  const r = rig(packed);
  stage(r);
  runScript(r, 0, 3000);
  // Tier-up: cuts, releases, splashes, settles and flushes are rare in the script, and code V8 has not compiled boxes
  // every number it touches. Warm (a) full release -> splash -> settle waves (no cuts interrupting settleTime) and
  // (b) cuts, epoch changes and suppression flushes so every branch reaches TurboFan before the measured 10,000 frames
  // (the measured frames still contain all of them).
  for (let f = 0; f < 3600; f++) {
    if (f % 30 === 0) {
      for (let k = 0; k < 56; k++) {
        const o = r.q.dropCount++ * FRUIT_ROW, d = r.q.drops;
        d[o] = k < 36 ? 5.2 + (k % 3) : 1.0 + (k % 3) * 0.2; d[o + 1] = 0.36; d[o + 2] = 2 + (k % 8) * 0.1; d[o + 3] = 0.02;
        d[o + 4] = 0; d[o + 5] = -4; d[o + 6] = 0; d[o + 7] = 50000 + ((f * 64 + k) % 9000);
      }
    }
    stepInt(r, false, 1, 1000, false);
  }
  for (let f = 0; f < 1500; f++) {
    for (let k = 0; k < 6; k++) {
      const o = r.q.dropCount++ * FRUIT_ROW, d = r.q.drops;
      d[o] = 5.2 + (k % 3); d[o + 1] = 1.5; d[o + 2] = 2 + k * 0.1; d[o + 3] = 0.02;
      d[o + 4] = 0; d[o + 5] = -2; d[o + 6] = 0; d[o + 7] = 50000 + ((f * 6 + k) % 9000);
    }
    stepInt(r, false, f % 5 === 2 ? 400 : 1, 1100 + ((f / 10) | 0), f % 5 === 4);
  }
  for (let f = 0; f < 600; f++) stepInt(r, false, 1, 99, false);
  for (let w = 0; w < 6; w++) runScript(r, 3000 + w * 2000, 5000 + w * 2000);
  // Warm the probe's own measurement helpers so their first-call compilation is not charged to the dynamics.
  for (let i = 0; i < 20; i++) { newSpace(); performance.now(); }
  // Two collections (the first can leave the new space half-promoted), then what reading the statistics costs by
  // itself, so it is not charged to the dynamics. Same method as tests/helpers/alloc-probe.ts.
  collect(); collect();
  const probe0 = newSpace(), probe1 = newSpace(), overhead = probe1 - probe0;
  const before = newSpace(), t0 = performance.now();
  runScript(r, 15000, 25000);
  const t1 = performance.now();
  return { growth: newSpace() - before - overhead, t0, t1, r };
}

if (process.env.XPBD_ALLOC_PROBE === '1' || process.env.XPBD_ALLOC_PROBE === 'scalar') {
  const packed = process.env.XPBD_ALLOC_PROBE !== 'scalar';
  const collect = (globalThis as { gc?: () => void }).gc;
  if (!collect) throw new Error('the probe needs --expose-gc');
  const at: number[] = [];
  const obs = new PerformanceObserver(list => { for (const e of list.getEntries()) at.push(e.startTime); });
  obs.observe({ entryTypes: ['gc'] });
  const { growth, t0, t1, r } = probeFrames(collect, packed);
  await new Promise(res => setTimeout(res, 50)); // gc entries are delivered on a later turn
  obs.disconnect();
  const gc = at.filter(t => t >= t0 && t <= t1).length;
  process.stdout.write(JSON.stringify({ mode: packed ? 'packed' : 'scalar', frames: 10000, gc, growth, settled: r.q.settledTotal, inFlight: fruitInFlight(r.d.fruit) }) + '\n');
} else {

test('banks: fixed layout (32×8 vines, 16×5 rods, 64 fruit) in 1,600-float slot-major banks', () => {
  const r = rig();
  assert.deepEqual(XPBD, { vines: { slot0: 0, slots: 32, nodes: 8, node0: 0 }, rods: { slot0: 32, slots: 16, nodes: 5, node0: 256 }, fruit: { slot0: 48, slots: 64, nodes: 1, node0: 336 } });
  assert.equal(NODE_COUNT, 400); assert.equal(SLOT_COUNT, 112);
  assert.equal(r.d.banks.current.length, 1600); assert.equal(r.d.banks.previous.length, 1600); assert.equal(r.d.banks.active.length, 112);
  assert.ok(r.d.banks.current instanceof Float32Array && r.d.banks.active instanceof Uint8Array);
  assert.deepEqual([slotNode0(0), slotNode0(31), slotNode0(32), slotNode0(47), slotNode0(48), slotNode0(111)], [0, 248, 256, 331, 336, 399]);
  assert.deepEqual([slotNodes(5), slotNodes(40), slotNodes(100)], [8, 5, 1]);
});

test('clock: 120 Hz substeps, at most 2 a frame, real time never multiplied by the simulation rate', () => {
  for (const [dt, want] of [[1 / 60, 2], [1 / 120, 1], [0.05, 2], [0.033, 2], [1, 2]] as const) {
    const c = createClock();
    for (let f = 0; f < 50; f++) { assert.equal(advanceClock(c, dt, 1), want, `dt ${dt}`); assert.ok(c.time[CLOCK.acc] < SUBSTEP, `remainder ${c.time[CLOCK.acc]}`); }
  }
  // 144 Hz: 0 or 1 a frame, 120 a second.
  const c = createClock();
  let total = 0;
  for (let f = 0; f < 144; f++) { const n = advanceClock(c, 1 / 144, 1); assert.ok(n === 0 || n === 1); total += n; }
  assert.ok(Math.abs(total - 120) <= 1, `${total} substeps in one second at 144 Hz`);
  // 4 ms frames: 1 substep about every other frame.
  const c4 = createClock();
  let t4 = 0;
  for (let f = 0; f < 250; f++) t4 += advanceClock(c4, 0.004, 1);
  assert.ok(Math.abs(t4 - 120) <= 1, `${t4} substeps in one second of 4 ms frames`);
  // The rate does not change the count (time is not scaled), up to the suppression threshold.
  for (const rate of [1, 4, 20, 60, 120, 180]) { const k = createClock(); assert.equal(advanceClock(k, 1 / 60, rate), 2, `rate ${rate}`); }
});

test('GD-4: above 180× nothing steps, events clear, and the return does not burst', () => {
  const r = rig();
  stage(r);
  for (let f = 0; f < 120; f++) step(r);
  const frozen = Float32Array.from(r.d.banks.current);
  rodImpulse(r.d.rods, 0, 4, 0, 0, 3);
  r.q.drop(7, 6.5, 6, 2);
  for (let f = 0; f < 90; f++) {
    assert.equal(step(r, f % 2 ? 0.05 : 1 / 60, 181 + f), 0);
    assert.equal(r.d.clock.time[CLOCK.acc], 0, 'accumulator empty while suppressed');
    assert.equal(r.d.fruit.waterCount, 0);
    assert.equal(r.d.rods.impulseCount, 0, 'pending impulses cleared');
    assert.deepEqual(r.d.banks.previous, r.d.banks.current);
  }
  assert.deepEqual(r.d.banks.current, frozen, 'no node moved while suppressed');
  // Back at 1×: the first frame takes exactly what a fresh clock would, never more than 2.
  const fresh = createClock();
  for (let f = 0; f < 30; f++) {
    const dt = f === 0 ? 1 / 60 : 0.05;
    const n = step(r, dt, 1);
    assert.equal(n, advanceClock(fresh, dt, 1));
    assert.ok(n <= MAX_SUBSTEPS);
  }
  // Impulse fade between 60× and 180×.
  assert.equal(impulseScale(1), 1); assert.equal(impulseScale(60), 1); assert.equal(impulseScale(120), 0.5); assert.equal(impulseScale(180), 0); assert.equal(impulseScale(1000), 0);
  assert.ok(Math.abs(impulseScale(90) - 0.84375) < 1e-12);
  const tip = rodNode0(3) + 4;
  r.d.core.vel.fill(0);
  rodImpulse(r.d.rods, 3, 4, 0, 0, 2);
  r.d.core.scratch[S.gain] = impulseScale(120);
  flushRodImpulses(r.d.core, r.d.rods);
  assert.ok(Math.abs(r.d.core.vel[tip * 3 + 2] - 0.5 * 2 * r.d.core.invMass[tip]) < 1e-5, 'an impulse at 120× lands at half strength');
});

test('GD-1: link lengths within 1%, no NaN and bounded energy at dt 0.004, 0.0167, 0.033 and 0.05 s', () => {
  for (const dt of [0.004, 1 / 60, 0.033, 0.05]) {
    const r = rig();
    stage(r);
    let worstVine = 0, worstRod = 0, eMax = 0, eLate = 0;
    const frames = Math.round(12 / dt);
    for (let f = 0; f < frames; f++) {
      if (f % Math.round(0.5 / dt) === 0) { for (let i = 0; i < 16; i++) rodImpulse(r.d.rods, i, 4, 1, 0.5, 1.5); }
      step(r, dt, 1);
      if (f * dt > 2) { worstVine = Math.max(worstVine, vineStretch(r.d.core, r.d.vines)); worstRod = Math.max(worstRod, rodStretch(r.d.core)); }
      const e = kineticEnergy(r.d.core, 0, 336);
      eMax = Math.max(eMax, e);
      if (f * dt > 8) eLate = Math.max(eLate, e);
    }
    assert.ok(allFinite(r.d.banks.current) && allFinite(r.d.core.vel), `NaN at dt ${dt}`);
    assert.ok(worstVine <= 0.01, `vine stretch ${(worstVine * 100).toFixed(3)}% at dt ${dt}`);
    assert.ok(worstRod <= 0.01, `rod stretch ${(worstRod * 100).toFixed(3)}% at dt ${dt}`);
    assert.ok(eMax < 200, `kinetic energy peaked at ${eMax.toFixed(1)} J at dt ${dt}`);
    assert.ok(eLate <= eMax, `energy grew late in the run at dt ${dt}`);
  }
});

test('bend: SI stiffness sets the sag (Euler–Bernoulli within 25%), and a bent rod recovers', () => {
  // Horizontal clamped cantilever, 1 m, r = 2 cm, uniform load: δ = wL⁴ / 8EI.
  const sag = (E: number) => {
    const r = rig();
    setRod(r.d.core, r.d.rods, 0, 0, 3, 0, 1, 0, 0, 1, 0.02, true, E);
    r.d.core.iterations = 24;
    for (let f = 0; f < 900; f++) step(r);
    return 3 - node(r, rodNode0(0) + 4)[1];
  };
  // The rod tapers to half its base radius; compare against the mid radius the solver uses, and lumped node loads.
  const E = 4e8, rm = 0.02 * 0.75, EI = E * Math.PI * rm ** 4 / 4, w = 650 * Math.PI * (0.02 * 0.75) ** 2 * 9.81;
  const theory = w / (8 * EI);
  const got = sag(E);
  assert.ok(Math.abs(got - theory) / theory < 0.25, `tip sag ${(got * 1000).toFixed(2)} mm, beam theory ${(theory * 1000).toFixed(2)} mm`);
  assert.ok(sag(4e9) < got / 5, 'ten times the modulus sags far less');
  // Recovery: no gravity, tip pulled 10 cm aside and released.
  const r = rig();
  r.d.core.gravity = 0;
  setRod(r.d.core, r.d.rods, 0, 0, 3, 0, 1, 0, 0, 1, 0.02, true, 4e8);
  step(r);
  for (let k = 1; k < 5; k++) r.d.banks.current[(rodNode0(0) + k) * NODE_STRIDE + 2] += 0.1 * (k / 4) ** 2;
  for (let f = 0; f < 600; f++) step(r);
  const tip = node(r, rodNode0(0) + 4);
  assert.ok(Math.abs(tip[2]) < 0.005 && Math.abs(tip[1] - 3) < 0.005, `tip at z ${tip[2].toFixed(4)}, y ${tip[1].toFixed(4)} after release`);
  assert.ok(Math.abs(tip[0] - 1) < 0.005);
});

test('collision: nodes rest on solidY along the contact normal and stay out of trunk capsules', () => {
  // A dragged branch on a 0.3 slope: every node's signed distance to the plane is at least its radius.
  const r = rig();
  r.g.slope = 0.3;
  setRod(r.d.core, r.d.rods, 0, 0, 0.5, 0, 1, 0, 0, 1.5, 0.03, false);
  for (let f = 0; f < 600; f++) {
    step(r);
    for (let i = 1; i < 5; i++) {
      const [x, y, , rad] = node(r, rodNode0(0) + i);
      assert.ok((y - 0.3 * x) / Math.sqrt(1.09) >= rad - 1e-3, `node ${i} went into the slope at frame ${f}`);
    }
  }
  // Held at the base 0.5 m up, the stiff branch leans on the slope at its tip.
  for (const i of [4]) {
    const [x, y, , rad] = node(r, rodNode0(0) + i);
    const dist = (y - 0.3 * x) / Math.sqrt(1.09);
    assert.ok(dist < rad + 2e-3, `node ${i} rests on the slope (${((dist - rad) * 1000).toFixed(2)} mm above)`);
  }
  // A bough rising under a hanging vine lifts it and the vine drapes over it: no link ever passes through the bough
  // (link capsule against trunk capsule, not just the nodes), and at rest the vine lies on it.
  const t = rig();
  t.q.vine(0, 1, -1, 3, 0, 0.012, 1, 3, 0, 3.5);  // unobstructed, its lowest nodes hang at y 1.74
  addTrunk(t, 0, 1.0, -2, 0, 1.0, 2, 0.2);        // horizontal bough along z, starting below the vine
  const linkGap = (n: number) => {
    // Distance from the bough axis (x = 0, y = by) to segment n..n+1 in the xy plane, minus radii.
    const [x0, y0, , r0] = node(t, n), [x1, y1, , r1] = node(t, n + 1), by = t.env.trunks.data[1];
    const ex = x1 - x0, ey = y1 - y0, l2 = ex * ex + ey * ey;
    let s = l2 > 0 ? ((0 - x0) * ex + (by - y0) * ey) / l2 : 0;
    s = Math.max(0, Math.min(1, s));
    return Math.hypot(x0 + s * ex, y0 + s * ey - by) - 0.2 - 0.5 * (r0 + r1);
  };
  let worst = Infinity, last = Infinity;
  for (let f = 0; f < 900; f++) {
    const y = Math.min(2.3, 1.0 + f * 0.004);   // rises 0.24 m/s to 2.3 m, above the vine's natural low point
    t.env.trunks.data[1] = y; t.env.trunks.data[4] = y;
    step(t);
    last = Infinity;
    for (let n = 0; n < 7; n++) { const g = linkGap(n); worst = Math.min(worst, g); last = Math.min(last, g); }
  }
  assert.ok(worst >= -0.01, `a vine link went ${(-worst * 1000).toFixed(2)} mm into the bough`);
  assert.ok(last < 2e-3, `the vine lies on the bough at rest (closest link ${(last * 1000).toFixed(2)} mm away)`);
  const mid = node(t, 3);
  assert.ok(mid[1] > 2.3, `the vine is draped over the bough (node 3 at y ${mid[1].toFixed(3)})`);
});

test('vines: ends pinned exactly, slots stable by id, state follows a moved id, reuse sets previous = current', () => {
  const r = rig();
  stage(r);
  for (let f = 0; f < 240; f++) step(r);
  const p = r.d.banks.current;
  for (let s = 0; s < 32; s++) {
    const o = s * VINE_ROW, a = node(r, 8 * s), b = node(r, 8 * s + 7), e = r.q.ends;
    assert.deepEqual([a[0], a[1], a[2]], [e[o], e[o + 1], e[o + 2]].map(Math.fround));
    assert.deepEqual([b[0], b[1], b[2]], [e[o + 4], e[o + 5], e[o + 6]].map(Math.fround));
    assert.equal(a[3], Math.fround(e[o + 3]));
  }
  assert.equal(r.d.vines.occupied, 32);
  const placed = r.d.vines.placed;
  // Same ids for many frames: nothing is re-placed.
  for (let f = 0; f < 60; f++) step(r);
  assert.equal(r.d.vines.placed, placed);
  // Kick vine 3 so it is in motion, then move it to slot 30 and reuse slot 3 with a new id, same frame.
  for (let n = 1; n < 7; n++) r.d.core.vel[(24 + n) * 3 + 2] = 1.5;
  step(r);
  const was3 = Float32Array.from(p.subarray(24 * 4, 32 * 4));
  const e3 = Array.from(r.q.ends.subarray(3 * VINE_ROW, 4 * VINE_ROW));
  r.q.vine(30, 103, e3[0], e3[1], e3[2], e3[3], e3[4], e3[5], e3[6], e3[7]);
  r.q.vine(3, 999, -9.6, 6.5, 0, 0.012, -8.4, 6, 1, 2.5);
  step(r);
  assert.equal(r.d.vines.migrated, 1);
  assert.equal(r.d.vines.placed, placed + 1, 'slot 30 lost its old id, slot 3 is new: only slot 3 is placed');
  assert.deepEqual(r.d.banks.previous.subarray(240 * 4, 248 * 4), was3, 'the moved vine keeps last frame as its previous');
  let moved = 0;
  for (let k = 241 * 4; k < 247 * 4; k++) moved = Math.max(moved, Math.abs(r.d.banks.previous[k] - p[k]));
  assert.ok(moved > 1e-4, 'and keeps swinging');
  assert.deepEqual(r.d.banks.previous.subarray(24 * 4, 32 * 4), p.subarray(24 * 4, 32 * 4), 'the reused slot draws with zero motion');
  // A freed slot is inactive and zero.
  r.q.free(5);
  step(r);
  assert.equal(r.d.banks.active[5], 0);
  assert.ok(p.subarray(40 * 4, 48 * 4).every(v => v === 0));
  assert.equal(r.d.vines.occupied, 31);
});

test('GD-3: previous is exactly last frame\'s current; a cut makes them equal', () => {
  const r = rig();
  stage(r);
  for (let f = 0; f < 400; f++) {
    script(r, f);
    const last = Float32Array.from(r.d.banks.current);
    const fresh = Uint8Array.from(r.d.banks.active);
    step(r);
    // Slots that were already live and not re-placed this frame carry last frame's current.
    for (let s = 0; s < 48; s++) if (fresh[s] && r.d.banks.active[s]) {
      const a = slotNode0(s) * 4, e = a + slotNodes(s) * 4;
      assert.deepEqual(r.d.banks.previous.subarray(a, e), last.subarray(a, e));
    }
  }
  step(r, 1 / 60, 1, { cut: true });
  assert.deepEqual(r.d.banks.previous, r.d.banks.current);
  assert.equal(fruitInFlight(r.d.fruit), 0, 'a cut invalidates every fruit token');
});

test('fruit: one water row on a downward crossing, one fruitSettled on the bed (solidY, not the pose floor)', () => {
  const r = rig();
  r.q.drop(42, 6.5, 3, 0, 0.02, 0, 0, 0);
  let rows = 0, row: number[] = [];
  for (let f = 0; f < 600; f++) {
    step(r);
    if (r.d.fruit.waterCount) { rows += r.d.fruit.waterCount; row = Array.from(r.d.fruit.water.subarray(0, WATER_ROW)); }
  }
  assert.equal(rows, 1, 'exactly one water impulse');
  assert.equal(row[7], WATER_KIND_FRUIT);
  assert.ok(Math.abs(row[0] - 6.5) < 1e-3 && Math.abs(row[1]) < 1e-3, 'at the fruit');
  assert.equal(row[3], Math.fround(0.32), 'at the surface');
  assert.ok(row[6] <= -0.008 && row[6] >= Math.fround(-0.045), `displacement ${row[6]}`);
  assert.ok(row[2] >= 0.18 && row[2] <= 0.32);
  assert.equal(r.q.settledCount[42], 1, 'settled once');
  assert.equal(r.q.lastSettle[0], 42);
  assert.ok(Math.abs(r.q.lastSettle[2] - 0.02) < 2e-3, `rests on the bed at y ${r.q.lastSettle[2]}, not on the 0.32 m pose floor`);
  for (let f = 0; f < 300; f++) step(r);
  assert.equal(r.q.settledCount[42], 1, 'never twice');
  assert.equal(r.d.fruit.stats.settled, 1);
  // A bouncing fruit on dry ground, thrown sideways: also settles once, on the ground.
  r.q.drop(43, 0, 4, 0, 0.03, 1.5, 2, 0);
  for (let f = 0; f < 900; f++) step(r);
  assert.equal(r.q.settledCount[43], 1);
  assert.ok(Math.abs(r.q.lastSettle[2] - 0.03) < 2e-3);
  assert.equal(r.d.fruit.stats.issued, 2);
});

test('fruit tokens: epoch change and cut invalidate without a call; bad, duplicate and overflow rows are counted', () => {
  const r = rig();
  r.q.drop(1, 0, 20, 0); r.q.drop(2, 1, 20, 0);
  for (let f = 0; f < 10; f++) step(r, 1 / 60, 1, { epoch: 1 });
  assert.equal(fruitInFlight(r.d.fruit), 2);
  step(r, 1 / 60, 1, { epoch: 2 });
  assert.equal(fruitInFlight(r.d.fruit), 0);
  assert.equal(r.d.fruit.stats.invalidated, 2);
  for (let f = 0; f < 600; f++) step(r, 1 / 60, 1, { epoch: 2 });
  assert.equal(r.q.settledTotal, 0, 'invalidated fruit never settles');
  // The id is free again in the new epoch.
  r.q.drop(1, 0, 2, 0);
  for (let f = 0; f < 600; f++) step(r, 1 / 60, 1, { epoch: 2 });
  assert.equal(r.q.settledCount[1], 1);
  // Cut.
  r.q.drop(3, 0, 20, 0);
  step(r, 1 / 60, 1, { epoch: 2 });
  step(r, 1 / 60, 1, { epoch: 2, cut: true });
  assert.equal(fruitInFlight(r.d.fruit), 0);
  // Bad ids, a duplicate, and one over capacity.
  r.q.drop(1.5, 0, 9, 0); r.q.drop(-1, 0, 9, 0); r.q.drop(16_777_216, 0, 9, 0);
  step(r, 1 / 60, 1, { epoch: 2 });
  assert.equal(r.d.fruit.stats.rejected, 3);
  for (let k = 0; k < 64; k++) r.q.drop(1000 + k, k * 0.5 - 16, 30, 3);
  step(r, 1 / 60, 1, { epoch: 2 });
  r.q.drop(1000, 0, 30, 3); r.q.drop(2000, 4, 30, 3);
  const before = r.q.settledTotal;
  step(r, 1 / 60, 1, { epoch: 2 });
  assert.equal(r.d.fruit.stats.duplicate, 1);
  assert.equal(r.d.fruit.stats.overflow, 1);
  assert.equal(r.q.settledTotal - before, 1, 'overflow stays static: settled at its release point at once');
  assert.deepEqual(Array.from(r.q.lastSettle), [2000, 4, 30, 3]);
  assert.equal(fruitInFlight(r.d.fruit), 64);
});

test('fruit under suppression: flying fruit and new releases settle at once on the ground, once each', () => {
  const r = rig();
  r.q.drop(10, 0, 20, 0, 0.02); r.q.drop(11, 6.5, 20, 0, 0.02);
  for (let f = 0; f < 10; f++) step(r);
  r.q.drop(12, 2, 15, 1, 0.025);
  step(r, 1 / 60, 500);
  assert.equal(fruitInFlight(r.d.fruit), 0);
  for (const id of [10, 11, 12]) assert.equal(r.q.settledCount[id], 1, `fruit ${id}`);
  // Releases resolve before fruit in flight, so the last call is fruit 11, over the stream: on its bed (solidY 0).
  assert.equal(r.q.lastSettle[0], 11);
  assert.ok(Math.abs(r.q.lastSettle[2] - 0.02) < 1e-6, 'on the ground below it');
  assert.equal(r.d.fruit.waterCount, 0, 'no water rows while suppressed');
  for (let f = 0; f < 120; f++) step(r);
  assert.equal(r.q.settledTotal, 3);
});

test('determinism: the same script gives bit-identical banks and the same settle log', () => {
  const run = () => {
    const r = rig();
    stage(r);
    for (let f = 0; f < 2000; f++) script(r, f);
    return { cur: Buffer.from(r.d.banks.current.buffer).toString('base64'), prev: Buffer.from(r.d.banks.previous.buffer).toString('base64'), settled: r.q.settledTotal, last: Array.from(r.q.lastSettle) };
  };
  const a = run(), b = run();
  assert.equal(a.cur, b.cur); assert.equal(a.prev, b.prev); assert.equal(a.settled, b.settled); assert.deepEqual(a.last, b.last);
  assert.ok(a.settled > 50, `${a.settled} fruit settled in the script`);
});

test('fruit lost > 12 s: reconciles onto clamped ground and fires fruitSettled once; ID bounds check 0..16,777,215', () => {
  assert.equal(isValidFruitId(0), true);
  assert.equal(isValidFruitId(FRUIT_ID_MAX), true);
  assert.equal(isValidFruitId(FRUIT_ID_MAX + 1), false);
  assert.equal(isValidFruitId(-1), false);
  const r = rig();
  r.q.drop(77, 1, 1000, 1, 0.025);
  for (let f = 0; f < Math.ceil((FRUIT.maxFlight + 0.5) * 60); f++) step(r);
  assert.equal(fruitInFlight(r.d.fruit), 0);
  assert.equal(r.d.fruit.stats.lost, 1);
  assert.equal(r.q.settledCount[77], 1, 'lost fruit reconciles and notifies fruitSettled once');
  assert.ok(Math.abs(r.q.lastSettle[2] - 0.025) < 1e-4, `clamped onto solidY + r (${r.q.lastSettle[2]})`);
});

test('rodImpulse / rodImpulseAt: rejects out-of-range rod, non-integral node, short span and nonfinite float32 without touching fruit bank', () => {
  const r = rig();
  setRod(r.d.core, r.d.rods, 0, 0, 2, 0, 1, 0, 0, 1.2, 0.025, true);
  // Activate fruit 0 with unit inverse mass and zero velocity (neighbor bank: slot 48, node 336).
  const fNode = XPBD.fruit.node0;
  r.d.banks.active[XPBD.fruit.slot0] = 1;
  r.d.core.invMass[fNode] = 1;
  r.d.core.vel[fNode * 3] = 0; r.d.core.vel[fNode * 3 + 1] = 0; r.d.core.vel[fNode * 3 + 2] = 0;
  r.d.core.scratch[S.gain] = 1;

  // Out-of-range rod index 16 would previously map to fruit slot 48 / node 336!
  assert.equal(rodImpulseAt(r.d.rods, 16, 0, new Float32Array([1, 2, 3]), 0), false);
  assert.equal(rodImpulse(r.d.rods, 16, 0, 1, 2, 3), false);
  assert.equal(rodImpulse(r.d.rods, -1, 0, 1, 2, 3), false);
  assert.equal(rodImpulse(r.d.rods, 1.5, 0, 1, 2, 3), false);
  assert.equal(rodImpulse(r.d.rods, NaN, 0, 1, 2, 3), false);
  assert.equal(r.d.rods.impulseCount, 0);
  flushRodImpulses(r.d.core, r.d.rods);
  assert.deepEqual(Array.from(r.d.core.vel.subarray(fNode * 3, fNode * 3 + 3)), [0, 0, 0], 'fruit 0 velocity untouched');

  // Bad node indices, short spans, bad offsets, NaN, Infinity, and float32-overflowing doubles all rejected.
  assert.equal(rodImpulseAt(r.d.rods, 0, 0, new Float32Array([1, 2]), 0), false);
  assert.equal(rodImpulseAt(r.d.rods, 0, 0, new Float32Array([1, 2, 3]), 1), false);
  assert.equal(rodImpulseAt(r.d.rods, 0, 0, new Float32Array([1, 2, 3]), -1), false);
  assert.equal(rodImpulseAt(r.d.rods, 0, 0, new Float32Array([1, 2, 3]), 0.5), false);
  assert.equal(rodImpulseAt(r.d.rods, 0, 0, new Float32Array([NaN, 0, 0]), 0), false);
  assert.equal(rodImpulseAt(r.d.rods, 0, 0, new Float32Array([Infinity, 0, 0]), 0), false);
  assert.equal(rodImpulseAt(r.d.rods, 0, 0, new Float64Array([1e40, 0, 0]), 0), false);
  assert.equal(rodImpulse(r.d.rods, 0, -1, 1, 0, 0), false);
  assert.equal(rodImpulse(r.d.rods, 0, 1.5, 1, 0, 0), false);
  assert.equal(rodImpulse(r.d.rods, 0, NaN, 1, 0, 0), false);
  assert.equal(rodImpulse(r.d.rods, 0, 4, NaN, 0, 0), false);
  assert.equal(rodImpulse(r.d.rods, 0, 4, Infinity, 0, 0), false);
  assert.equal(rodImpulse(r.d.rods, 0, 4, 1e40, 0, 0), false);
  assert.equal(r.d.rods.impulseCount, 0);
  step(r);
  assert.ok(allFinite(r.d.banks.current) && allFinite(r.d.core.vel), 'no nonfinite bank components after rejected impulses');

  // Valid positive integer node > 4 clamps to tip node 4.
  r.d.core.vel.fill(0);
  assert.equal(rodImpulseAt(r.d.rods, 0, 9, new Float32Array([0, 0, 2]), 0), true);
  r.d.core.scratch[S.gain] = 1;
  flushRodImpulses(r.d.core, r.d.rods);
  const tip = rodNode0(0) + 4;
  assert.ok(r.d.core.vel[tip * 3 + 2] > 0, 'valid node > 4 clamps to tip node 4');
});

test('malformed ContactSurface: rejects nonfinite solidY, nonfinite normals, zero-length normals and malformed waterY while keeping genuine dry waterY = -Infinity', () => {
  const cases: Array<{ name: string; mutate: (out: ContactSurface) => void }> = [
    { name: 'nx=NaN', mutate: out => { out.solidY = 0; out.nx = NaN; out.ny = 1; out.nz = 0; out.waterY = -Infinity; } },
    { name: 'solidY=+Infinity', mutate: out => { out.solidY = Infinity; out.nx = 0; out.ny = 1; out.nz = 0; out.waterY = -Infinity; } },
    { name: 'solidY=NaN', mutate: out => { out.solidY = NaN; out.nx = 0; out.ny = 1; out.nz = 0; out.waterY = -Infinity; } },
    { name: 'zero-normal', mutate: out => { out.solidY = 0; out.nx = 0; out.ny = 0; out.nz = 0; out.waterY = -Infinity; } },
    { name: 'tiny-normal', mutate: out => { out.solidY = 0; out.nx = 0; out.ny = 1e-8; out.nz = 0; out.waterY = -Infinity; } },
    { name: 'waterY=NaN', mutate: out => { out.solidY = 1.25; out.nx = 0; out.ny = 2; out.nz = 0; out.waterY = NaN; } },
    { name: 'waterY=+Infinity', mutate: out => { out.solidY = 1.25; out.nx = 0; out.ny = 2; out.nz = 0; out.waterY = Infinity; } },
    { name: 'waterY=f32-overflow', mutate: out => { out.solidY = 1.25; out.nx = 0; out.ny = 2; out.nz = 0; out.waterY = 1e40; } },
  ];
  for (const tc of cases) {
    const d = createDynamics(), q = new Queries(), trunks = createTrunkCapsules();
    q.vine(0, 1, 0, 5, 0, 0.012, 1, 5, 0, 2.5);
    setRod(d.core, d.rods, 0, 0, 1, 0, 1, 0, 0, 1.2, 0.025, true);
    q.drop(1, 0, 2, 0, 0.02);
    const badGround: GroundQueries = {
      contactSurface(_x, _z, out) { tc.mutate(out); out.y = out.solidY; out.kind = 0; out.objectId = -1; return true; },
      contactSurfaceAt(_q, _o, out) { tc.mutate(out); out.y = out.solidY; out.kind = 0; out.objectId = -1; return true; },
    };
    const fr = { dt: 1 / 60, simRate: 1, serial: 0, epoch: 1, cut: false };
    for (let f = 0; f < 10; f++) { fr.serial = f + 1; updateDynamics(d, fr, { ground: badGround, queries: q, trunks }); }
    assert.ok(allFinite(d.banks.current) && allFinite(d.core.vel), `${tc.name} must never poison banks`);
  }

  // R2 waterY rejection boundary: NaN, +Infinity and float32-overflow waterY must be rejected outright
  // in cacheContact, placeVine, flushFruit (suppression) and reconcileLost (12 s recovery), while genuine
  // dry waterY = -Infinity (with non-unit upward normal [0, 2, 0]) is accepted and normalized.
  const surf: ContactSurface = { y: 1.25, nx: 0, ny: 2, nz: 0, kind: 0, objectId: -1, waterY: -Infinity, solidY: 1.25 };
  const contactBuf = new Float32Array(8);
  assert.equal(cacheContact(contactBuf, 0, 0, 0, surf), true, 'genuine dry waterY=-Infinity accepted');
  assert.equal(contactBuf[0], 1);
  assert.equal(contactBuf[5], 1, 'non-unit normal [0,2,0] normalized to [0,1,0]');
  assert.equal(contactBuf[7], -Infinity, 'dry sentinel preserved');

  for (const badWater of [NaN, Infinity, 1e40, -1e40]) {
    surf.waterY = badWater;
    contactBuf.fill(99);
    assert.equal(cacheContact(contactBuf, 0, 0, 0, surf), false, `cacheContact rejects waterY=${badWater}`);
    assert.equal(contactBuf[0], 0, `valid bit cleared for waterY=${badWater}`);

    const makeGround = (solidY: number): GroundQueries => ({
      contactSurface(_x, _z, out) {
        out.solidY = solidY; out.y = solidY; out.nx = 0; out.ny = 2; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = badWater;
        return true;
      },
      contactSurfaceAt(_q, _o, out) {
        out.solidY = solidY; out.y = solidY; out.nx = 0; out.ny = 2; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = badWater;
        return true;
      },
    });

    // 1. Suppression flush: must NOT consume malformed solidY=1.25 + r; keeps release Y=5.0.
    const dFlush = createDynamics(), qFlush = new Queries(), tFlush = createTrunkCapsules();
    qFlush.drop(10, 0, 5, 0, 0.02);
    updateDynamics(dFlush, { dt: 1 / 60, simRate: 400, serial: 1, epoch: 1, cut: false }, { ground: makeGround(1.25), queries: qFlush, trunks: tFlush });
    assert.equal(qFlush.settledTotal, 1);
    assert.ok(Math.abs(qFlush.lastSettle[2] - 5) < 1e-4, `flushFruit rejected waterY=${badWater} (got y=${qFlush.lastSettle[2]})`);

    // 2. Timed lost-fruit recovery (> 12 s): must NOT settle on malformed solidY=1.25 + r; clamps by maxLostDrop (100 - 50 = 50).
    const dLost = createDynamics(), qLost = new Queries(), tLost = createTrunkCapsules();
    qLost.drop(20, 0, 100, 0, 0.02);
    for (let f = 0; f < 900; f++) {
      updateDynamics(dLost, { dt: 1 / 60, simRate: 1, serial: f + 1, epoch: 1, cut: false }, { ground: makeGround(1.25), queries: qLost, trunks: tLost });
    }
    assert.equal(qLost.settledTotal, 1);
    assert.ok(Math.abs(qLost.lastSettle[2] - (100 - FRUIT.maxLostDrop)) < 1e-3, `reconcileLost rejected waterY=${badWater} (got y=${qLost.lastSettle[2]})`);

    // 3. Initial vine placement: malformed high floor (solidY=10) must NOT lift vine interior nodes hanging below y=2.
    const dVine = createDynamics(), qVine = new Queries(), tVine = createTrunkCapsules();
    qVine.vine(0, 1, 0, 2, 0, 0.015, 2, 2, 0, 2.5);
    updateDynamics(dVine, { dt: 1 / 60, simRate: 1, serial: 1, epoch: 1, cut: true }, { ground: makeGround(10), queries: qVine, trunks: tVine });
    const midY = dVine.banks.current[4 * NODE_STRIDE + 1];
    assert.ok(midY < 3, `placeVine rejected malformed high floor waterY=${badWater} (midY=${midY})`);
  }

  // Control: genuine dry waterY = -Infinity with [0,2,0] DOES apply solidY + r in flushFruit, reconcileLost, and placeVine.
  const dryGround = (solidY: number): GroundQueries => ({
    contactSurface(_x, _z, out) {
      out.solidY = solidY; out.y = solidY; out.nx = 0; out.ny = 2; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity;
      return true;
    },
    contactSurfaceAt(_q, _o, out) {
      out.solidY = solidY; out.y = solidY; out.nx = 0; out.ny = 2; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity;
      return true;
    },
  });
  const dDryFlush = createDynamics(), qDryFlush = new Queries(), tDry = createTrunkCapsules();
  qDryFlush.drop(30, 0, 5, 0, 0.02);
  updateDynamics(dDryFlush, { dt: 1 / 60, simRate: 400, serial: 1, epoch: 1, cut: false }, { ground: dryGround(1.25), queries: qDryFlush, trunks: tDry });
  assert.ok(Math.abs(qDryFlush.lastSettle[2] - 1.27) < 1e-4, `genuine dry flush settled on solidY+r (${qDryFlush.lastSettle[2]})`);

  const dDryVine = createDynamics(), qDryVine = new Queries();
  qDryVine.vine(0, 1, 0, 2, 0, 0.015, 2, 2, 0, 2.5);
  updateDynamics(dDryVine, { dt: 1 / 60, simRate: 1, serial: 1, epoch: 1, cut: true }, { ground: dryGround(10), queries: qDryVine, trunks: tDry });
  assert.ok(dDryVine.banks.current[4 * NODE_STRIDE + 1] >= 10, 'genuine dry high floor lifts initial vine interior node');
});

test('GD-1: 10,000 frames of the full stage allocate nothing (0 GC, < 16 KiB) for both packed and locked scalar callbacks', () => {
  const file = fileURLToPath(import.meta.url);
  for (const mode of ['1', 'scalar'] as const) {
    const res = spawnSync(process.execPath, ['--expose-gc', '--no-concurrent-recompilation', '--import', 'tsx', file], {
      encoding: 'utf8', timeout: 300000, env: { ...process.env, XPBD_ALLOC_PROBE: mode },
    });
    assert.equal(res.status, 0, res.stderr.slice(-2000));
    const p = JSON.parse(res.stdout.trim().split('\n').pop()!) as { mode: string; frames: number; gc: number; growth: number; settled: number };
    assert.equal(p.frames, 10000);
    assert.equal(p.gc, 0, `${p.mode}: ${p.gc} garbage collections in 10,000 frames`);
    assert.ok(p.growth < 16 * 1024, `${p.mode}: new space grew ${p.growth} B`);
    assert.ok(p.settled > 100, `${p.mode}: fruit flowed through the measured frames`);
  }
});

}
