// Kinetic publication (src/render/creatures/kinetic.ts): support loads with GK-20 mass conservation, kinetic rows,
// the packed wake / water / burst records with priority eviction, and GP-1 style zero allocation over 10,000 frames.
//
// The allocation gate runs this same file in a child process (KINETIC_ALLOC_PROBE=1) so the test runner's own
// garbage is not counted; in that mode no test is registered and the probe prints one JSON line.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';
import { PerformanceObserver, performance } from 'node:perf_hooks';
import {
  BURST_COUNT, BURST_KIND, CONTACT, EVENT, MAX_ACTORS, MAX_BURSTS, MAX_LOADS, MAX_WAKES, MAX_WATER, NO_LIMB, RECORD_FLOATS,
  WADE_PERIOD_S, WATER_KIND, beginLoads, beginSnapshot, commitWake, createKineticBank, createRowInput, createSnapshotInput,
  createSupportInput, emitEventBursts,
  emitWakes, emitWater, finishSnapshot, massKg, publishRow, publishSupport, pushBurst, pushWake, pushWater, supportedKg,
  totalSupportedKg, waterDisp, waterRadius, type KineticBank, type KineticState, type RowInput,
} from '../src/render/creatures/kinetic';
import { bodyMass } from '../src/render/creatures/rig';
import { POINT } from '../src/render/env/camera-rules';
import type { KineticSnapshot, SupportLoads } from '../src/render/webgpu/env-bridge-stub';

const PROBE = process.env.KINETIC_ALLOC_PROBE === '1';

/** Deterministic PRNG (mulberry32): no Math.random anywhere in this lane. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const relOf = (age: number, sex: 'male' | 'female') => Math.cbrt(bodyMass(age, sex) / 45);

/** Places an upright animal at (x, y, z): hips, spine, chest, head stacked, hands and feet around the origin. */
function pose(points: Float64Array, x: number, y: number, z: number, size = 1.5) {
  setPoint(points, POINT.hips, x, y + 0.45 * size, z - 0.12 * size); setPoint(points, POINT.spine, x, y + 0.55 * size, z);
  setPoint(points, POINT.chest, x, y + 0.65 * size, z + 0.14 * size); setPoint(points, POINT.head, x, y + 0.8 * size, z + 0.25 * size);
  setPoint(points, POINT.handL, x + 0.15 * size, y + 0.02, z + 0.3 * size); setPoint(points, POINT.handR, x - 0.15 * size, y + 0.02, z + 0.3 * size);
  setPoint(points, POINT.footL, x + 0.1 * size, y + 0.02, z - 0.25 * size); setPoint(points, POINT.footR, x - 0.1 * size, y + 0.02, z - 0.25 * size);
  setPoint(points, POINT.origin, x, y, z);
}
function setPoint(p: Float64Array, o: number, x: number, y: number, z: number) { p[o] = x; p[o + 1] = y; p[o + 2] = z; }
function rowIn(slot: number, id: number, x: number, y: number, z: number, dt = 1 / 60): RowInput {
  const r = createRowInput();
  r.slot = slot; r.id = id; r.size = 1.5; r.relSize = 1; r.dt = dt; r.ageS = 0;
  pose(r.points as Float64Array, x, y, z);
  return r;
}
const FRAME = createSnapshotInput();
/** The reused frame input for beginSnapshot. */
function at(serial: number, focusX = 0, focusZ = 0, focalId = -1, cut = false) {
  FRAME.serial = serial; FRAME.focusX = focusX; FRAME.focusZ = focusZ; FRAME.focalId = focalId; FRAME.cut = cut;
  return FRAME;
}
function allFinite(a: Float32Array) { for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i])) return false; return true; }

// ---------------------------------------------------------------------------------------------------------------
// Allocation probe (child process)

/**
 * The probe's walker i on frame f. Only objects and small integers cross the call: V8 boxes each float passed to a
 * call it does not inline, and the probe must not charge its own garbage to the bank.
 */
function placeProbe(r: RowInput, i: number, f: number) {
  const t = f / 60, x = (i % 13) * 2 + 0.8 * t, z = Math.floor(i / 13) * 2, size = r.size, p = r.points as Float64Array;
  const y = i >= 60 && i < 90 ? 0.25 + 0.12 * Math.sin(6 * t + i) : 0;
  p[POINT.hips] = x; p[POINT.hips + 1] = y + 0.45 * size; p[POINT.hips + 2] = z - 0.12 * size;
  p[POINT.spine] = x; p[POINT.spine + 1] = y + 0.55 * size; p[POINT.spine + 2] = z;
  p[POINT.chest] = x; p[POINT.chest + 1] = y + 0.65 * size; p[POINT.chest + 2] = z + 0.14 * size;
  p[POINT.head] = x; p[POINT.head + 1] = y + 0.8 * size; p[POINT.head + 2] = z + 0.25 * size;
  p[POINT.handL] = x + 0.15 * size; p[POINT.handL + 1] = y + 0.02; p[POINT.handL + 2] = z + 0.3 * size;
  p[POINT.handR] = x - 0.15 * size; p[POINT.handR + 1] = y + 0.02; p[POINT.handR + 2] = z + 0.3 * size;
  p[POINT.footL] = x + 0.1 * size; p[POINT.footL + 1] = y + 0.02; p[POINT.footL + 2] = z - 0.25 * size;
  p[POINT.footR] = x - 0.1 * size; p[POINT.footR + 1] = y + 0.02; p[POINT.footR + 2] = z - 0.25 * size;
  p[POINT.origin] = x; p[POINT.origin + 1] = y; p[POINT.origin + 2] = z;
}

