import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  ACCEL_PITCH_HALF_LIFE, BALL_Y, BALL_Z, GAITS, KNUCKLE_LEN, KNUCKLE_REST, LockState, RELEASE_TAU, RELEASE_TAU_V1, REPLAN_STEP, Regime, SwingPlan,
  accelPitchTarget, advancePhase, createLock, footfallOffsets, footfallOrder, heelOff, heelOffAnkle, knuckleMcp, knuckleRoll, limbPhase,
  loadRoll, planSwing, replanSwing, smoothstep, solveGait, speedScale, stanceEnd, stepAccelPitch, stepLock, swingCurve, turnBank, type GaitSolve,
} from '../src/render/creatures/gait';
import { createTransfer, stableSupport, stepTransfer } from '../src/render/creatures';
import { CLIPS, Pw, type PoseCtx } from '../src/render/creatures/poses';
import { B, LIMB, PI, bonePoint, createFK, createMorph, createPose, lowestPoint, solveFK } from '../src/render/creatures/rig';

const g = (): GaitSolve => ({ f: 0, stride: 0, regime: Regime.natural });

test('phase advance equals distance over stride', () => {
  const s = solveGait(GAITS.walk, 1.2, Regime.natural, g());
  const p = advancePhase(0.1, 0.3, s, 1 / 60);
  assert.ok(Math.abs(p - (0.1 + 0.3 / s.stride)) < 1e-12);
  assert.ok(Math.abs(s.f * s.stride - 1.2) < 1e-9, 'cadence × stride = speed');
});

test('stride stops at limb reach, then cadence rises to the cap, then time-lapse', () => {
  const w = GAITS.walk;
  const natural = solveGait(w, 0.8, Regime.natural, g());
  assert.equal(natural.regime, Regime.natural);
  const warped = solveGait(w, w.fMax * w.strideMax * 1.1, Regime.natural, g());
  assert.equal(warped.regime, Regime.warped);
  assert.equal(warped.stride, w.strideMax);
  assert.ok(warped.f > w.fMax && warped.f <= w.fCap);
  const lapse = solveGait(w, w.fCap * w.strideMax * 1.5, Regime.natural, g());
  assert.equal(lapse.regime, Regime.timelapse);
  assert.equal(lapse.f, w.fCap);
});

test('regime hysteresis does not flip on ±5% speed noise', () => {
  const w = GAITS.gallop, edge = w.fCap * w.strideMax;
  let r: Regime = Regime.natural;
  r = solveGait(w, edge * 1.02, r, g()).regime;
  assert.equal(r, Regime.timelapse);
  for (let i = 0; i < 50; i++) { r = solveGait(w, edge * (1 + (i % 2 ? 0.05 : -0.05)), r, g()).regime; assert.equal(r, Regime.timelapse); }
});

test('footfall order: lateral sequence at limb phase 0.45, diagonal at 0.70', () => {
  const o = new Float32Array(4);
  // limbs: 0 armL, 1 armR, 2 legL, 3 legR
  assert.deepEqual(footfallOrder(footfallOffsets(0.45, o)), [2, 0, 3, 1]); // LH, LF, RH, RF
  assert.deepEqual(footfallOrder(footfallOffsets(0.70, o)), [2, 1, 3, 0]); // LH, RF, RH, LF
  for (let s = 0; s <= 1; s += 0.1) for (let n = 0; n < 40; n++) { const lp = limbPhase(s, n); assert.ok(lp >= 0.4 && lp <= 0.75); }
});

test('foot lock: locks at touchdown, holds through body motion, releases at lift-off', () => {
  const s = createLock(), out = [0, 0, 0];
  stepLock(s, true, 1, 0, 2, 1 / 60, 0.08, 0.05, out);
  assert.equal(s.state, LockState.locked);
  stepLock(s, true, 1.03, 0, 2.02, 1 / 60, 0.08, 0.05, out); // pose target drifts 3.6 cm
  assert.deepEqual(out, [1, 0, 2]);
  stepLock(s, false, 1.05, 0.05, 2.03, 1 / 60, 0.08, 0.05, out);
  assert.equal(s.state, LockState.free);
  // The remaining offset decays toward the pose's own swing.
  for (let i = 0; i < 30; i++) stepLock(s, false, 1.2, 0.05, 2.1, 1 / 60, 0.08, 0.05, out);
  assert.ok(Math.hypot(out[0] - 1.2, out[2] - 2.1) < 0.002);
});

