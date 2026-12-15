// Contact kinematics (plan C2 section 1.5, contract lock E/1.1 A2, gates GK-18 and the support pieces of GK-3 to GK-5
// and GK-19): the A2 plant gate, the touchdown cache, epoch and cut resets, the support plane, the same-frame
// two-girdle solve, out-of-reach termination without lock drag, and no allocation.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CS, CS_STRIDE, DROP_MAX, FRAME, GIRDLE_SPAN, HL_GIRDLE, NORMAL_MAX, PLANE_PITCH_MAX, PLANT, PLANT_ABOVE, PLANT_BELOW, PLANT_REPLAN, REACH, RHO,
  applyGirdleSolve, beginContactFrame, classifyPlant, createContactCache, createContactSurface, fallbackGround, liftOff, lockOf, plantLimb,
  predictTouchdown, reachCheck, supportPlane, twoGirdle, type ContactCache, type GroundQueries,
} from '../src/render/creatures/contact';
import { G, createGirdle, springAt } from '../src/render/creatures/girdle';
import { B, LIMB, PI, createFK, createMorph, createPose, solveFK } from '../src/render/creatures/rig';
import { FORD_BED, FORD_ID0, FORD_STONES, FORD_WADE, GRID_HALF, LOG_ID, allocProbe, bumpGround, flatGround, fordGround, logGround, slopeGround, stepGround } from './helpers/ground-fixture';
import { mulberry32 } from './helpers/rig-fixture';

const SIZE = 1.5;   // an adult at render scale
function cache(size = SIZE): ContactCache { const c = createContactCache(); c.io[FRAME.size] = size; beginContactFrame(c, 1, false); return c; }
function target(c: ContactCache, l: number, x: number, y: number, z: number) { c.tgt[l * 3] = x; c.tgt[l * 3 + 1] = y; c.tgt[l * 3 + 2] = z; }
const field = (c: ContactCache, l: number, f: number) => c.s[l * CS_STRIDE + f];
const surf = createContactSurface();

test('A2: a surface near the pose target is accepted and locked at its height', () => {
  const c = cache();
  target(c, LIMB.legL, 0.1, 0.02, 0.3);
  assert.equal(plantLimb(c, LIMB.legL, flatGround(0), surf), PLANT.locked);
  assert.equal(field(c, LIMB.legL, CS.locked), 1);
  const at = new Float64Array(3);
  assert.ok(lockOf(c, LIMB.legL, at, 0), 'locked');
  assert.deepEqual([...at], [0.1, 0, 0.3]);
  assert.equal(field(c, LIMB.legL, CS.objectId), -1); assert.equal(field(c, LIMB.legL, CS.kind), 0); assert.equal(field(c, LIMB.legL, CS.replan), 0);
});

test('A2: the band [-0.60 s, +0.35 s] is inclusive; outside it the pose target is kept without a lock', () => {
  assert.equal(classifyPlant(PLANT_BELOW * SIZE, SIZE), PLANT.replan);
  assert.equal(classifyPlant(PLANT_ABOVE * SIZE, SIZE), PLANT.replan);
  assert.equal(classifyPlant(PLANT_BELOW * SIZE - 1e-9, SIZE), PLANT.reject);
  assert.equal(classifyPlant(PLANT_ABOVE * SIZE + 1e-9, SIZE), PLANT.reject);
  assert.equal(classifyPlant(NaN, SIZE), PLANT.reject);
  for (const [y0, want] of [[PLANT_BELOW * SIZE, PLANT.replan], [PLANT_ABOVE * SIZE, PLANT.replan], [-0.61 * SIZE, PLANT.reject], [0.36 * SIZE, PLANT.reject]] as const) {
    const c = cache();
    target(c, LIMB.armR, 0, 0, 0);
    assert.equal(plantLimb(c, LIMB.armR, flatGround(y0), surf), want, `surface at ${y0}`);
    assert.equal(field(c, LIMB.armR, CS.locked), want === PLANT.reject ? 0 : 1, `surface at ${y0}`);
    assert.ok(Math.abs(field(c, LIMB.armR, CS.d) - y0) < 1e-12, `d at ${y0}`);
  }
});