function runProbe() {
  const collect = (globalThis as { gc?: () => void }).gc;
  if (!collect) throw new Error('the kinetic probe needs --expose-gc');
  const newSpace = () => { const s = v8.getHeapSpaceStatistics(); for (const x of s) if (x.space_name === 'new_space') return x.space_used_size; return -1; };
  const gcs: number[] = [];
  const observer = new PerformanceObserver(list => { for (const e of list.getEntries()) gcs.push(e.startTime); });
  observer.observe({ entryTypes: ['gc'] });

  // A full house: 160 animals. 0–59 walk on the ground (more torso and limb wakes than fit), 60–89 wade a stream,
  // 90–139 sit or move between trees (two-support transfers), 140–159 are infants carried by 90–109.
  const bank = createKineticBank(), sup = createSupportInput(), frameIn = createSnapshotInput();
  frameIn.focusX = 10; frameIn.focusZ = 10; frameIn.focalId = 1003;
  const rows: RowInput[] = [];
  for (let i = 0; i < MAX_ACTORS; i++) {
    const r = rowIn(i, 1000 + i, (i % 13) * 2, 0, Math.floor(i / 13) * 2);
    r.relSize = i >= 140 ? relOf(1.5, 'female') : i % 2 ? relOf(20, 'female') : 1;
    r.size = 1.5 * r.relSize;
    r.carried = i >= 140;
    r.hostTree = i >= 90 && i < 140 ? 3 + (i % 7) : -1;
    r.branchSeed = r.hostTree >= 0 ? i * 0.37 : -1;
    r.waterY = i >= 60 && i < 90 ? 0.32 : -Infinity; r.wet = 0.5; r.dryGround = true; r.burstStrength = 0.5;
    rows.push(r);
  }
  const masses = new Float64Array(MAX_ACTORS), seen = new Float64Array(2);
  for (let i = 0; i < MAX_ACTORS; i++) masses[i] = massKg(rows[i]);
  const frame = (f: number) => {
    const t = f / 60;
    beginLoads(bank, f);
    for (let i = 90; i < 140; i++) {
      sup.actorId = 1000 + i; sup.massKg = masses[i]; sup.riderKg = i < 110 ? masses[i + 50] : 0; sup.carried = false;
      sup.eventBits = 0; sup.tree0 = 3 + (i % 7); sup.limb0 = i % 5; sup.u0 = 0.5; sup.tree1 = 4 + (i % 7); sup.limb1 = i % 3;
      sup.u1 = 0.6; const w = 0.5 + 0.5 * Math.sin(t + i); sup.weight0 = 1 - w; sup.weight1 = w;
      sup.downSpeed = 0.1; sup.shakeGain = 0; sup.windX = 0.2; sup.windZ = -0.1;
      publishSupport(bank, sup);
    }
    frameIn.serial = f; frameIn.cut = f % 2000 === 0;
    beginSnapshot(bank, frameIn);
    for (let i = 0; i < MAX_ACTORS; i++) {
      const r = rows[i];
      placeProbe(r, i, f);
      r.limbContactMask = (f + i) & 15;
      r.eventLevel = ((f >> 4) + i) & 255;
      r.rightHandConstrained = ((f >> 5) & 1) === 1;
      publishRow(bank, r);
      emitWakes(bank, i);
      emitWater(bank, i);
      emitEventBursts(bank, i);
    }
    finishSnapshot(bank);
    seen[0] += bank.snapshot.water.count; seen[1] += bank.snapshot.bursts.count;
  };
  const warm = 3000, frames = 10000;
  for (let f = 0; f < warm; f++) frame(f);
  collect(); collect();
  const p0 = newSpace(), p1 = newSpace(), overhead = p1 - p0;
  const before = newSpace(), t0 = performance.now();
  for (let f = 0; f < frames; f++) frame(warm + f);
  const t1 = performance.now(), after = newSpace();
  setTimeout(() => {
    observer.disconnect();
    const gc = gcs.filter(at => at >= t0 && at <= t1).length;
    process.stdout.write(`${JSON.stringify({
      frames, gc, newSpaceGrowth: after - before - overhead, msPerFrame: (t1 - t0) / frames,
      wakes: bank.snapshot.wakes.count, water: seen[0], bursts: seen[1],
      droppedWakes: bank.dropped.wakes, loads: bank.loads.count, rows: bank.snapshot.count,
    })}\n`);
  }, 50);
}

