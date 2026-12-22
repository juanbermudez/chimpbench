import assert from 'node:assert/strict';
import test from 'node:test';
import { Matrix4, Vector3 } from 'three';
import { GAITS, LockState, Regime, advancePhase, createLock, footfallOffsets, footfallOrder, limbPhase, solveGait, stepLock, type GaitSolve } from '../src/render/creatures/gait';
import { createTransfer, stableSupport, stepTransfer } from '../src/render/creatures';
import { CLIPS, Pw, type PoseCtx } from '../src/render/creatures/poses';
import { B, BIND, PI, RENDER_SCALE, ROW_TEXELS, bonePoint, computeMorph, createFK, createMorph, createPose, lowestPoint, solveFK } from '../src/render/creatures/rig';
import type { Chimp } from '../src/types';
import { createStage } from './helpers/creature-stage';

const g = (): GaitSolve => ({ f: 0, stride: 0, regime: Regime.natural });

test('grounded gait keeps loaded knuckles and soles on the same patch of ground through weight transfer', () => {
  const morph = createMorph(), pose = createPose(), fk = createFK(), w = new Pw().bind(pose);
  computeMorph({ age: 24, sex: 'male' } as Chimp, morph);
  const ctx: PoseCtx = {
    t: 0, time: 0, phase: 0, speedU: 0, freq: 0, stride: 0, lp: 0.6, lapse: 0, settle: 0,
    seed: 0.3, stage: 'adult', male: true, age: 24, injury: 0, mood: 'calm', energy: 1, vocal: null,
    hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 99, tsize: 1, role: 0, inTree: false, wet: 0,
    pb: new Float32Array(15), hasBones: false, pairT: 0, side: 1,
  };
  const point = new Float32Array(3);
  const digits = [B.fingL2, B.fingR2, B.toeL, B.toeR];
  function sample(clip: string, cycles: number, groundedGait: boolean) {
    CLIPS[clip](w.reset(), { ...ctx, phase: cycles % 1, groundedGait });
    solveFK(pose, morph, fk);
    const ground = lowestPoint(fk, morph);
    const travel = cycles * ctx.stride * morph.size;
    return digits.map((bone, l) => {
      // The same underside probes the renderer uses for its whole-body ground snap.
      bonePoint(fk, morph, bone, 0, l < 2 ? 0 : -0.01, l < 2 ? 0 : 0.06, point);
      return { x: point[0], y: point[1] - (l < 2 ? 0.016 : 0.012) * morph.size - ground, z: point[2] + travel };
    });
  }
  assert.ok(sample('stand', 0, false)[2].y > 0.04, 'the original adult stance leaves the hind foot above the floor');
  for (const p of sample('stand', 0, true)) assert.ok(Math.abs(p.y) <= 0.001, `standing gap ${p.y} m`);
  for (const [clip, age, speed] of [['walk', 24, 0.8], ['walk', 24, 1.8], ['walk', 7, 1.8], ['sneak', 24, 0.9]] as const) {
    computeMorph({ age, sex: 'male' } as Chimp, morph);
    const gait = solveGait(GAITS[clip], speed, Regime.natural, g(), morph.len[B.thighL]);
    ctx.speedU = speed; ctx.stride = gait.stride; ctx.freq = gait.f;
    ctx.age = age; ctx.stage = age === 7 ? 'juvenile' : 'adult';
    const planted = new Map<number, { x: number; y: number; z: number }>();
    // Two cycles cover stances that straddle the phase wrap. No world locks to hide a sliding target.
    for (let i = 0; i < 400; i++) {
      const cycles = i / 200;
      CLIPS[clip](w.reset(), { ...ctx, phase: cycles % 1 });
      const contacts = pose.v.slice(PI.contact, PI.contact + 4);
      const points = sample(clip, cycles, true);
      assert.deepEqual(pose.v.slice(PI.contact, PI.contact + 4), contacts);
      for (const [l, p] of points.entries()) {
        if (!contacts[l]) { planted.delete(l); continue; }
        const start = planted.get(l) ?? p;
        planted.set(l, start);
        const drift = Math.hypot(p.x - start.x, p.y - start.y, p.z - start.z);
        assert.ok(Math.abs(p.y) <= 0.001 && drift <= 0.001, `${clip} age ${age}, speed ${speed}, cycle ${cycles}, limb ${l}, gap ${p.y}, drift ${drift} m`);
      }
    }
    const duty = GAITS[clip].duty;
    for (const [l, offset] of [ctx.lp, (ctx.lp + 0.5) % 1, 0, 0.5].entries()) {
      const phase = offset + duty + 0.25 * (1 - duty);
      const gap = sample(clip, phase, true)[l].y;
      assert.equal(pose.v[PI.contact + l], 0);
      assert.ok(gap >= 0.015, `limb ${l} clears the floor by ${gap} m at quarter swing`);
      ctx.settle = 0.91;
      const stopped = sample(clip, phase, true)[l].y;
      assert.equal(pose.v[PI.contact + l], 1);
      assert.ok(Math.abs(stopped) <= 0.001, `limb ${l} stopped with a gap of ${stopped} m`);
      ctx.settle = 0;
    }
  }
  ctx.inTree = true;
  for (const clip of ['stand', 'walk', 'sneak', 'clamber']) {
    CLIPS[clip](w.reset(), ctx);
    const original = pose.v.slice();
    CLIPS[clip](w.reset(), { ...ctx, groundedGait: true });
    assert.deepEqual(pose.v, original, `${clip} in a tree keeps its branch pose`);
  }
});