test('foot lock: drift past the re-plant distance steps to the new target with an arc', () => {
  const s = createLock(), out = [0, 0, 0];
  stepLock(s, true, 0, 0, 0, 1 / 60, 0.08, 0.05, out);
  stepLock(s, true, 0.1, 0, 0, 1 / 60, 0.08, 0.05, out);
  assert.equal(s.state, LockState.replant);
  let peak = 0;
  for (let i = 0; i < 20; i++) { stepLock(s, true, 0.1, 0, 0, 1 / 60, 0.08, 0.05, out); peak = Math.max(peak, out[1]); }
  assert.equal(s.state, LockState.locked);
  assert.ok(peak > 0.03, 'the re-plant lifts the foot');
  assert.ok(Math.abs(out[0] - 0.1) < 1e-9 && out[1] === 0);
});

test('hysteresis yields exactly four one-shot transfers and releases previous locks after load', () => {
  const t = createTransfer();
  let starts = 0;
  for (const [y, bark, branch] of [[0, false, false], [0.31, true, false], [0.34, true, false], [0.29, true, false], [3, false, true], [3, true, false], [0.29, false, false], [0, false, false]] as const) {
    for (let i = 0; i < 60; i++) {
      const next = stableSupport(t, y, bark, branch);
      if (stepTransfer(t, next, 4, 1 / 60, false)) {
        starts++;
        assert.equal(t.lead < 2, starts <= 2);
        assert.equal(t.phase, 'reach'); assert.equal(t.load, 0);
      }
      if (t.phase === 'load') { assert.equal(t.weight, 1); assert.equal(t.hold, 1); }
    }
    assert.equal(t.mask, 0);
  }
  assert.equal(starts, 4);
  assert.equal(stepTransfer(t, 'branch', 5, 0.1, true), false);
  assert.equal(t.mask, 0);
});

// ---------------------------------------------------------------------------
// C2-B gait refinements (PLAN-FABLE-CHAR-MOTION §1.5, gates GK-6 to GK-10). The refined gait is drawn with
// PoseCtx.gaitV2 and locks created with RELEASE_TAU; without them every clip and lock is what it was (the layer's
// golden rows in render-motion pin that).
// ---------------------------------------------------------------------------
const ctx = (over: Partial<PoseCtx>): PoseCtx => ({ t: 0, time: 0, phase: 0, speedU: 1.2, freq: 0, seed: 0.3, stage: 'adult', male: true, age: 24, injury: 0, mood: 'calm', energy: 1, vocal: null, hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 99, tsize: 1, role: 0, inTree: false, wet: 0, stride: 0, lp: 0.6, lapse: 0, settle: 0, pb: new Float32Array(15), hasBones: false, pairT: 0, side: 1, ...over });
const WALK_DUTY = 0.62;
/** Footfall offset of limb l in the walk clip (poses.ts quadGait). */
const walkOff = (l: number, lp: number) => (l === 0 ? lp : l === 1 ? (lp + 0.5) % 1 : l === 2 ? 0 : 0.5);

test('release decay: RELEASE_TAU is 0.12 s for the C2 contact pass; a lock made without one keeps the decay of before', () => {
  assert.equal(RELEASE_TAU, 0.12);
  assert.equal(createLock().tau, RELEASE_TAU_V1);
  assert.equal(createLock(RELEASE_TAU).tau, 0.12);
  for (const tau of [RELEASE_TAU_V1, RELEASE_TAU]) {
    const s = createLock(tau), out = [0, 0, 0];
    stepLock(s, true, 0, 0, 0, 1 / 60, 1, 0, out);
    stepLock(s, true, 0.05, 0, 0, 1 / 60, 1, 0, out);      // 5 cm of drift held by the lock
    stepLock(s, false, 0.05, 0, 0, tau, 1, 0, out);        // one time constant after lift-off
    assert.ok(Math.abs(out[0] - (0.05 - 0.05 * Math.exp(-1))) < 1e-12, `tau ${tau}: ${out[0]}`);
  }
});