test('A2: inside the band, |d| > 0.22 s asks for a swing re-plan; predictTouchdown flags it without locking', () => {
  const c = cache();
  target(c, LIMB.legR, 0, 0, 0);
  assert.equal(predictTouchdown(c, LIMB.legR, flatGround(0.25 * SIZE), surf), PLANT.replan);
  assert.equal(field(c, LIMB.legR, CS.replan), 1); assert.equal(field(c, LIMB.legR, CS.locked), 0);
  assert.equal(predictTouchdown(c, LIMB.legR, flatGround(0.20 * SIZE), surf), PLANT.locked);
  assert.equal(field(c, LIMB.legR, CS.replan), 0); assert.equal(field(c, LIMB.legR, CS.locked), 0);
  assert.equal(plantLimb(c, LIMB.legR, flatGround(-(PLANT_REPLAN + 0.01) * SIZE), surf), PLANT.replan);
  assert.equal(field(c, LIMB.legR, CS.locked), 1, 'a re-plan surface is still a valid plant');
});

test('A2: no valid surface (off the grid) is a rejection', () => {
  const c = cache();
  target(c, LIMB.armL, GRID_HALF + 1, 0, 0);
  assert.equal(plantLimb(c, LIMB.armL, flatGround(0), surf), PLANT.reject);
  assert.equal(field(c, LIMB.armL, CS.locked), 0);
});

test('A2: an established lock is kept until lift-off, whatever the target and the ground do', () => {
  const c = cache(), ford = fordGround(), at = new Float64Array(3);
  target(c, LIMB.legL, FORD_STONES[4], 0.1, FORD_STONES[5]);
  assert.equal(plantLimb(c, LIMB.legL, ford, surf), PLANT.locked);
  assert.equal(field(c, LIMB.legL, CS.objectId), FORD_ID0 + 1); assert.equal(field(c, LIMB.legL, CS.kind), 1);
  lockOf(c, LIMB.legL, at, 0);
  const before = [...at];
  target(c, LIMB.legL, FORD_STONES[8], 0.3, FORD_STONES[9]);
  for (let f = 0; f < 10; f++) assert.equal(plantLimb(c, LIMB.legL, f & 1 ? flatGround(0.05) : ford, surf), PLANT.held);
  lockOf(c, LIMB.legL, at, 0);
  assert.deepEqual([...at], before, 'the lock never moved');
  assert.equal(field(c, LIMB.legL, CS.objectId), FORD_ID0 + 1);
  liftOff(c, LIMB.legL);
  assert.equal(field(c, LIMB.legL, CS.locked), 0); assert.equal(field(c, LIMB.legL, CS.objectId), -1);
  assert.equal(plantLimb(c, LIMB.legL, ford, surf), PLANT.locked);
  assert.equal(field(c, LIMB.legL, CS.objectId), FORD_ID0 + 2);
});

test('the ford: seven stones with distinct object ids (kind 1); between them virtual wading (kind 4) over the bed', () => {
  const ford = fordGround(), ids = new Set<number>();
  for (let i = 0; i < 7; i++) {
    assert.ok(ford.contactSurface(FORD_STONES[i * 4], FORD_STONES[i * 4 + 1], surf), `stone ${i}`);
    assert.equal(surf.kind, 1); ids.add(surf.objectId);
    assert.equal(ford.puddleDepth(FORD_STONES[i * 4], FORD_STONES[i * 4 + 1]), 0);
  }
  assert.equal(ids.size, 7);
  assert.ok(ford.contactSurface(0.6, 0.22, surf), 'between stones');
  assert.equal(surf.kind, 4); assert.equal(surf.y, FORD_WADE); assert.equal(surf.solidY, FORD_BED); assert.equal(surf.objectId, -1);
  assert.ok(Math.abs(ford.puddleDepth(0.6, 0.22) + FORD_BED) < 1e-12, 'water depth over the bed');
});

