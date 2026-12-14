// Gates GK-1 and GK-2 (plan C2 section 1.4 and 4.2): the shoulder girdle rhythm. Sign pins for protraction,
// elevation and upward rotation through the real FK; the 2:1 rhythm after the setting phase; the IK humerus read in
// the chest frame; the load spring; shoulder travel through the real walk clip at 1.2 m/s; and no allocation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { G, PROT_REACH, PROT_SWING, RHYTHM, SETTING_PHASE, SWING_HALF_LIFE, createGirdle, probeRhythm, resetGirdle, rhythmAngles, shoulderRhythm, writeRhythm } from '../src/render/creatures/girdle';
import { B, LIMB, PI, bonePoint, createFK, createMorph, createPose, quat, solveFK, type FKState, type Pose } from '../src/render/creatures/rig';
import { CLIPS, Pw, gaitFrequency, type PoseCtx } from '../src/render/creatures/poses';
import { limbPhase } from '../src/render/creatures/gait';
import { allocProbe } from './helpers/ground-fixture';

const morph = createMorph();   // adult-male bind scale: size 1, unit lengths
const TQ = new Float32Array(4);

/** Position of `bone`'s joint in the chest frame (relative to the chest joint), into out. */
function inChest(fk: FKState, bone: number, out: Float32Array) {
  const c = B.chest;
  const dx = fk.p[bone * 3] - fk.p[c * 3], dy = fk.p[bone * 3 + 1] - fk.p[c * 3 + 1], dz = fk.p[bone * 3 + 2] - fk.p[c * 3 + 2];
  TQ[0] = -fk.q[c * 4]; TQ[1] = -fk.q[c * 4 + 1]; TQ[2] = -fk.q[c * 4 + 2]; TQ[3] = fk.q[c * 4 + 3];
  quat.rot(out, 0, TQ, 0, dx, dy, dz);
}
function standing(): Pose { const p = createPose(); new Pw().bind(p).reset(); return p; }
function solved(p: Pose): FKState { const fk = createFK(); solveFK(p, morph, fk); return fk; }
const ang = (up: number, prot: number, shrug: number) => Float64Array.of(up, prot, shrug, 0, 0);

test('GK-1: protraction moves the shoulder joint toward +Z on both sides', () => {
  const base = solved(standing()), a = new Float32Array(3), b = new Float32Array(3);
  for (const side of [1, -1]) {
    const bone = side > 0 ? B.uarmL : B.uarmR;
    const p = standing(); writeRhythm(p.v, side, ang(0, 0.2, 0), 0);
    inChest(base, bone, a); inChest(solved(p), bone, b);
    assert.ok(b[2] - a[2] > 0.025, `side ${side}: +Z travel ${(b[2] - a[2]) * 1000} mm for prot 0.2`);
    const r = standing(); writeRhythm(r.v, side, ang(0, -0.14, 0), 0);
    inChest(solved(r), bone, b);
    assert.ok(b[2] < a[2], `side ${side}: retraction moves the joint back`);
  }
});

test('GK-1: elevation (shrug) moves the shoulder joint toward +Y on both sides', () => {
  const base = solved(standing()), a = new Float32Array(3), b = new Float32Array(3);
  for (const side of [1, -1]) {
    const bone = side > 0 ? B.uarmL : B.uarmR;
    const p = standing(); writeRhythm(p.v, side, ang(0, 0, 0.1), 0);
    inChest(base, bone, a); inChest(solved(p), bone, b);
    // Full stance load (shrug 0.10) lifts the shoulder about 16 mm at bind scale (clavicle 0.160 m).
    assert.ok(b[1] - a[1] > 0.014 && b[1] - a[1] < 0.018, `side ${side}: +Y travel ${(b[1] - a[1]) * 1000} mm`);
  }
});

test('GK-1: upward rotation moves the inferior angle laterally on both sides', () => {
  // Inferior angle landmark (plan 1.1): bind (0.092, 0.846) on the left, relative to the scapula joint (0.150, 1.020, -0.045).
  const a = new Float32Array(3), b = new Float32Array(3);
  for (const side of [1, -1]) {
    const bone = side > 0 ? B.scapL : B.scapR;
    const base = solved(standing());
    bonePoint(base, morph, bone, side * -0.058, -0.174, -0.025, a);
    const p = standing(); writeRhythm(p.v, side, ang(0.4, 0, 0), 0);
    bonePoint(solved(p), morph, bone, side * -0.058, -0.174, -0.025, b);
    assert.ok(side * (b[0] - a[0]) > 0.05, `side ${side}: lateral travel ${side * (b[0] - a[0]) * 1000} mm for up 0.4`);
  }
});

