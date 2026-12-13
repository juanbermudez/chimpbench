import assert from 'node:assert/strict';
import test from 'node:test';
import { Line3, OrthographicCamera, Vector3 } from 'three';
import type { Chimp } from '../src/types';
import { captureGroomPose, groomSnapshot } from '../src/render/creatures';
import { B, LIMB, PI, bonePoint, computeMorph, createFK, createMorph, createPose, lowestPoint, solveFK, quat } from '../src/render/creatures/rig';
import { CLIPS, GROOMEE, GROOM_LAP, Pw, groomeePosture, type PoseCtx, socialPose, vocalOverlay } from '../src/render/creatures/poses';
import { createCues, stepRoll } from '../src/render/creatures/social';

// Stage W5 (docs/staging/w5-grooming.md): the grooming choreography is a stylization, so these tests hold its
// mechanics, not field numbers: the hands travel, picks to the mouth stay off, a held infant is groomed in the lap
// with the arms down, and the receiver's posture obeys the two exclusions.
const ctx = (over: Partial<PoseCtx> = {}): PoseCtx => ({
  t: 0, time: 0, phase: 0, speedU: 0, freq: 0, seed: 0.37, stage: 'adult', male: true, age: 24, injury: 0, mood: 'calm', energy: 1,
  vocal: null, hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 99, tsize: 1, role: 0, inTree: false, wet: 0, stride: 0, lp: 0.6, lapse: 0, settle: 0,
  pb: new Float32Array(15), hasBones: false, pairT: 0, side: 1, ...over,
});
const pose = createPose(), w = new Pw();
function run(clip: string, c: PoseCtx): Float32Array { w.bind(pose).reset(); CLIPS[clip](w, c); return pose.v; }
const arm = (v: Float32Array, limb: number) => [v[PI.ik + limb * 5], v[PI.ik + limb * 5 + 1], v[PI.ik + limb * 5 + 2], v[PI.ik + limb * 5 + 3]];
/** IK targets of both hands over 14 s of the pair clock in 50 ms steps (the fact-check's window), or over `seconds`. */
function sweep(c: PoseCtx, each?: (v: Float32Array) => void, seconds = 14) {
  const min = [[9, 9, 9], [9, 9, 9]], max = [[-9, -9, -9], [-9, -9, -9]], path = [0, 0];
  let last: number[][] | null = null;
  for (let i = 0; i <= seconds * 20; i++) {
    c.pairT = 100 + i * 0.05; c.t = i * 0.05; c.time = 40 + i * 0.05;
    const v = run('groom', c), hands = [arm(v, LIMB.armL), arm(v, LIMB.armR)];
    each?.(v);
    hands.forEach((h, k) => { for (let j = 0; j < 3; j++) { min[k][j] = Math.min(min[k][j], h[j]); max[k][j] = Math.max(max[k][j], h[j]); } if (last) path[k] += Math.hypot(h[0] - last[k][0], h[1] - last[k][1], h[2] - last[k][2]); });
    last = hands;
  }
  return { range: max.map((m, k) => m.map((x, j) => x - min[k][j])), min, max, path };
}

test('the groomer\'s hands travel over the partner and comb; picks to the mouth stay off', () => {
  // A seated partner 0.8 body lengths ahead, known by its root only (no posed bones).
  let jaw = 0;
  // (Stage W12: a groomer's time at a site is its own, 6.3 to 11.7 s; it was 9 s for every groomer. The window is
  // 28 s here, so that it holds two changes of site whatever this groomer's time is.)
  const s = sweep(ctx({ hasTarget: true, tz: 0.8, tdist: 0.8 }), v => { jaw = Math.max(jaw, v[PI.mouth]); }, 28);
  // Before stage W5 the hands stayed within 0.02 body lengths of one height (3 cm on an adult); now the work site
  // moves over the back at least once in the window.
  assert.ok(s.range[0][1] > 0.08 && s.range[1][1] > 0.08, `both hands travel up and down the back (${s.range.map(r => r[1].toFixed(2))})`);
  assert.ok(s.path[1] > 4 * s.path[0], 'the combing hand strokes; the parting hand only shifts its hold');
  // GROOM_PICK_TO_MOUTH is off (the folded arm lifts its elbow over the head until the rig has a per-clip elbow pole):
  // the jaw only lip-smacks (a pick would open it by a further 0.22) and the combing hand stays on the partner.
  assert.ok(jaw <= 0.111, `jaw ${jaw}`);
  assert.ok(s.min[1][2] > 0.5, 'the combing hand never comes back to the face');
});