test('stepLock end offset: the lock pins the contact, adds the offset back, and is the identity without it', () => {
  const a = createLock(RELEASE_TAU), b = createLock(RELEASE_TAU), oa = [0, 0, 0], ob = [0, 0, 0], e = new Float64Array(6);
  // Same contact path; b's pose target also carries a 3 cm forward and 1 cm down move of the wrist about it.
  for (let i = 0; i < 40; i++) {
    const x = 0.002 * i, ex = 0.03 * i / 40, ey = -0.01 * i / 40;
    e[3] = ex; e[4] = ey;
    stepLock(a, true, x, 0, 0, 1 / 60, 0.05, 0.02, oa);
    stepLock(b, true, x + ex, ey, 0, 1 / 60, 0.05, 0.02, ob, e, 3);
    assert.equal(a.replants, b.replants);
    assert.ok(Math.abs(ob[0] - ex - oa[0]) < 1e-12 && Math.abs(ob[1] - ey - oa[1]) < 1e-12 && ob[2] === oa[2]);
  }
  // Without an offset the result equals a call that never had the argument.
  const c = createLock(), d = createLock(), oc = [0, 0, 0], od = [0, 0, 0];
  for (let i = 0; i < 30; i++) {
    stepLock(c, i % 9 < 6, 0.01 * i, 0.002 * i, -0.003 * i, 1 / 60, 0.04, 0.02, oc);
    stepLock(d, i % 9 < 6, 0.01 * i, 0.002 * i, -0.003 * i, 1 / 60, 0.04, 0.02, od, new Float64Array(3));
    assert.deepEqual(oc, od);
  }
});

test('early-peak swing: the curve of the plan, ends where the stance does, peaks early', () => {
  const o = { dy: 0, dz: 0 };
  for (let i = 0; i <= 100; i++) {
    const s = i / 100, sk = s * (1.6 - 0.6 * s);
    swingCurve(s, 0.07, 0.4, o);
    assert.ok(Math.abs(o.dy - 0.07 * Math.sin(Math.PI * sk)) < 1e-15);
    assert.ok(Math.abs(o.dz - 0.4 * (-0.5 + s ** 3 * (10 - 15 * s + 6 * s * s))) < 1e-15);
  }
  swingCurve(0, 0.07, 0.4, o); assert.ok(Math.abs(o.dy) < 1e-15 && o.dz === -0.2);
  swingCurve(1, 0.07, 0.4, o); assert.ok(Math.abs(o.dy) < 1e-15 && Math.abs(o.dz - 0.2) < 1e-15);
  let peak = 0, at = 0;
  for (let i = 0; i <= 1000; i++) { swingCurve(i / 1000, 1, 1, o); if (o.dy > peak) { peak = o.dy; at = i / 1000; } }
  assert.ok(at > 0.3 && at < 0.37, `lift peaks at s = ${at}, before mid-swing`);
});

test('GK-8: swing clearance is at least 15 mm at s = 0.25, measured on the rig for every limb', () => {
  // Clearance: the lowest digit probe of the swinging hand or foot above the body's lowest point (a planted limb). In
  // the gait that grips the ground: time-lapse lowers the swing on purpose and unlocks the feet (gait.ts). (The gait of
  // before C2 had 0 mm here for the feet: the swing pitched them toes down onto the level of the planted soles.)
  const PROBE: Record<number, [number, number, number, number, number][]> = {
    0: [[B.fingL2, 0, 0, 0, 0.016], [B.fingL2, 0, -0.035, 0, 0.012], [B.handL, 0, -0.05, 0, 0.03]],
    1: [[B.fingR2, 0, 0, 0, 0.016], [B.fingR2, 0, -0.035, 0, 0.012], [B.handR, 0, -0.05, 0, 0.03]],
    2: [[B.footL, 0, -0.035, -0.045, 0.022], [B.toeL, 0, -0.01, 0.06, 0.012]],
    3: [[B.footR, 0, -0.035, -0.045, 0.022], [B.toeR, 0, -0.01, 0.06, 0.012]],
  };
  const fk = createFK(), pose = createPose(), w = new Pw().bind(pose), T = new Float32Array(3);
  for (const size of [0.9, 1.45]) for (const lapse of [0]) for (const u of [0.6, 1.2, 1.8, 2.4]) {
    const m = createMorph(); m.size = size;
    const g = solveGait(GAITS.walk, u, Regime.natural, { f: 0, stride: 0, regime: Regime.natural });
    for (let l = 0; l < 4; l++) {
      const phase = (walkOff(l, 0.6) + WALK_DUTY + 0.25 * (1 - WALK_DUTY)) % 1;
      w.reset(); CLIPS.walk(w, ctx({ gaitV2: true, phase, speedU: u, stride: g.stride, freq: g.f, lapse }));
      assert.equal(pose.v[PI.contact + l], 0, 'the limb swings');
      solveFK(pose, m, fk);
      const ground = lowestPoint(fk, m);
      let low = Infinity;
      for (const [bone, x, y, z, r] of PROBE[l]) { bonePoint(fk, m, bone, x, y, z, T); low = Math.min(low, T[1] - r * size); }
      assert.ok(low - ground >= 0.015, `size ${size}, lapse ${lapse}, u ${u}, limb ${l}: clearance ${((low - ground) * 1000).toFixed(1)} mm`);
    }
  }
});