test('epoch changes and cuts drop every cached lock, object id and normal; the same epoch keeps them', () => {
  const c = cache(), log = logGround();
  const plantAll = () => { for (let l = 0; l < 4; l++) { target(c, l, 0.1 * l, 0.3, 0.1); assert.notEqual(plantLimb(c, l, log, surf), PLANT.reject, `limb ${l}`); } };
  plantAll();
  assert.equal(field(c, 0, CS.objectId), LOG_ID); assert.ok(field(c, 0, CS.nz) > 0, 'a sloped normal is cached');
  assert.equal(beginContactFrame(c, 1, false), false);
  assert.equal(field(c, 0, CS.locked), 1);
  for (const [epoch, cut] of [[2, false], [2, true]] as const) {
    assert.equal(beginContactFrame(c, epoch, cut), true);
    for (let l = 0; l < 4; l++) {
      assert.equal(field(c, l, CS.locked), 0); assert.equal(field(c, l, CS.objectId), -1);
      assert.equal(field(c, l, CS.nx), 0); assert.equal(field(c, l, CS.ny), 1); assert.equal(field(c, l, CS.nz), 0);
    }
    assert.equal(c.cut, cut ? 1 : 0);
    plantAll();
  }
});

test('touchdown normals are cached for the stance and limited to 0.35 rad from +Y', () => {
  const c = cache();
  target(c, LIMB.armL, 0, 0.5, 0.3);
  plantLimb(c, LIMB.armL, slopeGround(12), surf);
  const tilt = (l: number) => Math.acos(field(c, l, CS.ny));
  assert.ok(Math.abs(tilt(LIMB.armL) - 12 * Math.PI / 180) < 1e-9, `12 degree slope kept: ${tilt(LIMB.armL)}`);
  assert.ok(field(c, LIMB.armL, CS.nz) < 0, 'the slope normal leans back (the plane rises toward +Z)');
  // The side of the log, 0.16 m from its axis: the true normal is 66 degrees out; the cache holds 0.35 rad toward it.
  target(c, LIMB.armR, 0, 0.2, 0.16);
  plantLimb(c, LIMB.armR, logGround(), surf);
  assert.ok(Math.abs(tilt(LIMB.armR) - NORMAL_MAX) < 1e-9, `log side clamped: ${tilt(LIMB.armR)}`);
  assert.ok(field(c, LIMB.armR, CS.nz) > 0 && Math.abs(field(c, LIMB.armR, CS.nx)) < 1e-12, 'toward the true normal');
  const n = [field(c, LIMB.armR, CS.nx), field(c, LIMB.armR, CS.ny), field(c, LIMB.armR, CS.nz)];
  assert.ok(Math.abs(Math.hypot(n[0], n[1], n[2]) - 1) < 1e-12, 'unit');
  plantLimb(c, LIMB.armR, flatGround(0.3), surf);
  assert.deepEqual([field(c, LIMB.armR, CS.nx), field(c, LIMB.armR, CS.ny), field(c, LIMB.armR, CS.nz)], n, 'held through the stance');
});

// ---------------------------------------------------------------------------
// Support plane
// ---------------------------------------------------------------------------
const plane = new Float64Array(6);
function body(c: ContactCache, bx: number, bz: number, fx: number, fz: number) { c.io[FRAME.bx] = bx; c.io[FRAME.bz] = bz; c.io[FRAME.fx] = fx; c.io[FRAME.fz] = fz; }
function settle(g: GroundQueries, c: ContactCache, frames = 240, stance = 0) {
  const st = createGirdle();
  for (let f = 0; f < frames; f++) supportPlane(st, c, g, surf, stance, plane);
  return st;
}

test('support plane: level on flat ground', () => {
  const c = cache(); body(c, 3, -2, 0, 1);
  settle(flatGround(0.4), c, 1);
  assert.deepEqual([...plane.subarray(0, 3)], [Math.fround(0.4), 0, 0]);
});

test('support plane: a 12 degree slope pitches the body 12 degrees nose-up facing uphill and rolls it facing across', () => {
  const k = Math.tan(12 * Math.PI / 180), c = cache();
  body(c, 0, 0, 0, 1);
  settle(slopeGround(12), c);
  assert.ok(Math.abs(plane[1] + 12 * Math.PI / 180) < 1e-5, `pitch ${plane[1]}`);
  assert.ok(Math.abs(plane[2]) < 1e-9, `roll ${plane[2]}`);
  assert.ok(Math.abs(plane[0] - k * 0.04 * SIZE) < 1e-5, `height ${plane[0]}`);
  // Facing +X the animal's left is -Z, downhill: the left side is lower, roll is negative.
  body(c, 0, 0, 1, 0);
  settle(slopeGround(12), c);
  assert.ok(Math.abs(plane[2] + 12 * Math.PI / 180) < 1e-5 && Math.abs(plane[1]) < 1e-6, `pitch ${plane[1]}, roll ${plane[2]}`);
  // Steeper than the clamp, and half aligned.
  body(c, 0, 0, 0, 1);
  settle(slopeGround(40), c);
  assert.ok(Math.abs(plane[1] + PLANE_PITCH_MAX) < 1e-6, `clamped pitch ${plane[1]}`);
  c.io[FRAME.align] = 0.5;
  settle(slopeGround(12), c);
  assert.ok(Math.abs(plane[1] + 0.5 * 12 * Math.PI / 180) < 1e-5, `half aligned ${plane[1]}`);
});