test('comb pressure lifts on the return stroke and clears when grooming ends', () => {
  const c = ctx({ hasTarget: true, hasBones: true, tz: 0.8, tdist: 0.8,
    pb: new Float32Array([0, 0.15, 0.8, 0, 0.35, 0.8, 0, 0.56, 0.8, 0, 0.72, 0.8, 0, 0.9, 0.8, -0.2, 0.57, 0.8, 0.2, 0.57, 0.8]) });
  let pull = 0, lift = 0, released = 0;
  sweep(c, () => {
    const pressure = Math.hypot(w.combX, w.combY);
    assert.ok(pressure <= 1.00001 && w.hold >= 0 && w.hold <= 1);
    if (w.combY < -0.99) pull++;
    if (w.hold === 1 && pressure < 0.01) lift++;
    if (w.hold === 0 && pressure === 0) released++;
  }, 28);
  assert.ok(pull > 20 && lift > 10 && released > 0, `${pull} pulls, ${lift} returns, ${released} site changes`);
  run('stand', c);
  assert.deepEqual([w.combX, w.combY, w.hold], [0, 0, 0]);
});

test('hold and comb wrists and palms clear the torso and shoulder capsules head-on and at both angles through full strokes', () => {
  const m = createMorph(), fk = createFK(), receiver = createFK();
  const q = new Float32Array(4), last = groomSnapshot(), tip = new Float32Array(3);
  const pt = new Vector3(), nearest = new Vector3(), eye = new Vector3();
  computeMorph({ age: 24, sex: 'male' } as Chimp, m);
  m.size = 1;
  // Rotate the same seated receiver both ways relative to the groomer. Changing
  // the projection alone would leave the 3D contact solve unchanged.
  for (const [role, yaw] of [
    [GROOMEE.sit, 0], [GROOMEE.sit, 0.6], [GROOMEE.sit, -0.6],
    [GROOMEE.present, 0.6], [GROOMEE.prone, Math.PI / 2], [GROOMEE.side, 0], [1, Math.PI],
  ]) {
    run(role === 1 ? 'groom' : 'groomee', ctx({ role, seed: 0.7, pairT: 123.4, time: 55 }));
    solveFK(pose, m, receiver);
    quat.fromEuler(q, 0, 0, yaw, 0);
    const tz = role === 1 ? 0.78 : 0.72;
    captureGroomPose(last, { bx: 0, by: 0, bz: tz, bodyQ: q, fk: receiver, morph: m, lift: -lowestPoint(receiver, m) });
    const saved = last.joints.slice();
    receiver.p.fill(NaN);
    const pb = last.joints.slice();
    for (let j = 2; j < pb.length; j += 3) pb[j] += tz;
    checkStroke(ctx({ hasTarget: true, hasBones: true, pb, tz, tdist: tz, role: role === 1 ? 1 : 0 }), `${role} yaw ${yaw}`);
    assert.deepEqual(last.joints, saved);
  }
  // Frozen carryVentral joints from the harness (infant=0.7), in the mother's body space.
  computeMorph({ age: 24, sex: 'female' } as Chimp, m);
  m.size = 1;
  const infant = new Float32Array([
    -0.05624, 0.28152, 0.08828, -0.05835, 0.32734, 0.10932, -0.06155, 0.38019, 0.13676,
    -0.06532, 0.45239, 0.17174, -0.06732, 0.47871, 0.17957,
    -0.14475, 0.44171, 0.14641, 0.01491, 0.43127, 0.18517,
  ]);
  checkStroke(ctx({ male: false, hasTarget: true, hasBones: true, pb: infant, tz: 0.24, tdist: 0.24, tsize: 0.45874544, role: GROOM_LAP }), 'lap');

  function checkStroke(c: PoseCtx, role: number | string) {
    const { pb, tz } = c;
    const joint = (i: number) => new Vector3().fromArray(pb, i);
    const capsules = [[0, 6, 0.17], [6, 9, 0.135], [15, 18, 0.09], [9, 12, 0.10]]
      .map(([a, b, r]) => ({ line: new Line3(joint(a), joint(b)), r: r * c.tsize }));
    // Check clearance in 3D once. Separately project the coat and palm into side
    // and elevated views to catch hands that never visibly reach the partner.
    const views = [[2, 0.5, 0.4], [-1, 1.5, 2]].map(([x, y, z]) => {
      const camera = new OrthographicCamera(-1, 1, 1, -1);
      camera.position.set(x, y, z); camera.lookAt(0, 0.4, tz); camera.updateMatrixWorld();
      const project = (p: Vector3) => p.project(camera).setZ(0);
      const coat = capsules.map(({ line, r }) => ({ line: new Line3(project(line.start.clone()), project(line.end.clone())), r }));
      return { project, coat, closest: [Infinity, Infinity] };
    });
    function gap(p: Vector3, surface = capsules) {
      let result = Infinity;
      for (const { line, r } of surface) result = Math.min(result, p.distanceTo(line.closestPointToPoint(p, true, nearest)) - r);
      return result;
    }
    const closest = [Infinity, Infinity], farthest = [0, 0];
    const bone = (id: number) => new Vector3().fromArray(fk.p, id * 3);
    for (let i = 0; i <= 20 * 60; i++) {
      c.pairT = 100 + i / 60;
      run('groom', c);
      solveFK(pose, m, fk);
      for (const side of [0, 1]) {
        const wrist = bone(side ? B.handR : B.handL), elbow = bone(side ? B.farmR : B.farmL);
        const knuckle = bone(side ? B.fingR : B.fingL), finger = side ? B.fingR2 : B.fingL2;
        bonePoint(fk, m, finger, 0, -0.045, 0, tip);
        const where = `role ${role}, ${side ? 'comb' : 'hold'}, frame ${i}`;
        const palm = gap(pt.lerpVectors(wrist, knuckle, 0.5));
        for (const v of views) v.closest[side] = Math.min(v.closest[side], gap(v.project(eye.copy(pt)), v.coat));
        const wristGap = gap(wrist);
        assert.ok(wristGap > 0.04, `${where} wrist clearance ${wristGap}`);
        assert.ok(palm > 0.025, `${where} palm clearance ${palm}`);
        assert.ok(gap(knuckle) > 0.02, where);
        assert.ok(Math.min(gap(pt.fromArray(tip)), gap(bone(finger))) > 0.01, where);
        for (let j = 0; j < 10; j++) assert.ok(gap(pt.lerpVectors(elbow, wrist, j / 10)) > 0.04, where);
        closest[side] = Math.min(closest[side], palm);
        farthest[side] = Math.max(farthest[side], palm);
      }
    }
    for (const d of closest) assert.ok(d < 0.085, `role ${role} never reaches the coat (${d})`);
    for (const v of views) for (const d of v.closest) assert.ok(d < 0.045, `role ${role} projected palm misses the coat (${d})`);
    assert.ok(farthest[1] - closest[1] > 0.02, 'the comb lifts off');
  }
});