test('the FK counter-rotation keeps the hand from swinging with the girdle', () => {
  const g = ang(0, 0.24, 0.3), base = solved(standing()), a = new Float32Array(3), b = new Float32Array(3), c = new Float32Array(3);
  inChest(base, B.handL, a);
  const fkArm = standing(); writeRhythm(fkArm.v, 1, g, 1); inChest(solved(fkArm), B.handL, b);
  const ikArm = standing(); writeRhythm(ikArm.v, 1, g, 0); inChest(solved(ikArm), B.handL, c);
  const moved = (p: Float32Array) => Math.hypot(p[0] - a[0], p[1] - a[1], p[2] - a[2]);
  assert.ok(moved(b) < 0.5 * moved(c), `hand moves ${moved(b) * 1000} mm with, ${moved(c) * 1000} mm without the counter-rotation`);
  // Only the girdle moved the joint: the shoulder joint itself still travels.
  const sh0 = new Float32Array(3), sh1 = new Float32Array(3);
  inChest(base, B.uarmL, sh0); inChest(solved(fkArm), B.uarmL, sh1);
  assert.ok(sh1[2] - sh0[2] > 0.03 && sh1[1] - sh0[1] > 0.04, `shoulder joint moved ${(sh1[2] - sh0[2]) * 1000} mm forward, ${(sh1[1] - sh0[1]) * 1000} mm up`);
});

test('the rhythm: no upward rotation in the 30 degree setting phase, then 1 rad of scapula per 3 rad of humerus, capped at 0.70', () => {
  const inp = new Float64Array(4), out = new Float64Array(5);
  for (const elev of [0, 0.2, SETTING_PHASE]) { inp[0] = elev; rhythmAngles(inp, out); assert.equal(out[RHYTHM.up], 0, `elev ${elev}`); }
  inp[0] = 1.0; rhythmAngles(inp, out); const u1 = out[RHYTHM.up];
  inp[0] = 2.0; rhythmAngles(inp, out); const u2 = out[RHYTHM.up];
  assert.ok(Math.abs((u2 - u1) - 0.33) < 1e-9, `slope ${u2 - u1}`);
  inp[0] = Math.PI; rhythmAngles(inp, out); assert.ok(Math.abs(out[RHYTHM.up] - 0.70) < 1e-12, `overhead up ${out[RHYTHM.up]}`);
  // Protraction: a still forward reach protracts by PROT_REACH of the section 1.4 term, reaching back retracts,
  // winging follows.
  inp[0] = Math.PI / 2; inp[1] = 1; rhythmAngles(inp, out);
  assert.ok(Math.abs(out[RHYTHM.prot] - PROT_REACH * 0.24) < 1e-12 && Math.abs(out[RHYTHM.wing] - 0.35 * PROT_REACH * 0.24) < 1e-12, `prot ${out[RHYTHM.prot]} wing ${out[RHYTHM.wing]}`);
  inp[1] = -1; rhythmAngles(inp, out); assert.ok(Math.abs(out[RHYTHM.prot] + PROT_REACH * 0.14) < 1e-12, `retraction ${out[RHYTHM.prot]}`);
  // The sagittal swing adds PROT_SWING per unit, forward protracting, and the sum keeps the -0.14 to 0.24 range.
  inp[1] = 0; inp[3] = 0.2; rhythmAngles(inp, out); assert.ok(Math.abs(out[RHYTHM.prot] - PROT_SWING * 0.2) < 1e-12, `swing ${out[RHYTHM.prot]}`);
  inp[1] = 1; inp[3] = 1; rhythmAngles(inp, out); assert.equal(out[RHYTHM.prot], 0.24);
  inp[1] = -1; inp[3] = -1; rhythmAngles(inp, out); assert.equal(out[RHYTHM.prot], -0.14);
  // Monotone in fwd and in swing.
  let last = -Infinity;
  for (let k = -10; k <= 10; k++) { inp[1] = k / 10; inp[3] = 0; rhythmAngles(inp, out); assert.ok(out[RHYTHM.prot] >= last, `fwd ${k / 10}`); last = out[RHYTHM.prot]; }
  last = -Infinity;
  for (let k = -10; k <= 10; k++) { inp[1] = 0.5; inp[3] = k / 10; rhythmAngles(inp, out); assert.ok(out[RHYTHM.prot] >= last, `swing ${k / 10}`); last = out[RHYTHM.prot]; }
  inp[3] = 0;
  // Elevation from load and overhead reach, tilt posterior overhead and anterior under load, all clamped.
  inp[0] = 0; inp[1] = 0; inp[2] = 1; rhythmAngles(inp, out);
  assert.ok(Math.abs(out[RHYTHM.shrug] - 0.10) < 1e-12 && Math.abs(out[RHYTHM.tilt] - 0.06) < 1e-12, `loaded shrug ${out[RHYTHM.shrug]} tilt ${out[RHYTHM.tilt]}`);
  inp[0] = Math.PI; inp[2] = 1; rhythmAngles(inp, out);
  assert.ok(Math.abs(out[RHYTHM.shrug] - 0.30) < 1e-12 && Math.abs(out[RHYTHM.tilt] + 0.17) < 1e-12, `overhead shrug ${out[RHYTHM.shrug]} tilt ${out[RHYTHM.tilt]}`);
});