test('GK-7: knuckle roll, the plan\'s formula, and the contact point holds through the roll on the rig (at most 0.5 mm)', () => {
  // The formula: with the wrist→knuckle axis at KNUCKLE_REST, the wrist drops by Lknuckle·(cos(0.3868) − cos(mcp)).
  const r = { pitch: 0, mcp: 0, dy: 0, dz: 0 };
  for (let i = 0; i <= 20; i++) {
    const p = i / 20, mcp = 0.3868 + 0.25 * smoothstep(0.3, 0.95, p);
    assert.equal(knuckleMcp(p), mcp);
    knuckleRoll(p, KNUCKLE_LEN, r, KNUCKLE_REST);
    assert.ok(Math.abs(r.dy + KNUCKLE_LEN * (Math.cos(0.3868) - Math.cos(mcp))) < 1e-15);
    // Rigid: the knuckle, wrist + L·(0, −cos θ, −sin θ), does not move.
    knuckleRoll(p, KNUCKLE_LEN, r, 0);
    const th = r.pitch;
    assert.ok(Math.abs(r.dy - KNUCKLE_LEN * Math.cos(th) + KNUCKLE_LEN) < 1e-15 && Math.abs(r.dz - KNUCKLE_LEN * Math.sin(th)) < 1e-15);
  }
  // On the rig: the knuckle contact of a walking adult in world space (the body moves stride × size per cycle), over
  // the part of the stance where the arm reaches its target exactly (at the stance's two ends it does not yet: the
  // girdle solve of C2-A brings the shoulder to it).
  const m = createMorph(); m.size = 1.45;
  const fk = createFK(), pose = createPose(), w = new Pw().bind(pose), T = new Float32Array(3);
  for (const u of [0.8, 1.2]) {
    const g = solveGait(GAITS.walk, u, Regime.natural, { f: 0, stride: 0, regime: Regime.natural });
    let x0 = NaN, y0 = 0, z0 = 0, worst = 0, first = 1, last = 0, rolled = 0;
    for (let i = 0; i <= 200; i++) {
      const sp = i / 200 * 0.999, phase = (0.6 + sp * WALK_DUTY) % 1;
      w.reset(); CLIPS.walk(w, ctx({ gaitV2: true, phase, speedU: u, stride: g.stride, freq: g.f }));
      solveFK(pose, m, fk);
      const o = PI.ik + LIMB.armL * 5, err = Math.hypot(fk.p[B.handL * 3] - pose.v[o] * m.size, fk.p[B.handL * 3 + 1] - pose.v[o + 1] * m.size, fk.p[B.handL * 3 + 2] - pose.v[o + 2] * m.size);
      if (err > 1e-5) continue;
      first = Math.min(first, sp); last = Math.max(last, sp); rolled = Math.max(rolled, pose.v[B.handL * 3]);
      bonePoint(fk, m, B.fingL2, 0, -0.035, 0, T);
      const z = T[2] + g.stride * m.size * sp * WALK_DUTY;
      if (Number.isNaN(x0)) { x0 = T[0]; y0 = T[1]; z0 = z; }
      worst = Math.max(worst, Math.hypot(T[0] - x0, T[1] - y0, z - z0));
    }
    assert.ok(first <= 0.35 && last >= 0.8, `u ${u}: the arm reaches from ${first} to ${last} of the stance`);
    assert.ok(rolled > 0.15, `u ${u}: the hand rolls ${rolled} rad in that window`);
    assert.ok(worst <= 0.0005, `u ${u}: the knuckle moves ${(worst * 1000).toFixed(3)} mm`);
  }
});