test('an infant held on the belly is groomed there: arms down in front, shorter strokes', () => {
  // The infant's root as placeCarried puts it: on the chest, about a quarter of a body length ahead and up.
  const s = sweep(ctx({ role: GROOM_LAP, male: false, hasTarget: true, tx: 0, ty: 0.3, tz: 0.24, tdist: 0.24, tsize: 0.45 }));
  for (const k of [0, 1]) {
    assert.ok(s.max[k][1] < 0.75, `hand ${k} stays below the shoulders (${s.max[k][1].toFixed(2)})`);
    assert.ok(s.min[k][2] > 0.15 && s.max[k][2] < 0.6, `hand ${k} stays in front of the belly`);
  }
  assert.ok(s.range[1][1] > 0.04, 'the combing hand moves over the infant\'s back');
  assert.equal(s.path[0], 0, 'the other hand supports the infant');
  // The same clip without a partner in reach falls back to the hands resting in front (no reach at all).
  const v = run('groom', ctx({ role: GROOM_LAP }));
  assert.ok(arm(v, LIMB.armL)[1] < 0.5 && arm(v, LIMB.armR)[1] < 0.5);
});

test('receiver postures: every one is a finite pose, and the lying ones lie', () => {
  const m = createMorph(), fk = createFK();
  for (const [name, role] of Object.entries(GROOMEE)) for (const seed of [0.1, 0.9]) {
    const v = run('groomee', ctx({ role, seed, pairT: 123.4, time: 55 }));
    assert.ok(v.every(Number.isFinite), `${name} is finite`);
    solveFK(pose, m, fk);
    const hips = fk.p[B.hips * 3 + 1], head = fk.p[B.head * 3 + 1];
    if (role === GROOMEE.prone || role === GROOMEE.side) assert.ok(head - hips < 0.25, `${name}: the head is near the hips' height (${(head - hips).toFixed(2)})`);
    else assert.ok(head - hips > 0.3, `${name}: seated, head above the hips`);
    if (role === GROOMEE.prone) {
      // Prone limbs are posed by joint angles: under IK the rig's limb poles stood the elbows and knees in the air.
      for (const limb of [LIMB.armL, LIMB.armR, LIMB.legL, LIMB.legR]) assert.equal(v[PI.ik + limb * 5 + 3], 0, 'no IK on a prone limb');
      for (const bone of [B.farmL, B.farmR, B.handL, B.handR, B.shinL, B.shinR]) assert.ok(fk.p[bone * 3 + 1] < fk.p[B.chest * 3 + 1] + 0.06, 'elbows, wrists and knees lie no higher than the back');
    }
    // A clip is a pure function of its context.
    assert.deepEqual(Array.from(run('groomee', ctx({ role, seed, pairT: 123.4, time: 55 }))), Array.from(v));
  }
});