test('support plane: over a 0.35 m log the root rises because the front footprints do', () => {
  const c = cache();
  body(c, 0, -0.33 * SIZE, 0, 1);   // the arm footprints on the crest of the log at z = 0
  settle(logGround(), c);
  assert.ok(Math.abs(plane[3] - 0.35 / 2) < 1e-3 && plane[0] > 0.17, `height ${plane[0]} (goal ${plane[3]})`);
  assert.ok(plane[1] < -0.2, `nose up ${plane[1]}`);
});

test('support plane: a locked stance limb uses its lock height instead of the query', () => {
  const c = cache(); body(c, 0, 0, 0, 1);
  target(c, LIMB.armL, 0.2, 0.25, 0.5);
  plantLimb(c, LIMB.armL, flatGround(0.2), surf);
  settle(flatGround(0), c, 1, 1 << LIMB.armL);
  assert.ok(Math.abs(plane[3] - 0.05) < 1e-12, `height goal ${plane[3]}: front mean 0.1, back 0`);
  settle(flatGround(0), c, 1, 0);
  assert.equal(plane[3], 0, 'not in stance: the query');
});

test('support plane: springs ease toward the goal and snap on cuts; the floor holds the body up', () => {
  const c = cache(); body(c, 0, 0, 0, 1);
  const st = settle(slopeGround(12), c);
  supportPlane(st, c, flatGround(0), surf, 0, plane);
  assert.ok(plane[1] < -0.15, `one frame later still pitched: ${plane[1]}`);
  beginContactFrame(c, 1, true);
  supportPlane(st, c, flatGround(0), surf, 0, plane);
  assert.deepEqual([...plane.subarray(0, 3)], [0, 0, 0]);
  assert.equal(st.s[G.planeH + 1], 0); assert.equal(st.s[G.planePitch + 1], 0);
  beginContactFrame(c, 1, false);
  c.io[FRAME.floor] = 0.5;
  supportPlane(st, c, flatGround(0), surf, 0, plane);
  assert.ok(Math.abs(plane[3] - 0.45) < 1e-12, `floor - 0.05: ${plane[3]}`);
  // Nothing valid under any footprint: hold.
  c.io[FRAME.floor] = -Infinity; body(c, GRID_HALF + 5, 0, 0, 1);
  const h = st.s[G.planeH];
  supportPlane(st, c, flatGround(0), surf, 0, plane);
  assert.ok(Math.abs(plane[3] - h) < 1e-12, 'holds');
});

// ---------------------------------------------------------------------------
// Two-girdle solve
// ---------------------------------------------------------------------------
const solve = new Float64Array(5);
/** Hip and shoulder joints at zero drop for a body at the origin facing +Z (world metres, size 1). */
function girdleBody(c: ContactCache, hipY: number, shY: number, legLen: number, armLen: number) {
  const j = c.joint;
  j.set([0.17, shY, 0.33, -0.17, shY, 0.33, 0.10, hipY, -0.25, -0.10, hipY, -0.25]);
  c.len.set([armLen, armLen, legLen, legLen]);
}
function plantAt(c: ContactCache, l: number, g: GroundQueries, x: number, z: number, y = 0) { target(c, l, x, y, z); return plantLimb(c, l, g, surf); }
const LEGS = (1 << LIMB.legL) | (1 << LIMB.legR), ALL = 15;