test('heel-off: the foot pitches 0.35·smoothstep(0.6, 1, p) about the ball, which holds on the rig', () => {
  const a = { dy: 0, dz: 0 };
  for (let i = 0; i <= 20; i++) {
    const p = i / 20, phi = heelOff(p);
    assert.equal(phi, 0.35 * smoothstep(0.6, 1, p));
    heelOffAnkle(phi, a);
    // ankle + R(phi)·(ball − ankle) is the ball.
    const c = Math.cos(phi), s = Math.sin(phi);
    assert.ok(Math.abs(a.dy + BALL_Y * c - BALL_Z * s - BALL_Y) < 1e-15 && Math.abs(a.dz + BALL_Y * s + BALL_Z * c - BALL_Z) < 1e-15);
  }
  assert.ok(heelOff(0.6) === 0 && heelOff(1) === 0.35);
  // On the rig: the ball of the foot relative to the ankle target's path without the heel-off (the walk sweeps the
  // feet at 0.95 of the hands' sweep, which the world lock takes up; that is not part of this).
  const m = createMorph(); m.size = 1.45;
  const fk = createFK(), pose = createPose(), w = new Pw().bind(pose), T = new Float32Array(3), E = new Float64Array(3);
  const g = solveGait(GAITS.walk, 1.2, Regime.natural, { f: 0, stride: 0, regime: Regime.natural });
  let ref: number[] | null = null, worst = 0, lifted = 0;
  for (let i = 0; i <= 100; i++) {
    const sp = 0.5 + 0.499 * i / 100;
    w.reset(); CLIPS.walk(w, ctx({ gaitV2: true, phase: sp * WALK_DUTY, speedU: 1.2, stride: g.stride, freq: g.f }));
    solveFK(pose, m, fk);
    stanceEnd(false, true, sp, 0, 1, E);
    const o = PI.ik + LIMB.legL * 5;
    assert.ok(Math.hypot(fk.p[B.footL * 3] - pose.v[o] * m.size, fk.p[B.footL * 3 + 1] - pose.v[o + 1] * m.size, fk.p[B.footL * 3 + 2] - pose.v[o + 2] * m.size) < 1e-4, 'the leg reaches');
    bonePoint(fk, m, B.toeL, 0, 0, 0, T);
    const rel = [T[0] - pose.v[o] * m.size, T[1] - (pose.v[o + 1] - E[1]) * m.size, T[2] - (pose.v[o + 2] - E[2]) * m.size];
    ref ??= rel;
    worst = Math.max(worst, Math.hypot(rel[0] - ref[0], rel[1] - ref[1], rel[2] - ref[2]));
    lifted = Math.max(lifted, E[1] * m.size);
  }
  assert.ok(lifted > 0.06, `the ankle rises ${lifted} m by lift-off`);
  assert.ok(worst <= 0.0005, `the ball moves ${(worst * 1000).toFixed(3)} mm`);
});

test('stance end fades through the first 35% of the swing: no snap at lift-off', () => {
  const E = new Float64Array(3), F = new Float64Array(3);
  for (const arm of [true, false]) {
    stanceEnd(arm, true, 1, 0, 1, E); stanceEnd(arm, false, 1, 0, 1, F);
    assert.deepEqual([...E], [...F], 'lift-off equals the end of the stance');
    stanceEnd(arm, false, 1, 0.35, 1, F); assert.deepEqual([...F], [0, 0, 0]);
    stanceEnd(arm, true, 0, 0, 1, F); assert.deepEqual([...F], [0, 0, 0], 'touchdown is flat');
    stanceEnd(arm, true, 0.8, 0, 0, F); assert.deepEqual([...F], [0, 0, 0], 'k = 0 is none');
  }
});

test('GK-9: speed scale k = clamp(speedU / 1.2, 0.3, 1.4); lateral sway at 1.4 is at least 1.8 times the sway at 0.3', () => {
  assert.equal(speedScale(0), 0.3); assert.equal(speedScale(1.2), 1); assert.equal(speedScale(9), 1.4);
  const pose = createPose(), w = new Pw().bind(pose);
  const sway = (u: number, v2: boolean) => {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < 64; i++) { w.reset(); CLIPS.walk(w, ctx({ gaitV2: v2, phase: i / 64, speedU: u, stride: 0.5 })); lo = Math.min(lo, pose.v[PI.root]); hi = Math.max(hi, pose.v[PI.root]); }
    return hi - lo;
  };
  const fast = sway(1.68, true), slow = sway(0.36, true);
  assert.ok(fast >= 1.8 * slow, `sway ${fast} at k 1.4 against ${slow} at k 0.3`);
  assert.ok(Math.abs(fast / slow - 1.4 / 0.3) < 1e-6);
  assert.ok(Math.abs(sway(1.2, true) - sway(1.2, false)) < 1e-12, 'k = 1 is the walk of before');
});