test('receiver posture rule: shares, the ground, and the two exclusions', () => {
  const tally = new Map<number, number>();
  for (let i = 0; i < 1000; i++) { const r = groomeePosture((i + 0.5) / 1000, true, false, false); tally.set(r, (tally.get(r) ?? 0) + 1); }
  assert.deepEqual([GROOMEE.sit, GROOMEE.present, GROOMEE.prone, GROOMEE.side].map(r => tally.get(r)), [400, 200, 220, 180]);
  for (let i = 0; i < 200; i++) {
    const pick = (i + 0.5) / 200;
    // Off the ground, or with an infant on its body: never lying down.
    for (const [ground, holds] of [[false, false], [true, true], [false, true]] as const) {
      const r = groomeePosture(pick, ground, holds, false);
      assert.ok(r === GROOMEE.sit || r === GROOMEE.present, `pick ${pick} ground ${ground} holds ${holds} gave ${r}`);
    }
    // Cradling a dead infant (or groomed by the infant it holds): the plain seated posture, whatever was picked.
    assert.equal(groomeePosture(pick, true, true, true), GROOMEE.sit);
  }
  // The harness override passes the same tests.
  for (const forced of [GROOMEE.prone, GROOMEE.side, GROOMEE.present, GROOMEE.sit]) {
    assert.equal(groomeePosture(0.1, true, true, true, forced), GROOMEE.sit);
    assert.equal(groomeePosture(0.1, true, false, false, forced), forced);
  }
  assert.equal(groomeePosture(0.1, true, true, false, GROOMEE.prone), GROOMEE.present);
  assert.equal(groomeePosture(0.1, false, false, false, GROOMEE.side), GROOMEE.present);
});