if (PROBE) runProbe();
else {

// ---------------------------------------------------------------------------------------------------------------
// Layout

test('the bank matches the E/1.1 records: 160 rows of 27 points, 32 B records in 16-byte aligned f32 tables', () => {
  const bank = createKineticBank();
  const pub: KineticBank = bank;                     // the environment-facing view
  const snap: KineticSnapshot = pub.snapshot, loads: SupportLoads = pub.loads;
  assert.equal(MAX_ACTORS, 160); assert.equal(MAX_WAKES, 64); assert.equal(MAX_WATER, 32); assert.equal(MAX_BURSTS, 16);
  assert.equal(snap.rows.length, 160);
  for (const r of snap.rows) { assert.ok(r.points instanceof Float64Array, 'points are f64'); assert.equal(r.points.length, 27); assert.equal(r.points.byteLength, 216); }
  assert.equal(loads.ids.length, 640); assert.equal(loads.values.length, 1280); assert.equal(MAX_LOADS, 160);
  for (const [t, n] of [[snap.wakes, 64], [snap.water, 32], [snap.bursts, 16]] as const) {
    assert.ok(t.data instanceof Float32Array, 'records are f32');
    assert.equal(t.data.length, n * RECORD_FLOATS);
    assert.equal(t.data.byteLength, n * 32);
    assert.equal(t.data.byteOffset % 16, 0);
  }
  assert.deepEqual({ ...pub.dropped }, { wakes: 0, water: 0, bursts: 0, loads: 0 });
});

test('massKg is the rig growth curve: 45 kg adult male, 36 kg adult female, 6 kg at 1.5 years', () => {
  assert.equal(massKg({ relSize: 1 }), 45);
  assert.ok(Math.abs(massKg({ relSize: relOf(25, 'female') }) - 36) < 1e-9, 'female');
  assert.ok(Math.abs(massKg({ relSize: relOf(1.5, 'male') }) - 6) < 1e-9, 'infant');
});

// ---------------------------------------------------------------------------------------------------------------
// GK-20: support loads

test('GK-20: a single support carries the whole mass with weight 1, packed as the contract orders it', () => {
  const bank = createKineticBank(), s = createSupportInput();
  beginLoads(bank, 7);
  Object.assign(s, { actorId: 42, massKg: 45, tree0: 9, limb0: 3, u0: 0.62, weight0: 0.3, eventBits: EVENT.landed, downSpeed: 1.2, shakeGain: 0.4, windX: 0.5, windZ: -0.25 });
  assert.equal(publishSupport(bank, s), 1);
  const l = bank.loads;
  assert.equal(l.serial, 7); assert.equal(l.count, 1);
  assert.deepEqual([...l.ids.subarray(0, 4)], [42, 9, 3, EVENT.landed]);
  assert.deepEqual([...l.values.subarray(0, 8)], [Math.fround(0.62), 45, Math.fround(1.2), 1, Math.fround(0.4), 0.5, -0.25, 0]);
});

test('GK-20: 600 frames of a transfer split by normalized weights, sum to 1 and conserve mass within 0.01 kg', () => {
  const bank = createKineticBank(), s = createSupportInput(), row = rowIn(0, 42, 0, 4, 0);
  row.hostTree = 9;
  const mass = massKg({ relSize: relOf(25, 'female') });
  let worstW = 0, worstKg = 0;
  for (let f = 1; f <= 600; f++) {
    const k = f / 600;
    // Phase A: intended supports, weights deliberately unnormalized (×3.7).
    beginLoads(bank, f);
    Object.assign(s, { actorId: 42, massKg: mass, tree0: 9, limb0: 2, u0: 0.5, weight0: 3.7 * (1 - k), tree1: 11, limb1: 0, u1: 0.7, weight1: 3.7 * k });
    const n = publishSupport(bank, s);
    const kg0 = supportedKg(bank.loads, 42, 9, 2), kg1 = supportedKg(bank.loads, 42, 11, 0);
    // Phase B on the same frame reads back exactly what phase A wrote.
    beginSnapshot(bank, at(f, 0, 0, 42, false));
    publishRow(bank, row);
    finishSnapshot(bank);
    assert.equal(bank.loads.serial, bank.snapshot.serial);
    assert.equal(supportedKg(bank.loads, 42, 9, 2), kg0); assert.equal(supportedKg(bank.loads, 42, 11, 0), kg1);
    let w = 0;
    for (let i = 0; i < bank.loads.count; i++) w += bank.loads.values[i * 8 + 3];
    assert.equal(bank.loads.count, n);
    worstW = Math.max(worstW, Math.abs(w - 1));
    worstKg = Math.max(worstKg, Math.abs(totalSupportedKg(bank.loads) - mass));
    if (f < 600) assert.equal(n, 2, `frame ${f}: two supports`);
  }
  assert.ok(worstW <= 1e-6, `weights sum to 1 within f32 (worst ${worstW})`);
  assert.ok(worstKg <= 0.01, `mass conserved within 0.01 kg (worst ${worstKg})`);
  assert.equal(bank.loads.count, 1, 'the transfer ends on the second support alone');
  assert.equal(supportedKg(bank.loads, 42, 11, 0), Math.fround(mass));
});

test('GK-20: a carried infant has no row and its mass rides in its mother\'s, through her transfer, with no double count', () => {
  const bank = createKineticBank(), s = createSupportInput();
  const mother = massKg({ relSize: relOf(25, 'female') }), infant = massKg({ relSize: relOf(1.5, 'female') });
  for (let f = 0; f < 120; f++) {
    beginLoads(bank, f);
    const k = f / 119;
    Object.assign(s, { actorId: 7, massKg: mother, riderKg: infant, carried: false, tree0: 2, limb0: 1, u0: 0.5, weight0: 1 - k, tree1: 2, limb1: 4, u1: 0.4, weight1: k });
    publishSupport(bank, s);
    // The infant, clinging on, asks for its own branch: refused.
    Object.assign(s, { actorId: 8, massKg: infant, riderKg: 0, carried: true, tree0: 2, limb0: 1, weight0: 1, tree1: -1, limb1: -1, weight1: 0 });
    assert.equal(publishSupport(bank, s), 0);
    for (let i = 0; i < bank.loads.count; i++) assert.notEqual(bank.loads.ids[i * 4], 8, 'no row for the infant');
    assert.ok(Math.abs(totalSupportedKg(bank.loads) - (mother + infant)) <= 0.01, `frame ${f}`);
  }
});

test('GK-20: a troop across trees sums to the masses of every supported animal and its riders', () => {
  const bank = createKineticBank(), s = createSupportInput(), rand = rng(20);
  beginLoads(bank, 1);
  let expected = 0;
  for (let a = 0; a < 70; a++) {
    const m = massKg({ relSize: 0.4 + 0.6 * rand() }), rider = a % 5 === 0 ? massKg({ relSize: relOf(1, 'male') }) : 0;
    const two = a % 3 === 0;
    Object.assign(s, { actorId: a, massKg: m, riderKg: rider, carried: false, tree0: a % 9, limb0: a % 4, u0: rand(), weight0: rand(),
      tree1: two ? (a + 1) % 9 : -1, limb1: two ? 1 : -1, u1: rand(), weight1: two ? rand() : 0 });
    if (publishSupport(bank, s)) expected += m + rider;
  }
  assert.ok(Math.abs(totalSupportedKg(bank.loads) - expected) <= 0.01, `${totalSupportedKg(bank.loads)} vs ${expected}`);
});

test('GK-20: degenerate weights fall to the existing support; non-finite inputs and ground animals publish nothing', () => {
  const bank = createKineticBank(), s = createSupportInput();
  beginLoads(bank, 1);
  Object.assign(s, { actorId: 1, massKg: 30, tree0: 1, limb0: 0, weight0: 0, tree1: 2, limb1: 1, weight1: 0 });
  assert.equal(publishSupport(bank, s), 1);
  assert.equal(supportedKg(bank.loads, 1, 1, 0), 30);
  Object.assign(s, { actorId: 2, massKg: 30, tree0: -1, limb0: -1, weight0: 1, tree1: 4, limb1: 2, weight1: NaN });
  assert.equal(publishSupport(bank, s), 1);
  assert.equal(supportedKg(bank.loads, 2, 4, 2), 30);
  Object.assign(s, { actorId: 3, massKg: NaN, tree0: 1, limb0: 0, weight0: 1, tree1: -1, limb1: -1, weight1: 0 });
  assert.equal(publishSupport(bank, s), 0);
  Object.assign(s, { actorId: 4, massKg: 20, windX: Infinity });
  assert.equal(publishSupport(bank, s), 0);
  assert.equal(bank.rejectedLoads, 2);
  Object.assign(s, { actorId: 5, massKg: 20, windX: 0, tree0: -1, limb0: -1, tree1: -1, limb1: -1 });
  assert.equal(publishSupport(bank, s), 0, 'a ground animal loads no branch');
  assert.equal(bank.loads.count, 2);
  assert.ok(allFinite(bank.loads.values), 'finite loads');
});

test('GK-20: a full table refuses a transfer whole, never half an animal, and counts both rows', () => {
  const bank = createKineticBank(), s = createSupportInput();
  beginLoads(bank, 1);
  Object.assign(s, { massKg: 10, tree0: 1, limb0: 0, weight0: 1, tree1: -1, limb1: -1, weight1: 0 });
  for (let a = 0; a < MAX_LOADS - 1; a++) { s.actorId = a; publishSupport(bank, s); }
  Object.assign(s, { actorId: 999, tree1: 2, limb1: 1, weight0: 0.5, weight1: 0.5 });
  assert.equal(publishSupport(bank, s), 0);
  assert.equal(bank.loads.count, MAX_LOADS - 1);
  assert.equal(bank.dropped.loads, 2);
  Object.assign(s, { tree1: -1, limb1: -1, weight1: 0 });
  assert.equal(publishSupport(bank, s), 1, 'a single support still fits');
  assert.equal(bank.loads.count, MAX_LOADS);
});

// ---------------------------------------------------------------------------------------------------------------
// Rows

test('root velocity is m/s over real pose time and zeroes on a cut, on slot reuse and after a skipped frame', () => {
  const bank = createKineticBank(), r = rowIn(5, 77, 0, 0, 0, 0.02);
  const step = (serial: number, x: number, cut = false) => {
    pose(r.points as Float64Array, x, 0, 0);
    (r.points as Float64Array)[POINT.origin] = x;
    beginSnapshot(bank, at(serial, 0, 0, -1, cut));
    const row = publishRow(bank, r)!;
    finishSnapshot(bank);
    return row;
  };
  assert.equal(step(1, 0).vx, 0, 'no history on first publish');
  assert.ok(Math.abs(step(2, 0.03).vx - 1.5) < 1e-9, '3 cm in 20 ms is 1.5 m/s');
  assert.equal(bank.snapshot.rows[0].vx, bank.slots[5].vx, 'rows point at the slot objects');
  assert.equal(step(3, 0.06, true).vx, 0, 'cut');
  assert.ok(Math.abs(step(4, 0.09).vx - 1.5) < 1e-9, 'resumes after cut');
  r.id = 78;
  assert.equal(step(5, 0.12).vx, 0, 'slot reuse by another animal');
  assert.ok(Math.abs(step(6, 0.15).vx - 1.5) < 1e-9, 'resumes after reuse');
  beginSnapshot(bank, at(7, 0, 0, -1, false)); finishSnapshot(bank);  // the animal is not drawn for a frame
  assert.equal(step(8, 0.21).vx, 0, 'gap');
  const row = step(9, 0.24);
  assert.ok(Math.abs(row.vx - 1.5) < 1e-9 && row.vy === 0 && row.vz === 0, `${row.vx} ${row.vy} ${row.vz}`);
  r.dt = 0;
  assert.equal(step(10, 0.24).vx, 0, 'paused');
});

test('release velocity is the right hand on its last constrained frame, held after, zeroed on reuse', () => {
  const bank = createKineticBank(), r = rowIn(0, 3, 0, 0, 0, 0.1), p = r.points as Float64Array;
  const step = (serial: number, hx: number, constrained: boolean, cut = false) => {
    p[POINT.handR] = hx; r.rightHandConstrained = constrained;
    beginSnapshot(bank, at(serial, 0, 0, -1, cut));
    return publishRow(bank, r)!;
  };
  step(1, 0, true);
  assert.ok(Math.abs(step(2, 0.2, true).releaseVX - 2) < 1e-9, 'constrained hand velocity');
  assert.ok(Math.abs(step(3, 0.5, true).releaseVX - 3) < 1e-9, 'last constrained frame');
  assert.ok(Math.abs(step(4, 2.0, false).releaseVX - 3) < 1e-9, 'held once released');
  assert.ok(Math.abs(step(5, 2.5, false).releaseVX - 3) < 1e-9, 'still held');
  r.id = 4;
  assert.equal(step(6, 2.5, false).releaseVX, 0);
  assert.equal(step(7, 2.6, false, true).releaseVX, 0);
});

test('event flags are rising edges with a serial per edge; held events never fire again, not even after a cut', () => {
  const bank = createKineticBank(), r = rowIn(0, 3, 0, 0, 0);
  const step = (serial: number, level: number, cut = false) => {
    r.eventLevel = level; beginSnapshot(bank, at(serial, 0, 0, -1, cut)); return publishRow(bank, r)!;
  };
  let row = step(1, EVENT.drum);
  assert.equal(row.eventFlags, 0, 'no edge without a previous frame');
  row = step(2, EVENT.drum | EVENT.landed);
  assert.equal(row.eventFlags, EVENT.landed); assert.equal(row.eventSerial, 1);
  row = step(3, EVENT.drum | EVENT.landed);
  assert.equal(row.eventFlags, 0); assert.equal(row.eventSerial, 1);
  row = step(4, EVENT.shake | EVENT.release | EVENT.fruit);
  assert.equal(row.eventFlags, EVENT.shake | EVENT.release | EVENT.fruit); assert.equal(row.eventSerial, 4);
  row = step(5, EVENT.shake | EVENT.release | EVENT.fruit | 0x300, true);
  assert.equal(row.eventFlags, 0, 'a cut does not replay held events');
  row = step(6, 0); row = step(7, EVENT.shake);
  assert.equal(row.eventFlags, EVENT.shake); assert.equal(row.eventSerial, 5);
});

test('rows carry contact bits 0–3, branch seed and u or −1 and 0, and the render mass', () => {
  const bank = createKineticBank(), r = rowIn(2, 9, 0, 3, 0);
  r.limbContactMask = 0xff; r.hostTree = 4; r.branchSeed = 12.25; r.branchU = 0.7; r.relSize = relOf(25, 'female');
  beginSnapshot(bank, at(1, 0, 0, -1, false));
  let row = publishRow(bank, r)!;
  assert.equal(row.limbContactMask, 15); assert.equal(row.branchSeed, 12.25); assert.equal(row.branchU, 0.7);
  assert.ok(Math.abs(row.massKg - 36) < 1e-9, `${row.massKg}`);
  r.hostTree = -1;
  beginSnapshot(bank, at(2, 0, 0, -1, false));
  row = publishRow(bank, r)!;
  assert.equal(row.branchSeed, -1); assert.equal(row.branchU, 0);
});

test('NaN rows are refused whole, a slot publishes once per frame, and nothing non-finite reaches a table', () => {
  const bank = createKineticBank(), r = rowIn(0, 1, 0, 0, 0);
  beginSnapshot(bank, at(1, 0, 0, -1, false));
  assert.ok(publishRow(bank, r), 'first publish');
  assert.equal(publishRow(bank, r), null, 'second publish of the slot in one frame');
  const bad = rowIn(1, 2, 0, 0, 0);
  (bad.points as Float64Array)[POINT.chest + 1] = NaN;
  assert.equal(publishRow(bank, bad), null);
  bad.slot = 160; (bad.points as Float64Array)[POINT.chest + 1] = 0;
  assert.equal(publishRow(bank, bad), null, 'slot out of range');
  assert.equal(bank.snapshot.count, 1); assert.equal(bank.rejected, 3);
  assert.equal(pushWake(bank, 1, 0, 0, 0, NaN, 0, 0, 0, 0.1, 1), false);
  assert.equal(pushWater(bank, 1, 0, 0, 0, 0.2, 0.32, Infinity, 0, -0.01, 0), false);
  assert.equal(pushBurst(bank, 1, BURST_KIND.leaf, 10, 0, NaN, 0, 0, 0, 0), false);
  assert.equal(pushBurst(bank, 1, 9, 10, 0, 0, 0, 0, 0, 0), false, 'unknown kind');
  assert.equal(bank.rejected, 7);
  assert.deepEqual([bank.snapshot.wakes.count, bank.snapshot.water.count, bank.snapshot.bursts.count], [0, 0, 0]);
  assert.deepEqual([bank.dropped.wakes, bank.dropped.water, bank.dropped.bursts], [0, 0, 0], 'rejections are not drops');
});

// ---------------------------------------------------------------------------------------------------------------
// Packed records

test('priority eviction keeps the focal actor, then the nearest, and counts every drop exactly', () => {
  const ids = Array.from({ length: 100 }, (_, i) => i);
  const run = (order: number[]) => {
    const bank = createKineticBank();
    beginSnapshot(bank, at(1, 0, 0, 99, false));
    // Actor i sits at distance i + 1 from the focus; the focal actor (99) is the farthest.
    for (const i of order) pushWake(bank, i, NO_LIMB, i + 1, 0, i + 1, 0.5, 0, 0, 0.2, 1);
    finishSnapshot(bank);
    return bank;
  };
  const rand = rng(7), shuffled = ids.slice();
  for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]; }
  const a = run(ids), b = run(shuffled), w = a.snapshot.wakes;
  assert.equal(w.count, MAX_WAKES); assert.equal(a.dropped.wakes, 100 - MAX_WAKES);
  assert.equal(w.data[0], 100, 'focal record first');
  for (let k = 1; k < MAX_WAKES; k++) assert.equal(w.data[k * 8], k, `then by distance (${k})`);
  assert.deepEqual([...b.snapshot.wakes.data], [...w.data], 'independent of arrival order');
  assert.equal(b.dropped.wakes, a.dropped.wakes);
});