test('two-girdle: the drop keeps every locked stance leg within RHO of its length', () => {
  const rnd = mulberry32(7);
  for (let k = 0; k < 200; k++) {
    const c = cache(1), st = createGirdle();
    const hipY = 0.45 + 0.15 * rnd(), legLen = 0.55;
    girdleBody(c, hipY, 0.8, legLen, 0.6);
    for (const l of [LIMB.legL, LIMB.legR]) plantAt(c, l, flatGround(-0.05 * rnd()), c.joint[l * 3] + 0.1 * (rnd() - 0.5), c.joint[l * 3 + 2] + 0.4 * (rnd() - 0.5), -0.02);
    twoGirdle(st, c, LEGS, solve);
    assert.ok(solve[0] <= 0 && solve[0] >= -DROP_MAX - 1e-12, `drop ${solve[0]}`);
    if (solve[2] <= -DROP_MAX + 1e-9) continue;   // clamped: reach is the reach check's business
    for (const l of [LIMB.legL, LIMB.legR]) {
      const o = l * CS_STRIDE, j = l * 3;
      const d = Math.hypot(c.s[o + CS.x] - c.joint[j], c.s[o + CS.y] - (c.joint[j + 1] + solve[0]), c.s[o + CS.z] - c.joint[j + 2]);
      assert.ok(d <= RHO * legLen + 1e-6, `case ${k} limb ${l}: ${d} > ${RHO * legLen}`);
    }
  }
});

test('two-girdle: no stance limbs, no drop; a far-below lock clamps at -0.18 s; arms lower the shoulders by pitch', () => {
  const c = cache(1), st = createGirdle();
  girdleBody(c, 0.5, 0.8, 0.55, 0.6);
  twoGirdle(st, c, ALL, solve);
  assert.deepEqual([...solve], [0, 0, 0, 0, 0]);
  plantAt(c, LIMB.legL, flatGround(-0.5), 0.1, -0.25, -0.3);
  twoGirdle(createGirdle(), c, LEGS, solve);
  assert.equal(solve[2], -DROP_MAX); assert.equal(solve[0], Math.fround(-DROP_MAX));
  // Arms 0.12 m too short for their locks with the hips not dropping: pitch* = atan2(sh* - drop*, 0.40 s) < 0.
  const a = cache(1); girdleBody(a, 0.5, 0.8, 0.55, 0.6);
  for (const l of [LIMB.armL, LIMB.armR]) plantAt(a, l, flatGround(0.8 - RHO * 0.6 - 0.12), a.joint[l * 3], a.joint[l * 3 + 2], 0.8 - RHO * 0.6 - 0.12);
  twoGirdle(createGirdle(), a, ALL, solve);
  assert.ok(Math.abs(solve[4] + 0.12) < 1e-9, `sh* ${solve[4]}`);
  assert.ok(Math.abs(solve[3] - Math.atan2(-0.12, GIRDLE_SPAN)) < 1e-12 && solve[1] === Math.fround(solve[3]), `pitch ${solve[1]}`);
});

test('applyGirdleSolve: a negative pitch lowers the shoulder joints and leaves the head level', () => {
  const p = createPose(), v = p.v, m = createMorph(), fk = createFK();
  v[PI.root + 1] = 0.53; v[PI.root + 2] = -0.2; v[B.hips * 3] = 1.1; v[B.spine * 3] = 0.14; v[B.chest * 3] = 0.1; v[B.neck * 3] = -0.55; v[B.head * 3] = -0.33;
  solveFK(p, m, fk);
  const sh0 = fk.p[B.uarmL * 3 + 1], q0 = [...fk.q.subarray(B.head * 4, B.head * 4 + 4)];
  solve[1] = -0.2;
  applyGirdleSolve(v, solve);
  solveFK(p, m, fk);
  assert.ok(fk.p[B.uarmL * 3 + 1] < sh0 - 0.03, `shoulder ${sh0} -> ${fk.p[B.uarmL * 3 + 1]}`);
  const q1 = fk.q.subarray(B.head * 4, B.head * 4 + 4), dot = Math.abs(q0[0] * q1[0] + q0[1] * q1[1] + q0[2] * q1[2] + q0[3] * q1[3]);
  assert.ok(2 * Math.acos(Math.min(1, dot)) < 1e-5, `head turned ${2 * Math.acos(Math.min(1, dot))} rad`);
});