test('GK-10: turn bank within 0.01 rad of clamp(0.5·atan(v·turnRate / 9.81), −0.18, 0.18); acceleration pitch and load roll', () => {
  for (const v of [0, 0.5, 1.2, 3, 8]) for (const w of [-3, -1, -0.2, 0, 0.4, 1.5, 3]) {
    const want = Math.max(-0.18, Math.min(0.18, 0.5 * Math.atan(v * w / 9.81)));
    assert.ok(Math.abs(turnBank(v, w) - want) <= 0.01);
    assert.ok(Math.sign(turnBank(v, w)) === Math.sign(v * w) || v * w === 0);
  }
  assert.equal(turnBank(8, 3), 0.18); assert.equal(turnBank(8, -3), -0.18);
  assert.equal(accelPitchTarget(100), 0.15); assert.equal(accelPitchTarget(-100), -0.15);
  assert.ok(Math.abs(accelPitchTarget(2) - 0.6 * Math.atan(2 / 9.81)) < 1e-15);
  // The spring reaches half its target in ACCEL_PITCH_HALF_LIFE at any frame rate.
  const st = new Float64Array(1);
  for (const steps of [4, 7, 17]) {
    st[0] = 0;
    for (let i = 0; i < steps; i++) stepAccelPitch(st, 0, 2, ACCEL_PITCH_HALF_LIFE / steps);
    assert.ok(Math.abs(st[0] - 0.5 * accelPitchTarget(2)) < 1e-12, `${steps} steps: ${st[0]}`);
  }
  st[0] = 0.1; stepAccelPitch(st, 0, 2, 0); assert.equal(st[0], 0.1);
  st[0] = 0; for (let i = 0; i < 600; i++) stepAccelPitch(st, 0, 50, 1 / 60);
  assert.ok(Math.abs(st[0] - 0.15) < 1e-9, 'bounded at 0.15 rad');
  assert.equal(loadRoll(1, 0), 0.04); assert.equal(loadRoll(0.5, 0.5), 0); assert.equal(loadRoll(0, 1), -0.04);
  // In the refined walk the chest rolls toward the side with more limbs down.
  const pose = createPose(), w = new Pw().bind(pose), base = createPose(), wb = new Pw().bind(base);
  let agree = 0, n = 0;
  for (let i = 0; i < 64; i++) {
    const phase = i / 64;
    w.reset(); CLIPS.walk(w, ctx({ gaitV2: true, phase, stride: 0.5 })); wb.reset(); CLIPS.walk(wb, ctx({ phase, stride: 0.5 }));
    const roll = pose.v[B.chest * 3 + 2] - base.v[B.chest * 3 + 2];   // speedU 1.2: k = 1, so only the load roll differs
    const left = pose.v[PI.contact] + pose.v[PI.contact + 2], right = pose.v[PI.contact + 1] + pose.v[PI.contact + 3];
    if (left !== right) { n++; if (Math.sign(roll) === Math.sign(left - right) || Math.abs(roll) < 0.004) agree++; }
  }
  assert.ok(n > 10 && agree / n > 0.8, `${agree} of ${n} uneven moments roll toward the loaded side`);
});

test('swing re-plan: the contract\'s landing windows, and a re-planned arc that clears both ends', () => {
  const s = 1.45;
  assert.equal(planSwing(0, s), SwingPlan.plant);
  assert.equal(planSwing(0.22 * s, s), SwingPlan.plant);
  assert.equal(planSwing(0.2201 * s, s), SwingPlan.replan);
  assert.equal(planSwing(-0.2201 * s, s), SwingPlan.replan);
  assert.equal(planSwing(0.35 * s, s), SwingPlan.replan);
  assert.equal(planSwing(0.3501 * s, s), SwingPlan.none);
  assert.equal(planSwing(-0.6 * s, s), SwingPlan.replan);
  assert.equal(planSwing(-0.6001 * s, s), SwingPlan.none);
  assert.equal(planSwing(NaN, s), SwingPlan.none);
  assert.equal(REPLAN_STEP, 0.22);
  for (const [y0, y1] of [[0, 0.4], [0.4, 0], [0, -0.8], [0.1, 0.1]]) {
    assert.ok(Math.abs(replanSwing(0, y0, y1, 0.05) - y0) < 1e-12 && Math.abs(replanSwing(1, y0, y1, 0.05) - y1) < 1e-12);
    let peak = -Infinity;
    for (let i = 0; i <= 2000; i++) peak = Math.max(peak, replanSwing(i / 2000, y0, y1, 0.05));
    assert.ok(peak >= Math.max(y0, y1) + 0.05 - 1e-9, `${y0} → ${y1}: peak ${peak}`);
  }
});