test('equal distance breaks by actor id, then limb', () => {
  const bank = createKineticBank();
  beginSnapshot(bank, at(1, 0, 0, -1, false));
  for (let i = 0; i < MAX_WATER + 3; i++) pushWater(bank, 50 - (i >> 2), i & 3, 1, 0, 0.2, 0.32, 0, 0, -0.012, WATER_KIND.foot);
  finishSnapshot(bank);
  const t = bank.snapshot.water, keys = bank.waterKeys;
  assert.equal(t.count, MAX_WATER); assert.equal(bank.dropped.water, 3);
  for (let k = 1; k < t.count; k++) {
    const prev = keys.id[k - 1] * 8 + keys.limb[k - 1], cur = keys.id[k] * 8 + keys.limb[k];
    assert.ok(prev < cur, `ordered by id then limb at ${k}`);
  }
  assert.equal(keys.id[0], 42, 'the lowest ids survive');
});

test('a dragged prop wake written into bank.scratch is committed as is, with strength clamped to [0, 1]', () => {
  const bank = createKineticBank();
  beginSnapshot(bank, at(1));
  bank.scratch.set([1, 2, 3, 4, 0.5, -0.5, 0.06, 7]);
  assert.equal(commitWake(bank, 12, NO_LIMB), true);
  assert.deepEqual([...bank.snapshot.wakes.data.subarray(0, 8)], [1, 2, 3, 4, 0.5, -0.5, Math.fround(0.06), 1]);
});