test('GK-18: on the 6 cm step the root drop on frame N is the spring output from frame N contacts', () => {
  const DT = 1 / 60, step = stepGround(0.06, 0), st = createGirdle(), c = cache(1);
  // Hips over the step edge; both feet planted on the upper level, the girdle settled.
  girdleBody(c, 0.5, 0.8, 0.55, 0.6);
  c.joint[LIMB.legL * 3 + 2] = c.joint[LIMB.legR * 3 + 2] = 0.05;
  c.io[FRAME.dt] = DT;
  plantAt(c, LIMB.legL, step, 0.1, 0.25, 0.06); plantAt(c, LIMB.legR, step, -0.1, 0.25, 0.06);
  for (let f = 0; f < 60; f++) { beginContactFrame(c, 1, false); twoGirdle(st, c, LEGS, solve); }
  const dropBefore = solve[0];
  // Frame N: the left foot lifts and lands on the lower level, back across the edge.
  beginContactFrame(c, 1, false);
  liftOff(c, LIMB.legL);
  assert.equal(plantAt(c, LIMB.legL, step, 0.1, -0.2, 0), PLANT.locked);
  const expect = Float32Array.from(st.s);
  twoGirdle(st, c, LEGS, solve);
  const hh = 0.25 * 0.25, rl = RHO * 0.55;
  const goal = Math.max(-DROP_MAX, Math.min(0, -0.5 + Math.sqrt(rl * rl - hh), 0.06 - 0.5 + Math.sqrt(rl * rl - 0.2 * 0.2)));
  springAt(expect, G.drop, Float64Array.of(goal, HL_GIRDLE, DT));
  const want = Math.min(expect[G.drop], goal);
  assert.ok(Math.abs(solve[2] - goal) < 1e-9, `drop* ${solve[2]} vs ${goal}`);
  assert.equal(solve[0], Math.fround(want), 'the same-frame drop');
  assert.ok(solve[0] < dropBefore - 0.02, `the drop lands on frame N: ${dropBefore} -> ${solve[0]}`);
  // Frame N+1: the foot goes back up the step; the drop eases up and never passes the bound.
  beginContactFrame(c, 1, false);
  liftOff(c, LIMB.legL); plantAt(c, LIMB.legL, step, 0.1, 0.25, 0.06);
  let prev = solve[0];
  for (let f = 0; f < 30; f++) {
    twoGirdle(st, c, LEGS, solve);
    assert.ok(solve[0] <= solve[2] + 1e-7 && solve[0] >= prev - 1e-7, `frame ${f}: drop ${solve[0]}, bound ${solve[2]}, previous ${prev}`);
    prev = solve[0];
  }
  assert.ok(Math.abs(solve[0] - solve[2]) < 1e-3, 'settled at the bound');
  // A cut snaps.
  beginContactFrame(c, 1, true);
  plantAt(c, LIMB.legL, step, 0.1, -0.2, 0); plantAt(c, LIMB.legR, step, -0.1, 0.25, 0.06);
  twoGirdle(st, c, LEGS, solve);
  assert.equal(solve[0], Math.fround(solve[2]));
});

test('out of reach: standing forces a re-plant and keeps the lock; moving ends the stance; the lock is never dragged', () => {
  const at = new Float64Array(3);
  for (const moving of [false, true]) {
    const c = cache(1);
    girdleBody(c, 0.5, 0.8, 0.55, 0.6);
    plantAt(c, LIMB.legR, flatGround(0), -0.1, -0.25 + 0.4, 0);
    const lock = { force: false };
    assert.equal(reachCheck(c, LIMB.legR, moving, lock), REACH.ok);
    lockOf(c, LIMB.legR, at, 0); const before = [...at];
    // The body moves on 0.2 m: the hip is now 0.6 m from the lock horizontally, past RHO * 0.55.
    c.joint[LIMB.legR * 3 + 2] = -0.25 - 0.2;
    const r = reachCheck(c, LIMB.legR, moving, lock);
    if (moving) {
      assert.equal(r, REACH.ended); assert.equal(field(c, LIMB.legR, CS.locked), 0); assert.equal(lock.force, false);
    } else {
      assert.equal(r, REACH.force); assert.equal(lock.force, true);
      lockOf(c, LIMB.legR, at, 0);
      assert.deepEqual([...at], before, 'the lock stays where it landed');
    }
    assert.equal(reachCheck(c, LIMB.legL, moving, lock), REACH.free);
  }
});