test('arm raised: the hand is at the head on a folded arm, at every age', () => {
  // As brought from the prototype the arm stood straight up with the wrist 0.4 body lengths above the head bone (the
  // review of 10 October listed arms held straight up as a fault). The hand's place grows with the head, which is up
  // to 1.75 times an adult's for the body in an infant.
  const m = createMorph(), fk = createFK();
  const at = (bone: number) => [fk.p[bone * 3], fk.p[bone * 3 + 1], fk.p[bone * 3 + 2]];
  const gap = (p: number[], q: number[]) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  for (const [age, male] of [[1.3, false], [2.5, true], [3.5, false], [7, true], [12, false], [24, true], [40, false]] as const) for (const seed of [0.1, 0.45, 0.9]) for (const pairT of [10, 777, 2600]) {
    computeMorph({ age, sex: male ? 'male' : 'female' } as Chimp, m);
    run('groomee', ctx({ role: GROOMEE.present, seed, age, male, stage: age < 5 ? 'infant' : 'adult', pairT, time: 55 }));
    solveFK(pose, m, fk);
    const right = seed > 0.5, head = at(B.head), wrist = at(right ? B.handR : B.handL), elbow = at(right ? B.farmR : B.farmL), shoulder = at(right ? B.uarmR : B.uarmL);
    const where = `age ${age} seed ${seed} pairT ${pairT}`, hs = m.headScale, d = gap(wrist, head) / m.size;
    assert.ok(d < 0.24 * hs, `${where}: the wrist is at the head (${d.toFixed(2)} body lengths from the head bone, head ${hs.toFixed(2)})`);
    assert.ok(d > 0.1 * hs, `${where}: the wrist is not inside the head (${d.toFixed(2)})`);
    assert.ok(wrist[1] > shoulder[1], `${where}: the hand is above the shoulder`);
    const fold = gap(shoulder, wrist) / (gap(shoulder, elbow) + gap(elbow, wrist));
    assert.ok(fold < 0.85, `${where}: the elbow is bent (${fold.toFixed(2)} of the arm's length from shoulder to wrist)`);
    // The other arm keeps the seated rest.
    assert.ok(at(right ? B.handL : B.handR)[1] < shoulder[1]);
  }
});

test('on its side: no knee goes through the ground, so the body is not lifted onto it', () => {
  // As brought, the legs were under IK: the knee of the leg underneath sat 0.10 to 0.13 body lengths below the ground
  // plane and the creature layer lifted the whole body by 0.15 to 0.19 to stand on it (trunk, hands and feet in the air).
  const m = createMorph(), fk = createFK();
  for (const seed of [0.1, 0.45, 0.6, 0.9]) {
    const v = run('groomee', ctx({ role: GROOMEE.side, seed, pairT: 123.4, time: 55 }));
    solveFK(pose, m, fk);
    for (const limb of [LIMB.legL, LIMB.legR]) assert.equal(v[PI.ik + limb * 5 + 3], 0, 'no IK on the legs');
    for (const bone of [B.shinL, B.shinR, B.footL, B.footR]) assert.ok(fk.p[bone * 3 + 1] > 0, `seed ${seed}: knees and ankles are above the ground plane (${fk.p[bone * 3 + 1].toFixed(3)})`);
    // What is left is the shoulder and hand underneath: the lift that rests them on the ground.
    assert.ok(lowestPoint(fk, m) > -0.13, `seed ${seed}: lowest point ${lowestPoint(fk, m).toFixed(3)}`);
  }
});