test('bursts clamp their counts to each kind\'s range and evict at 16', () => {
  const bank = createKineticBank();
  beginSnapshot(bank, at(1, 0, 0, -1, false));
  pushBurst(bank, 1, BURST_KIND.leaf, 100, 0, 0, 0, 0, 0, 0);
  pushBurst(bank, 2, BURST_KIND.twig, 0, 0, 0, 1, 0, 0, 0);
  pushBurst(bank, 3, BURST_KIND.droplet, 20.4, 0, 0, 2, 0, 0, 0);
  for (let i = 0; i < 20; i++) pushBurst(bank, 10 + i, BURST_KIND.dust, 12, 5 + i, 0, 0, 0, 0, 0);
  finishSnapshot(bank);
  const d = bank.snapshot.bursts.data;
  assert.deepEqual([d[3], d[11], d[19]], [BURST_COUNT[0][1], BURST_COUNT[2][0], 20]);
  assert.deepEqual([d[7], d[15], d[23]], [BURST_KIND.leaf, BURST_KIND.twig, BURST_KIND.droplet]);
  assert.equal(bank.snapshot.bursts.count, MAX_BURSTS); assert.equal(bank.dropped.bursts, 7);
});

test('wakes: torso radius 0.15·size and planted limb sweeps 0.05·size, strength from speed; none when carried, in a tree or expired', () => {
  const bank = createKineticBank(), r = rowIn(0, 1, 0, 0, 0, 0.5);
  r.limbContactMask = CONTACT.footL | CONTACT.handR;
  const step = (serial: number, x: number) => {
    pose(r.points as Float64Array, x, 0, 0); (r.points as Float64Array)[POINT.origin] = x;
    beginSnapshot(bank, at(serial, 0, 0, -1, false)); publishRow(bank, r); emitWakes(bank, 0); finishSnapshot(bank);
  };
  step(1, 0); step(2, 0.5);   // 1 m/s
  const w = bank.snapshot.wakes;
  assert.equal(w.count, 3);
  let ti = -1;
  for (let k = 0; k < 3; k++) if (Math.abs(w.data[k * 8 + 6] - 0.225) < 1e-6) ti = k;
  assert.ok(ti >= 0, 'one torso wake');
  const torso = [...w.data.subarray(ti * 8, ti * 8 + 8)];
  assert.ok(Math.abs(torso[6] - 0.225) < 1e-6 && Math.abs(torso[7] - 1 / 1.5) < 1e-6 && Math.abs(torso[4] - 1) < 1e-6, `${torso}`);
  for (let k = 0; k < 3; k++) {
    if (k === ti) continue;
    assert.ok(Math.abs(w.data[k * 8 + 6] - 0.075) < 1e-6, `limb radius ${w.data[k * 8 + 6]}`);
    assert.ok(Math.abs(w.data[k * 8 + 2] - w.data[k * 8] - 0.5) < 1e-6, 'a sweep spans last frame to this');
  }
  for (const change of [() => { r.carried = true; }, () => { r.carried = false; r.hostTree = 2; }, () => { r.hostTree = -1; r.ageS = 0.31; }]) {
    change(); step(3, 1);
    assert.equal(bank.snapshot.wakes.count, 0);
  }
});