test('an FK arm raised overhead rotates the scapula upward; hanging, it does not', () => {
  const st = createGirdle(), o = new Float64Array(9);
  const hang = standing(); probeRhythm(hang.v, st, 0, o);
  // The bind humerus leans 0.154 rad out of vertical (its forearm joint sits forward and outward of the shoulder).
  assert.ok(o[0] < 0.16 && o[3 + RHYTHM.up] === 0, `hanging elev ${o[0]}`);
  const raised = standing(); raised.v[B.uarmL * 3] = -2.6; probeRhythm(raised.v, st, 0, o);  // +X swings a hanging arm back
  assert.ok(o[0] > 2.4 && o[3 + RHYTHM.up] > 0.6, `raised elev ${o[0]}, up ${o[3 + RHYTHM.up]}`);
  const forward = standing(); forward.v[B.uarmR * 3] = -Math.PI / 2; probeRhythm(forward.v, st, 1, o);
  assert.ok(Math.abs(o[0] - Math.PI / 2) < 0.1 && o[1] > 0.98, `forward elev ${o[0]} fwd ${o[1]}`);
  // A fresh state has no stride mean yet: no swing, the reach term alone.
  assert.ok(o[8] === 0 && o[3 + RHYTHM.prot] > PROT_REACH * 0.24 - 0.01, `forward swing ${o[8]}, prot ${o[3 + RHYTHM.prot]}`);
});

test('protraction follows the sagittal swing about the slow stride mean, then settles back to the reach term', () => {
  const st = createGirdle(), o = new Float64Array(9), DT = 1 / 60;
  // Hanging for 5 half-lives: the mean is the hanging arm.
  for (let f = 0; f < 5 * SWING_HALF_LIFE / DT; f++) shoulderRhythm(standing().v, st, 0, 0, 1, DT);
  const fwd = standing(); fwd.v[B.uarmL * 3] = -0.6; fwd.v[B.uarmR * 3] = 0.6;   // left swung forward, right back
  probeRhythm(fwd.v, st, 0, o); const swingF = o[8], protF = o[3 + RHYTHM.prot];
  probeRhythm(fwd.v, st, 1, o); const swingB = o[8], protB = o[3 + RHYTHM.prot];
  assert.ok(swingF > 0.5 && swingB < -0.5, `swing forward ${swingF}, back ${swingB}`);
  assert.ok(protF > 0.15 && protB < -0.1, `prot forward ${protF}, back ${protB}`);
  // Held there, the mean catches up and only the reach term is left.
  for (let f = 0; f < 10 * SWING_HALF_LIFE / DT; f++) { const p = standing(); p.v[B.uarmL * 3] = -0.6; p.v[B.uarmR * 3] = 0.6; shoulderRhythm(p.v, st, 0, 0, 1, DT); }
  probeRhythm(fwd.v, st, 0, o);
  assert.ok(Math.abs(o[8]) < 0.01 && o[3 + RHYTHM.prot] < protF - 0.1, `held forward: swing ${o[8]}, prot ${o[3 + RHYTHM.prot]}`);
  // Raising the arm overhead in small steps never jumps the swing (no branch cut at the vertical).
  resetGirdle(st); let prev = NaN;
  for (let f = 0; f <= 300; f++) {
    const p = standing(); p.v[B.uarmL * 3] = -Math.PI * f / 300;
    probeRhythm(p.v, st, 0, o); if (f > 0) assert.ok(Math.abs(o[8] - prev) < 0.05, `step ${f}: swing ${prev} to ${o[8]}`);
    prev = o[8]; shoulderRhythm(p.v, st, 0, 0, 1, DT);
  }
});