for (const [clip, fps, speed] of [['walk', 30, 1.8], ['walk', 24, 2.2], ['sneak', 24, 1.4]] as const) {
  test(`grounded ${clip} at ${fps} fps keeps support through fast swings in the final skinning rows`, t => {
    const stage = createStage({ groundedGait: true, groundHeight: () => 0 });
    t.after(() => stage.dispose());
    const { world, camera, frame, layer } = stage;
    // One adult on a straight path, with the same four ticks per second and playback delay as the stage.
    const c = world.chimps[0];
    world.chimps = [c]; world.interactions = [];
    c.action = clip === 'walk' ? 'travel' : 'patrol';
    c.position = [0, 0, -3]; c.heading = 0; c.appearance!.build = 0.5;
    const digits = [B.fingL2, B.fingR2, B.toeL, B.toeR];
    const planted = new Map<number, Vector3>();
    const swings = [0, 0, 0, 0];
    const matrix = new Matrix4();
    for (let i = 0; i <= 6 * fps; i++) {
      const elapsed = i / fps, tick = Math.floor(4 * elapsed);
      world.time = 10 + tick * 15 / 3600;
      c.position[2] = -3 + tick * speed * RENDER_SCALE / 4;
      camera.position.set(3, 1.8, c.position[2]);
      camera.lookAt(0, 0.65, c.position[2] - 0.5); camera.updateMatrixWorld();
      frame.dt = 1 / fps; frame.elapsed = elapsed; frame.subTick = 4 * elapsed - tick;
      layer.update(frame);
      if (elapsed < 2) continue; // Let the initial stand-to-walk blend finish.
      const a = stage.anim(c.id), row = stage.rows();
      assert.equal(a.clip, clip);
      assert.ok(a.planted);
      for (const [l, bone] of digits.entries()) {
        const p = new Vector3().fromArray(BIND, 3 * bone);
        if (l >= 2) { p.y -= 0.01; p.z += 0.06; }
        p.applyMatrix4(matrix.fromArray(row, a.slot * ROW_TEXELS * 4 + 16 * bone));
        p.y -= (l < 2 ? 0.016 : 0.012) * a.morph.size;
        if (a.out.v[PI.contact + l] <= 0.5) {
          planted.delete(l);
          if (p.y > 0.025) swings[l]++;
          continue;
        }
        const anchor = planted.get(l) ?? p;
        planted.set(l, anchor);
        assert.ok(Math.abs(p.y) < 0.001, `frame ${i} limb ${l} gap ${p.y} m`);
        assert.ok(anchor.distanceTo(p) < 0.001, `frame ${i} limb ${l} slid ${anchor.distanceTo(p)} m`);
      }
      assert.ok(planted.size >= 2, `frame ${i} lost support`);
    }
    assert.ok(swings.every(n => n > 0), 'each hand and foot clears the floor');
  });
}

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