test('water: a ring on crossing the surface downward and every third of a second while wading, with the E/1 formulas', () => {
  assert.equal(waterDisp(0), -0.012); assert.equal(waterDisp(10), -0.045); assert.ok(Math.abs(waterDisp(1) + 0.022) < 1e-12, 'disp at 1 m/s');
  assert.equal(waterRadius(0.5), 0.18); assert.equal(waterRadius(5), 0.32); assert.ok(Math.abs(waterRadius(1.5) - 0.255) < 1e-12, 'radius at size 1.5');
  const bank = createKineticBank(), r = rowIn(0, 1, 0, 0.6, 0, 0.05), p = r.points as Float64Array;
  r.waterY = 0.32;
  const step = (serial: number, footY: number) => {
    p[POINT.footL + 1] = footY; p[POINT.footR + 1] = 1; p[POINT.handL + 1] = 1; p[POINT.handR + 1] = 1;
    beginSnapshot(bank, at(serial, 0, 0, -1, false)); publishRow(bank, r); emitWater(bank, 0); finishSnapshot(bank);
    return bank.snapshot.water;
  };
  assert.equal(step(1, 0.5).count, 0);
  const t = step(2, 0.25);    // crosses down at 5 m/s
  assert.equal(t.count, 1);
  const rec = [...t.data.subarray(0, 8)];
  assert.ok(Math.abs(rec[2] - 0.255) < 1e-6 && Math.abs(rec[3] - 0.32) < 1e-6 && Math.abs(rec[6] - waterDisp(5)) < 1e-6 && rec[7] === WATER_KIND.foot, `${rec}`);
  let rings = 0;
  for (let f = 0; f < 60; f++) rings += step(3 + f, 0.25).count;   // 3 s under water at 20 Hz
  assert.equal(rings, Math.floor(60 * 0.05 / WADE_PERIOD_S + 1e-9));
  r.carried = true;
  assert.equal(step(100, 0.5).count, 0); assert.equal(step(101, 0.2).count, 0, 'carried animals make no rings');
});