test('an IK arm reads its humerus in the chest frame through the conjugate of the trunk rotation', () => {
  const st = createGirdle(), o = new Float64Array(9), gh = new Float32Array(3), fwd = new Float32Array(3);
  for (const pitch of [0, 0.6, 1.34]) {
    const p = standing();
    p.v[B.hips * 3] = pitch * 0.7; p.v[B.spine * 3] = pitch * 0.2; p.v[B.chest * 3] = pitch * 0.1; p.v[B.chest * 3 + 1] = 0.2;
    const fk = solved(p);
    // Target 0.4 straight ahead of the left shoulder joint in the chest frame.
    quat.rot(fwd, 0, fk.q, B.chest * 4, 0, 0, 0.4);
    gh[0] = fk.p[B.uarmL * 3] + fwd[0]; gh[1] = fk.p[B.uarmL * 3 + 1] + fwd[1]; gh[2] = fk.p[B.uarmL * 3 + 2] + fwd[2];
    const io = PI.ik + LIMB.armL * 5;
    p.v[io] = gh[0]; p.v[io + 1] = gh[1]; p.v[io + 2] = gh[2]; p.v[io + 3] = 1;
    probeRhythm(p.v, st, 0, o);
    assert.ok(Math.abs(o[0] - Math.PI / 2) < 1e-3 && Math.abs(o[1] - 1) < 1e-3, `trunk pitch ${pitch}: elev ${o[0]}, fwd ${o[1]}`);
  }
});

test('the load spring removes the contact pop and is the same at 30 and 144 Hz', () => {
  const st = createGirdle(), p = standing();
  shoulderRhythm(p.v, st, 1, 0, 1, 1 / 60);
  assert.ok(st.s[G.loadL] > 0 && st.s[G.loadL] < 0.1, `first frame load ${st.s[G.loadL]}`);
  assert.equal(st.s[G.loadR], 0);
  for (let f = 1; f < 30; f++) shoulderRhythm(standing().v, st, 1, 0, 1, 1 / 60);
  assert.ok(st.s[G.loadL] > 0.98, `after 0.5 s ${st.s[G.loadL]}`);
  const at = (hz: number) => { const s = createGirdle(); for (let f = 0; f < 0.5 * hz; f++) shoulderRhythm(standing().v, s, 1, 1, 1, 1 / hz); return s.s[G.loadL]; };
  assert.ok(Math.abs(at(30) - at(144)) < 1e-4, `30 Hz ${at(30)} vs 144 Hz ${at(144)}`);
  // Not on the ground (ground flag 0): no load whatever the contact flags say.
  const air = createGirdle(); for (let f = 0; f < 30; f++) shoulderRhythm(standing().v, air, 1, 1, 0, 1 / 60);
  assert.equal(air.s[G.loadL], 0);
  resetGirdle(st); assert.ok(st.s.every(x => x === 0), 'reset clears every float');
});

/** Pose context of the walk at speed u (unit body lengths per second), t seconds in, as creatures.ts builds it. */
function walkCtx(t: number, u: number): PoseCtx {
  const f = gaitFrequency('walk', u), ph = f * t;
  return {
    t, freq: 0, time: 100 + t, phase: ph - Math.floor(ph), speedU: u, seed: 0.37, stage: 'adult', male: true, age: 20, injury: 0, mood: 'calm', energy: 0.8,
    vocal: null, hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 0, tsize: 1, role: 0, inTree: false, wet: 0, stride: 0, lp: limbPhase(0.41, ph), lapse: 0, settle: 0,
    pb: new Float32Array(15), hasBones: false, pairT: 100 + t, pairSeed: 0.37, side: 1, bears: 0,
  };
}