test('play faces keep upper teeth covered until laugh or roll apex and release for real calls', () => {
  const c = ctx();
  for (const clip of ['play', 'tickle', 'wrestle']) {
    const v = run(clip, c);
    assert.equal(v[PI.upperTeethCover], 1);
    assert.equal(v[PI.grin], 0);
    assert.ok(v[PI.mouth] > 0.4);
    vocalOverlay(w, 'laugh', Math.PI / 14, 'playful');
    assert.equal(v[PI.upperTeethCover], 0);
    assert.ok(v[PI.grin] > 0.41);
    run(clip, c);
    vocalOverlay(w, 'scream', 0, 'fearful');
    assert.equal(v[PI.upperTeethCover], 0);
    assert.equal(v[PI.grin], 1);
    vocalOverlay(w, 'alarm-hoo', 0, 'fearful');
    assert.ok(v[PI.funnel] > 0.89);
    assert.equal(v[PI.grin], 0);
  }
});

test('two grapple exchanges cross the same side pose with hands free, then reset on separation', () => {
  const cues = createCues(), r = cues.roll;
  const c = ctx({ cues, hasTarget: true, tz: 0.4, tsize: 1.25 });
  let top = -1, swaps = 0, y = 0;
  for (let i = 1; i <= 900; i++) {
    stepRoll(r, 4, 9, 61, i, 0.01, false);
    c.pairT = r.time;
    c.role = Number(r.top !== 4);
    const v = run('wrestle', c);
    if (top >= 0 && top !== r.top) {
      swaps++;
      assert.equal(r.grip, 0);
      assert.ok(Math.abs(y - v[PI.root + 1]) < 0.01);
      assert.ok(v[PI.upperTeethCover] < 0.01 && v[PI.grin] > 0.41);
    }
    y = v[PI.root + 1];
    top = r.top;
  }
  assert.ok(swaps >= 2);
  stepRoll(r, 4, 9, 61, 902, 0.01, false);
  assert.equal(r.time, 0);
  assert.equal(r.brace, 0);
});

test('a chase glance turns the posed head without disturbing stride', () => {
  const cues = createCues(), c = ctx({ cues, speedU: 2, phase: 0.3 });
  cues.fleeing = true;
  cues.chase.weight = 1;
  const v = run('gallop', c), stride = v.slice(PI.ik, PI.ik + 20);
  socialPose(w, c, 'gallop', true, 0);
  assert.deepEqual(v.slice(PI.ik, PI.ik + 20), stride);
  assert.ok(v[PI.grin] >= 0.5 && v[PI.brow] >= 0.8);
  const fk = createFK(), front = new Float32Array(3);
  v[PI.look] = 1;
  solveFK(pose, createMorph(), fk, new Float32Array([4, 0.8, -0.7]));
  quat.rot(front, 0, fk.q, B.head * 4, 0, 0, 1);
  const yaw = Math.atan2(front[0], front[2]);
  assert.ok(yaw > 1.15, String(yaw));
});

test('grooming hands are never planted, so the branch grasp (rig.ts graspSupport) leaves the hold and the comb alone', () => {
  // creatures.ts graspSupports only turns hands that solveSupports put on a support, and that needs the clip's contact
  // flag; a groomer's two hands never carry it, on the ground or in a crown.
  for (const inTree of [false, true]) {
    let planted = 0;
    sweep(ctx({ hasTarget: true, tz: 0.8, tdist: 0.8, inTree }), v => { planted = Math.max(planted, v[PI.contact + LIMB.armL], v[PI.contact + LIMB.armR]); }, 28);
    assert.equal(planted, 0, `inTree ${inTree}: a grooming hand is flagged as planted`);
  }
});