test('event bursts: leaves on a tree landing or shake, droplets on a wet shake, twigs on a drag, dust on a dry drum', () => {
  const bank = createKineticBank(), r = rowIn(0, 1, 0, 0, 0);
  const kinds = (level: number, host: number, wet: number, dry: boolean) => {
    r.hostTree = host; r.eventLevel = 0; r.wet = wet; r.dryGround = dry; r.burstStrength = 1;
    beginSnapshot(bank, at(1, 0, 0, -1, true)); publishRow(bank, r);
    r.eventLevel = level;
    beginSnapshot(bank, at(2, 0, 0, -1, false)); publishRow(bank, r); emitEventBursts(bank, 0); finishSnapshot(bank);
    const b = bank.snapshot.bursts, out: number[] = [];
    for (let i = 0; i < b.count; i++) out.push(b.data[i * 8 + 7]);
    return out.sort();
  };
  assert.deepEqual(kinds(EVENT.landed, 3, 0, true), [BURST_KIND.leaf]);
  assert.deepEqual(kinds(EVENT.landed, -1, 0, true), []);
  assert.deepEqual(kinds(EVENT.shake, 3, 0.8, true), [BURST_KIND.leaf, BURST_KIND.droplet]);
  assert.deepEqual(kinds(EVENT.drag, -1, 0, true), [BURST_KIND.twig]);
  assert.deepEqual(kinds(EVENT.drum, -1, 0, true), [BURST_KIND.dust]);
  assert.deepEqual(kinds(EVENT.drum, -1, 0, false), []);
  assert.equal(bank.snapshot.bursts.data[3], BURST_COUNT[BURST_KIND.dust][1] - 0, 'full strength is the top of the range');
});