/** A walk drawn and locked as the C2 contact pass does (gaitV2, RELEASE_TAU, stanceEnd's offset into stepLock), or as
 * the layer does today (v2 false). Heading turns at turnAmp·sin(0.7 t); bumps (±4 cm, 0.7 m) lift the contacts. */
function walkReplants(v: number, turnAmp: number, hz: number, bumps: boolean, v2: boolean): number {
  const s = 1.45, dt = 1 / hz, pose = createPose(), w = new Pw().bind(pose), c = ctx({ gaitV2: v2 }), g: GaitSolve = { f: 0, stride: 0, regime: Regime.natural };
  const locks = [0, 1, 2, 3].map(() => createLock(v2 ? RELEASE_TAU : undefined)), out = [0, 0, 0], E = new Float64Array(3), EW = new Float64Array(3);
  let bx = 0, bz = 0, h = 0, phase = 0, strides = 0, replants = 0;
  for (let i = 0; i < 40 * hz; i++) {
    const t = i * dt, d = v * dt;
    h += turnAmp * Math.sin(t * 0.7) * dt; bx += Math.sin(h) * d; bz += Math.cos(h) * d;
    solveGait(GAITS.walk, v / s, g.regime, g);
    const np = advancePhase(phase, d / s, g, dt); if (np < phase) strides++; phase = np;
    c.phase = phase; c.stride = g.stride; c.freq = g.f; c.speedU = v / s; c.lp = limbPhase(0.3, strides + phase); c.t = c.time = t;
    w.reset(); CLIPS.walk(w, c);
    for (let l = 0; l < 4; l++) {
      const o = PI.ik + l * 5, x = pose.v[o] * s, z = pose.v[o + 2] * s, cs = Math.cos(h), sn = Math.sin(h);
      const wx = bx + x * cs + z * sn, wz = bz - x * sn + z * cs, wy = pose.v[o + 1] * s + (bumps ? 0.04 * Math.sin(2 * Math.PI * wx / 0.7) : 0);
      const p = ((phase - walkOff(l, c.lp)) % 1 + 1) % 1, st = p < WALK_DUTY;
      stanceEnd(l < 2, st, st ? p / WALK_DUTY : 1, st ? 0 : (p - WALK_DUTY) / (1 - WALK_DUTY), v2 ? 1 : 0, E);
      const before = locks[l].replants;
      EW[0] = E[2] * s * sn; EW[1] = E[1] * s; EW[2] = E[2] * s * cs;   // stanceEnd's offset, body → world
      stepLock(locks[l], pose.v[PI.contact + l] > 0.5, wx, wy, wz, dt, 0.14 * s, 0.05 * s, out, EW);
      replants += locks[l].replants - before;
    }
  }
  return replants;
}

test('GK-6: re-plants on flat ground no more than the recorded baseline, on bumps at most 1.5 times it (30, 60, 144 Hz)', () => {
  // The baseline is the gait and lock of before C2, walked on the same paths. Straight and weaving paths (turns up to
  // 0.6 rad/s) at four speeds. (Measured beyond these fixtures: a tight turn of 1.2 rad/s at 0.8 m/s re-plants 30 times
  // in 60 s against 18 before, 4 against 0 at 1.2 m/s: the longer RELEASE_TAU carries more of the last stance's drift
  // into the next touchdown. The knuckle roll and heel-off add none once their offset reaches stepLock.)
  for (const v of [0.8, 1.2, 1.8, 2.4]) for (const turn of [0, 0.6]) for (const hz of [30, 60, 144]) {
    const base = walkReplants(v, turn, hz, false, false);
    const flat = walkReplants(v, turn, hz, false, true), bumps = walkReplants(v, turn, hz, true, true);
    assert.ok(flat <= base, `${v} m/s, turn ${turn}, ${hz} Hz: ${flat} re-plants against a baseline of ${base}`);
    assert.ok(bumps <= Math.max(1.5 * base, flat), `${v} m/s, turn ${turn}, ${hz} Hz: ${bumps} on bumps against ${base}`);
  }
});