/** Shoulder joint travel in the chest frame over two walk cycles at 1.2 m/s, mm: [fore L, vert L, fore R, vert R], and without the rhythm. */
function walkTravel(): { girdle: number[]; plain: number[] } {
  const pose = createPose(), w = new Pw(), st = createGirdle(), fk = createFK(), gh = new Float32Array(3);
  const FPS = 120, U = 1.2;   // unit space is adult-male bind scale, so 1.2 body units per second is 1.2 m/s
  const lo = [Infinity, Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity, -Infinity];
  const loPlain = [Infinity, Infinity], hiPlain = [-Infinity, -Infinity];
  const T = 2 / gaitFrequency('walk', U);
  for (let f = 0; f < Math.round((1 + T) * FPS); f++) {
    const t = f / FPS;
    w.bind(pose).reset(); CLIPS.walk(w, walkCtx(t, U));
    if (t >= 1) { solveFK(pose, morph, fk); for (let l = 0; l < 2; l++) { inChest(fk, l ? B.uarmR : B.uarmL, gh); loPlain[l] = Math.min(loPlain[l], gh[2]); hiPlain[l] = Math.max(hiPlain[l], gh[2]); } }
    shoulderRhythm(pose.v, st, pose.v[PI.contact + LIMB.armL], pose.v[PI.contact + LIMB.armR], pose.v[PI.ground], 1 / FPS);
    if (t < 1) continue;   // the load springs settle first
    solveFK(pose, morph, fk);
    for (let l = 0; l < 2; l++) {
      inChest(fk, l ? B.uarmR : B.uarmL, gh);
      lo[l * 2] = Math.min(lo[l * 2], gh[2]); hi[l * 2] = Math.max(hi[l * 2], gh[2]);
      lo[l * 2 + 1] = Math.min(lo[l * 2 + 1], gh[1]); hi[l * 2 + 1] = Math.max(hi[l * 2 + 1], gh[1]);
    }
  }
  return { girdle: hi.map((h, k) => (h - lo[k]) * 1000), plain: hiPlain.map((h, k) => (h - loPlain[k]) * 1000) };
}
const travel = walkTravel();

test('GK-2 (vertical): walking at 1.2 m/s the shoulder joint travels at least 10 mm vertically relative to the chest', () => {
  for (let l = 0; l < 2; l++) {
    assert.ok(travel.girdle[l * 2 + 1] >= 10, `${l ? 'right' : 'left'} shoulder: ${travel.girdle[l * 2 + 1].toFixed(1)} mm vertical (at least 10)`);
    // Without the rhythm the joint is fixed to the chest: the travel is the girdle's.
    assert.ok(travel.plain[l] < 1, `without the rhythm: ${travel.plain[l]} mm`);
  }
});

test('GK-2 (fore and aft): walking at 1.2 m/s the shoulder joint travels at least 25 mm fore and aft relative to the chest', () => {
  // The trunk pitch keeps the humerus forward in the chest frame all stride, so the reach term barely moves; the
  // swing about the stride mean carries the travel.
  for (let l = 0; l < 2; l++) {
    const fore = travel.girdle[l * 2];
    assert.ok(fore >= 25, `${l ? 'right' : 'left'} shoulder: ${fore.toFixed(1)} mm fore and aft (at least 25)`);
  }
});

test('GP-1 (girdle): 10,000 shoulder rhythm evaluations allocate nothing', () => {
  const r = allocProbe(`
    const { createGirdle, shoulderRhythm } = await import('./src/render/creatures/girdle.ts');
    const { createPose, PI, LIMB, B } = await import('./src/render/creatures/rig.ts');
    const p = createPose(), st = createGirdle(), DT = 1 / 60, v = p.v;
    v[PI.root + 1] = 0.53; v[B.hips * 3] = 1.1;
    const io = PI.ik + LIMB.armL * 5; v[io] = 0.2; v[io + 1] = 0.13; v[io + 2] = 0.17; v[io + 3] = 1;
  `, `
    v[io + 2] = 0.17 + 0.2 * Math.sin(i * 0.01); v[B.uarmR * 3] = -1.5 * Math.cos(i * 0.013);
    shoulderRhythm(v, st, i & 1, (i >> 3) & 1, 1, DT);
  `);
  assert.equal(r.gc, 0, `${r.gc} collections`);
  assert.ok(r.growth <= 1024, `new space grew ${r.growth} B over ${r.iterations} iterations (windows ${r.rounds.join(', ')}; measurement baseline ${r.baseline} B)`);
});