test('fallbackGround: height with a finite-difference normal, kind 0', () => {
  const k = Math.tan(12 * Math.PI / 180), g = fallbackGround((x, z) => (z > 1e6 ? NaN : k * z));
  assert.ok(g.contactSurface(1, 2, surf), 'valid');
  assert.ok(Math.abs(surf.y - 2 * k) < 1e-12 && Math.abs(surf.nz + k / Math.hypot(1, k)) < 1e-9 && Math.abs(surf.nx) < 1e-12, `normal ${surf.nx}, ${surf.ny}, ${surf.nz}`);
  assert.equal(surf.kind, 0); assert.equal(surf.objectId, -1);
  assert.equal(g.contactSurface(0, 2e6, surf), false);
  assert.equal(g.puddleDepth(0, 0), 0);
});

test('GP-1 (contact): 10,000 contact frames allocate nothing, on each fixture', () => {
  // Everything here is touched each frame: lift-off, prediction and planting in turn, the support plane, the
  // two-girdle solve, the trunk write, the reach check, and a cut with an epoch change every 2,048 frames.
  //
  // This module passes no number across a call; the one call that does is the E/1 contract's own,
  // contactSurface(x, z, out). When V8 does not inline the provider into its caller it must box x and z, whoever the
  // caller is. Whether it inlines depends on how much else the calling function already inlined: with V8's default
  // budget (920 bytecodes cumulative) this whole frame in one function leaves one query out, about 28 to 55 B a frame
  // here, and four providers mixed at one call site leave all of them out (about 110 B a frame). So the probe raises
  // the budget to measure what this module allocates by itself, which must be nothing. Removing the boundary cost
  // needs an E/1 contract change: the query point carried in an array or in `out`.
  for (const ground of ['flatGround', 'slopeGround', 'stepGround', 'bumpGround', 'fordGround', 'logGround']) {
    const r = allocProbe(`
      const C = await import('./src/render/creatures/contact.ts');
      const { createGirdle } = await import('./src/render/creatures/girdle.ts');
      const { createPose } = await import('./src/render/creatures/rig.ts');
      const F = await import('./tests/helpers/ground-fixture.ts');
      const g = F.${ground}();
      const c = C.createContactCache(), st = createGirdle(), surf = C.createContactSurface(), plane = new Float64Array(6), solve = new Float64Array(5);
      const pose = createPose(), lock = { force: false };
      c.io[C.FRAME.size] = 1.5; c.io[C.FRAME.dt] = 1 / 60;
      c.joint.set([0.25, 1.2, 0.5, -0.25, 1.2, 0.5, 0.15, 0.75, -0.37, -0.15, 0.75, -0.37]); c.len.set([0.9, 0.9, 0.8, 0.8]);
    `, `
      C.beginContactFrame(c, i >> 11, (i & 2047) === 0);
      c.io[C.FRAME.bz] = (i & 4095) * 0.002 - 2; c.io[C.FRAME.bx] = 0.1 * Math.sin(i * 0.01);
      for (let l = 0; l < 4; l++) {
        c.tgt[l * 3] = c.joint[l * 3]; c.tgt[l * 3 + 1] = 0.02; c.tgt[l * 3 + 2] = c.io[C.FRAME.bz] + c.joint[l * 3 + 2];
        const phase = (i + l * 7) & 31;
        if (phase === 0) C.liftOff(c, l); else if (phase < 8) C.predictTouchdown(c, l, g, surf); else C.plantLimb(c, l, g, surf);
      }
      C.supportPlane(st, c, g, surf, 15, plane);
      C.twoGirdle(st, c, 15, solve);
      C.applyGirdleSolve(pose.v, solve);
      for (let l = 0; l < 4; l++) C.reachCheck(c, l, (i & 1) === 1, lock);
    `, 10000, 200000, 5, ['--max-inlined-bytecode-size-cumulative=4000']);
    assert.equal(r.gc, 0, `${ground}: ${r.gc} collections`);
    assert.ok(r.growth <= 1024, `${ground}: new space grew ${r.growth} B over ${r.iterations} iterations (windows ${r.rounds.join(', ')}; measurement baseline ${r.baseline} B)`);
  }
});