test('refined gait is deterministic and the C2 modules draw nothing from Math.random', () => {
  const a = createPose(), b = createPose(), wa = new Pw().bind(a), wb = new Pw().bind(b);
  for (const clip of ['walk', 'sneak', 'gallop', 'swagger', 'climb', 'clamber']) for (let i = 0; i < 16; i++) {
    wa.reset(); CLIPS[clip](wa, ctx({ gaitV2: true, phase: i / 16, stride: 0.5, t: i, time: i }));
    wb.reset(); CLIPS[clip](wb, ctx({ gaitV2: true, phase: i / 16, stride: 0.5, t: i, time: i }));
    assert.deepEqual(a.v, b.v, clip);
  }
  for (const f of ['gait.ts', 'poses.ts', 'pace.ts', 'patrol.ts', 'perch.ts', 'tree-index.ts', 'cling.ts', 'leap.ts']) {
    assert.ok(!/Math\.random/.test(readFileSync(new URL(`../src/render/creatures/${f}`, import.meta.url), 'utf8')), `${f} has no Math.random`);
  }
});

/** Bytes a hot loop allocates per call, measured in a child process with a 1 MiB new space: the heap's growth plus a
 * mebibyte for every collection, over `n` calls after a warm-up. `setup` defines `run(n)`. */
export function allocPerCall(setup: string, n = 1e7): number {
  const code = `import { PerformanceObserver } from 'node:perf_hooks';\n${setup}\nrun(${n / 5});\nglobalThis.gc(); globalThis.gc();\nlet gcs = 0; const obs = new PerformanceObserver(l => { gcs += l.getEntries().length; }); obs.observe({ entryTypes: ['gc'] });\nconst h0 = process.memoryUsage().heapUsed; run(${n}); const h1 = process.memoryUsage().heapUsed;\nawait new Promise(r => setTimeout(r, 20)); obs.disconnect();\nconsole.log(JSON.stringify({ grow: h1 - h0, gcs }));`;
  const r = spawnSync(process.execPath, ['--expose-gc', '--max-semi-space-size=1', '--import', 'tsx', '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const p = JSON.parse(r.stdout.trim().split('\n').pop()!) as { grow: number; gcs: number };
  return (Math.max(0, p.grow) + p.gcs * 1048576) / n;
}

test('the C2 gait helpers allocate nothing per call; the end offset adds nothing to stepLock', () => {
  const HEAD = `const G = await import('./src/render/creatures/gait.ts');
const o = { dy: 0, dz: 0 }, r = { pitch: 0, mcp: 0, dy: 0, dz: 0 }, E = new Float64Array(3), A = new Float64Array(1), sink = new Float64Array(1);`;
  for (const call of ['G.swingCurve(s, 0.07, 0.4, o)', 'G.knuckleRoll(s, G.KNUCKLE_LEN, r)', 'G.heelOffAnkle(0.35 * s, o)', 'G.stanceEnd((i & 1) === 0, (i & 2) === 0, s, s, 1, E)',
    'G.stepAccelPitch(A, 0, s, 1 / 60)', 'acc += G.speedScale(s * 2)', 'acc += G.turnBank(s * 3, 1 - s)', 'acc += G.loadRoll(s, 1 - s)', 'acc += G.planSwing(s - 0.5, 1.45)',
    'acc += G.replanSwing(s, 0, 0.4, 0.05)', 'acc += G.heelOff(s)', 'acc += G.knuckleMcp(s)']) {
    const per = allocPerCall(`${HEAD}\nfunction run(n) { let acc = 0; for (let i = 0; i < n; i++) { const s = (i % 997) / 997; ${call}; } sink[0] = acc; }`);
    // (A boxed number is 16 B, so anything under 1 B a call is the warm-up's own compilation spread over the calls.)
    assert.ok(per < 1, `${call}: ${per.toFixed(3)} B a call`);
  }
  // stepLock is not inlined, so the numbers handed to it are boxed by its caller (as before C2); the offset must not add.
  const lock = (args: string) => allocPerCall(`const G = await import('./src/render/creatures/gait.ts');
const out = new Float64Array(3), E = new Float64Array(3), L = G.createLock(G.RELEASE_TAU); E[1] = 0.01; E[2] = 0.02;
function run(n) { for (let i = 0; i < n; i++) { const s = (i % 997) / 997; G.stepLock(L, (i % 50) < 30, s, s * 0.1, s * 0.5, 1 / 60, 0.2, 0.07, out${args}); } }`);
  const plain = lock(''), offset = lock(', E, 0');
  assert.ok(offset - plain < 1, `${offset.toFixed(2)} B a call with the offset against ${plain.toFixed(2)} without`);
});