test('a busy frame publishes only finite values and packs records densely from 0', () => {
  const bank: KineticState = createKineticBank(), rand = rng(3), rows: RowInput[] = [];
  for (let i = 0; i < 120; i++) { const r = rowIn(i, i, rand() * 40, 0, rand() * 40, 1 / 30); r.limbContactMask = 15; rows.push(r); }
  for (let f = 1; f < 5; f++) {
    beginSnapshot(bank, at(f, 20, 20, 5, false));
    for (const r of rows) { (r.points as Float64Array)[POINT.origin] += 0.03; publishRow(bank, r); emitWakes(bank, r.slot); }
    finishSnapshot(bank);
  }
  const w = bank.snapshot.wakes;
  assert.equal(w.count, MAX_WAKES); assert.equal(bank.dropped.wakes, 120 * 5 - MAX_WAKES);
  assert.ok(allFinite(w.data), 'finite wakes');
  assert.equal(bank.wakeKeys.id[0], 5, 'focal first');
});

// ---------------------------------------------------------------------------------------------------------------
// GP-1 for the bank

test('GP-1 (kinetic): 160 animals, both phases and every emitter for 10,000 frames: no collection, no allocation', () => {
  const file = fileURLToPath(import.meta.url);
  const r = spawnSync(process.execPath, ['--expose-gc', '--import', 'tsx', file], {
    encoding: 'utf8', timeout: 300000, env: { ...process.env, KINETIC_ALLOC_PROBE: '1' },
  });
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const p = JSON.parse(r.stdout.trim().split('\n').pop()!) as { frames: number; gc: number; newSpaceGrowth: number; msPerFrame: number; wakes: number; water: number; bursts: number; droppedWakes: number; loads: number; rows: number };
  assert.equal(p.frames, 10000);
  assert.equal(p.rows, 160);
  assert.equal(p.wakes, MAX_WAKES); assert.ok(p.droppedWakes > 0, 'the probe runs at capacity');
  assert.ok(p.water > 0 && p.bursts > 0 && p.loads > 0, JSON.stringify(p));
  assert.equal(p.gc, 0, `${p.gc} garbage collections in 10,000 frames`);
  assert.ok(p.newSpaceGrowth <= 16 * 1024, `new space grew ${p.newSpaceGrowth} B over 10,000 frames`);
});

}
