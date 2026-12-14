import assert from 'node:assert/strict';
import test from 'node:test';
import type { Chimp } from '../src/types';
import { B, GRASP_MAX, LIMB, OFFSET, PI, computeMorph, createFK, createMorph, createPose, graspSupport, quat, solveFK, wrapAngle, type FKState, type Morph } from '../src/render/creatures/rig';
import { CLIPS, FEED, FEED_CHEW_MIN_S, FEED_HOLD_INFANT, GROOM_FRONT, GROOM_HIGH, PROP, Pw, feedCycle, feedHold, feedPick, feedPicks, feedPlan, feedPull, groomerRole, type PoseCtx } from '../src/render/creatures/poses';
import { BARK_TILE_M, LIMB_TIP, PERCH_CAP_RINGS, PERCH_RINGS, PERCH_SIDES, barkTexture, leafSprayGeometry, perchGeometry } from '../src/render/creatures/props';
import { headLook } from '../src/render/creatures/secondary';
import { ATTACH_MAX_STEP, ATTACH_S, CLIMB_BARK_Z, CLIMB_BOB, applyBranchOffset, attachEase, branchOffsetScratch, climbChestTarget, climbPull, stepAttach, type BranchOffset } from '../src/render/creatures/perch';
import { CLAMBER_MAX_RATE, CLAMBER_MPS, CLAMBER_OFF_M, CLAMBER_ON_M, CROWN_JUMP_M, NEST_TURNS, NEST_TURN_RAD, PAIR_HEIGHT_M, PAIR_REACH_M, PERCH, SEAT_REACH_M, STEM_REACH_M, boughStem, clamberSpeed, clambering, crownStep, nestTurn, pairReach, perchBout, perchLies, perchPeriod, perchPosture, seatAllowed, seatGroups, trunkBound, type SeatPairs, CROWN_TURN_MAX, crownTurn } from '../src/render/creatures/perch';
import { ABOUT_MAX_RATE, PATH_MOVING_MPS } from '../src/render/creatures/drawn';
import { dampAngle } from '../src/render/creatures/util';
import { branchFrame, readBranch, branchContact, type CreatureContext } from '../src/render/creatures';
import { Vector3, Vector4 } from 'three';
import { spawnSync } from 'node:child_process';
import { bonePoint } from '../src/render/creatures/rig';

// Stage W9 (docs/staging/w9b-tree-pairs.md): pairs and postures in trees. Everything drawn here is a stylization, so
// these tests hold the rules, not field numbers: who sits where on a shared bough, which resting posture an individual
// is in, that a hand or foot is on a support in each, and that the feeding hand reaches the mouth elbow down.
const ctx = (over: Partial<PoseCtx> = {}): PoseCtx => ({
  t: 0, time: 0, phase: 0, speedU: 0, freq: 0, seed: 0.37, stage: 'adult', male: true, age: 24, injury: 0, mood: 'calm', energy: 1,
  vocal: null, hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 99, tsize: 1, role: 0, inTree: true, wet: 0, stride: 0, lp: 0.6, lapse: 0, settle: 0,
  pb: new Float32Array(15), hasBones: false, pairT: 0, side: 1, ...over,
});
const pose = createPose(), w = new Pw(), fk = createFK();
const morphOf = (age: number, sex: 'male' | 'female') => { const m = createMorph(); computeMorph({ age, sex, id: 3, appearance: { fur: 0.5, face: 0.5, build: 0.5, brow: 0.5, ears: 0.5 } } as unknown as Chimp, m); return m; };
/** Joint position in unit body space (body lengths) after forward kinematics. */
const at = (bone: number, size: number) => [fk.p[bone * 3] / size, fk.p[bone * 3 + 1] / size, fk.p[bone * 3 + 2] / size];
const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// ---- Seats on a shared bough (perch.ts seatGroups) ----
/** Runs seatGroups for pairings given as [actor, partner, sep] over slots whose ids are `ids`; ranks default to the ids. */
function seats(pairs: [number, number, number][], ids: number[], rank?: number[]) {
  const n = ids.length;
  const sp: SeatPairs = { a: Int32Array.from(pairs.map(p => p[0])), b: Int32Array.from(pairs.map(p => p[1])), sep: Float32Array.from(pairs.map(p => p[2])), n: pairs.length };
  const host = new Int32Array(n).fill(-1), s = new Float32Array(n), done = new Uint8Array(n);
  seatGroups(sp, Int32Array.from(ids), Float64Array.from(rank ?? ids), host, s, done);
  return { host: [...host], s: [...s].map(x => +x.toFixed(3)) };
}


/** graspSupport with its support passed as plain numbers (axis, axis point, radius, weight, largest wrist turn). */
function grasp(fk: FKState, m: Morph, limb: number, ax: number, ay: number, az: number, cx: number, cy: number, cz: number,
  radius: number, weight: number, maxTurn = 1.1): boolean {
  return graspSupport(fk, m, limb, Float64Array.of(ax, ay, az, cx, cy, cz, radius, weight, maxTurn));
}

test('a pair in a crown shares one bough at the ground layout\'s distance, whoever acts', () => {
  const oneWay = seats([[0, 1, 1.2]], [7, 9]);
  assert.deepEqual(oneWay.host, [0, 0], 'both sit on the bough of the better-ranked animal');
  assert.equal(Math.abs(oneWay.s[0] - oneWay.s[1]), 1.2);
  assert.equal(oneWay.s[0], 0, 'the host keeps its own place');
  // The other one grooms, or both do (a mutual pair is laid out once, from the lower id): the same two seats.
  const reversed = seats([[1, 0, 1.2]], [7, 9]);
  assert.deepEqual(reversed, oneWay, 'the seats do not change when the grooming changes direction');
  // An animal in no pairing is left alone (the caller's -1).
  assert.equal(seats([[0, 1, 1.2]], [7, 9, 11]).host[2], -1);
});

test('a chain keeps each groomer at its partner; two groomers of one animal take its two sides', () => {
  // 0 grooms 1, 1 grooms 2. Whatever the order of the pairings and of the ids, each actor is `sep` from its partner
  // and no two animals share a place.
  for (const ids of [[5, 6, 7], [7, 6, 5], [6, 9, 2], [9, 2, 6]]) for (const order of [[[0, 1, 1.2], [1, 2, 1.1]], [[1, 2, 1.1], [0, 1, 1.2]]] as [number, number, number][][]) {
    const r = seats(order, ids);
    assert.ok(r.host.every(h => h === r.host[0]), 'one bough for the whole chain');
    assert.ok(Math.abs(Math.abs(r.s[0] - r.s[1]) - 1.2) < 1e-6 && Math.abs(Math.abs(r.s[1] - r.s[2]) - 1.1) < 1e-6, `each groomer sits at its partner (${r.s})`);
    assert.ok(Math.abs(r.s[0] - r.s[2]) > 2.2, `the first groomer is on the far side of the middle animal (${r.s})`);
  }
  // Before this stage the first groomer was laid out behind the middle animal's simulated position.
  // A star: 0 and 2 both groom 1.
  const star = seats([[0, 1, 1.2], [2, 1, 1.2]], [4, 5, 6]);
  assert.ok(star.host.every(h => h === star.host[0]));
  assert.ok(Math.abs(star.s[0] - star.s[2]) > 2.3, `one on each side of the animal they work on (${star.s})`);
  // A chain of four and a ring of three: still one bough, nobody within half a seat of another.
  for (const r of [seats([[0, 1, 1.2], [1, 2, 1.2], [2, 3, 1.2]], [3, 1, 4, 2]), seats([[0, 1, 1.2], [1, 2, 1.2], [2, 0, 1.2]], [3, 1, 2])]) {
    assert.ok(r.host.every(h => h === r.host[0]));
    for (let i = 0; i < r.s.length; i++) for (let j = i + 1; j < r.s.length; j++) assert.ok(Math.abs(r.s[i] - r.s[j]) > 0.6, `no two in one place (${r.s})`);
  }
});

test('the bough stays with the best-ranked animal, and separate groups get separate boughs', () => {
  // Ranks as creatures.ts gives them: a host of the frame before first, then an animal that is only worked on.
  const a = seats([[0, 1, 1.2]], [7, 9], [2e6 + 7, 1e6 + 9]);
  assert.deepEqual(a.host, [1, 1], 'the others come to the animal that is only worked on');
  assert.equal(a.s[1], 0);
  const b = seats([[0, 1, 1.2]], [7, 9], [7, 1e6 + 9]);
  assert.deepEqual(b.host, [0, 0], 'a bough already hosted stays where it is');
  const two = seats([[0, 1, 1.2], [2, 3, 1.0]], [1, 2, 3, 4]);
  assert.deepEqual(two.host, [0, 0, 2, 2]);
  // Deterministic: the same pairings give the same seats.
  assert.deepEqual(seats([[0, 1, 1.2], [1, 2, 1.1]], [5, 6, 7]), seats([[0, 1, 1.2], [1, 2, 1.1]], [5, 6, 7]));
});

test('a pair seat is refused beyond 9 m of the simulated position unless the animal\'s own branch is further', () => {
  // 9 m: as far as an own limb already draws an animal from its simulated position on the field map (8.9 m measured).
  assert.equal(SEAT_REACH_M, 9);
  assert.ok(seatAllowed(8.9, 0.5) && seatAllowed(9, 0));
  assert.ok(seatAllowed(6.3, 1.7), 'a chain\'s first groomer 6.3 m from its place in a wide crown joins its partner');
  assert.ok(!seatAllowed(9.1, 0.5), 'further than an own limb is ever drawn: it keeps its own branch');
  assert.ok(seatAllowed(9.9, 10), 'no further than its own branch already is');
  assert.ok(!seatAllowed(10.1, 10));
});

// ---- Resting postures (perch.ts perchPosture, poses.ts 'perch') ----
test('the resting posture is a pure function of individual and bout, and changes when the bout does', () => {
  const seen = new Set<number>(), count = [0, 0, 0, 0, 0];
  for (let id = 1; id <= 60; id++) {
    assert.ok(perchPeriod(id) >= 50 && perchPeriod(id) <= 120);
    for (let bout = 0; bout < 40; bout++) {
      const p = perchPosture(id, bout, 2);
      assert.equal(p, perchPosture(id, bout, 2), 'the same individual in the same bout is drawn the same way');
      assert.ok(Number.isInteger(p) && p >= 0 && p <= 4);
      assert.notEqual(p, perchPosture(id, bout + 1, 2), `the posture changes with the bout (id ${id}, bout ${bout})`);
      seen.add(p); count[p]++;
      // What the tree offers: prone needs a large limb, reclining a bough; a small tree has seated postures only. The
      // change of posture from bout to bout holds in each.
      const mid = perchPosture(id, bout, 1), small = perchPosture(id, bout, 0);
      assert.notEqual(mid, PERCH.prone);
      assert.ok(!perchLies(small), 'nobody lies down in a small tree');
      assert.notEqual(mid, perchPosture(id, bout + 1, 1));
      assert.notEqual(small, perchPosture(id, bout + 1, 0));
    }
  }
  assert.equal(seen.size, 5, 'all five postures are taken');
  assert.ok(count.every(c => c > 0.08 * 2400), `none is rare (${count})`);
  // Individuals differ at one moment, and one individual's bouts come round at its own times.
  const at100 = new Set<number>();
  for (let id = 1; id <= 30; id++) at100.add(perchPosture(id, perchBout(id, 100), 2));
  assert.ok(at100.size >= 4, 'a crown of animals is not in one posture');
  assert.equal(perchBout(7, 10), perchBout(7, 10.5));
  assert.ok(perchBout(7, 10 + perchPeriod(7)) === perchBout(7, 10) + 1);
  assert.equal(perchPosture(3, 5, 0, PERCH.recline), PERCH.recline, 'the harness can force one');
  assert.ok(perchLies(PERCH.recline) && perchLies(PERCH.prone) && !perchLies(PERCH.hold) && !perchLies(PERCH.overhead) && !perchLies(PERCH.foot));
});

test('in every resting posture a hand or a foot is on a support', () => {
  const m = morphOf(24, 'male'), s = m.size;
  for (const seed of [0.2, 0.8]) for (const role of [PERCH.hold, PERCH.overhead, PERCH.foot, PERCH.recline, PERCH.prone]) {
    w.bind(pose).reset();
    CLIPS.perch(w, ctx({ role, seed, time: 12 }));
    assert.equal(pose.v[PI.ground], 0, 'drawn at its seat, not dropped onto a ground plane');
    solveFK(pose, m, fk, null);
    // The support under the animal runs along its Z axis through the seat (the limb, or the bough of the lying
    // postures): a hand or foot is on it when its joint is within 0.12 body lengths of that line near seat height.
    const onSupport = [B.handL, B.handR, B.footL, B.footR].some(b => { const p = at(b, s); return Math.abs(p[0]) <= 0.12 && p[1] > -0.03 && p[1] < 0.12; });
    // Or it grips a branch overhead, or one below the seat with the toes curled.
    const overhead = [B.handL, B.handR].some(b => at(b, s)[1] > 0.9) && (pose.v[B.fingL * 3] > 0.6 || pose.v[B.fingR * 3] > 0.6);
    assert.ok(onSupport || overhead, `posture ${role}, seed ${seed}: a hand or foot holds on`);
    if (role === PERCH.overhead) assert.ok(overhead, 'a hand grips overhead');
    // The plain seat by name: the holding hand (the left one for a seed of 0.5 or less) is on the limb with the fingers
    // closed; the other hand rests on its knee, off the limb.
    if (role === PERCH.hold) { const h = at(seed > 0.5 ? B.handR : B.handL, s); assert.ok(Math.abs(h[0]) <= 0.12 && h[1] > -0.03 && h[1] < 0.12 && pose.v[(seed > 0.5 ? B.fingR : B.fingL) * 3] > 0.6, `the holding hand is on the limb (${h.map(v => v.toFixed(2))})`); }
    if (role === PERCH.foot) assert.ok([B.footL, B.footR].some(b => at(b, s)[1] < -0.1) && (pose.v[B.toeL * 3] > 0.8 || pose.v[B.toeR * 3] > 0.8), 'a leg hangs with the toes curled round a branch below');
    // The lying postures lie: the trunk is level (hips pitched a quarter turn), the seated ones sit.
    const pitch = Math.abs(pose.v[B.hips * 3]);
    assert.equal(pitch > 1.3, perchLies(role));
  }
  // Role 0 is the plain seat the layer uses for an animal paused on its way: upright, both feet up on the limb.
  w.bind(pose).reset(); CLIPS.perch(w, ctx({ role: 0 })); solveFK(pose, m, fk, null);
  assert.ok(at(B.footL, s)[1] > 0 && at(B.footR, s)[1] > 0 && at(B.head, s)[1] > 0.5);
});

// ---- Crown feeding (poses.ts 'forage' in a tree) ----
/** The feeding pose of an individual at clip time T. */
function feed(seed: number, T: number, age = 24) { w.bind(pose).reset(); CLIPS.forage(w, ctx({ seed, time: T, t: T, age })); return pose.v; }
// Stage W13 (docs/staging/w13-chorus-and-spin.md): a cycle is no longer n times one length. feedPlan(n, seed) says when
// cycle n begins, how long it lasts and what it is; the animal's own pull and pick times are feedPull and feedPick.
/** The first `count` cycles from `from` on in which the animal takes a cluster (FEED.cluster). */
function clusterCycles(seed: number, count: number, from = 3): number[] { const out: number[] = []; for (let n = from; out.length < count && n < from + 200; n++) if (feedPlan(n, seed).kind === FEED.cluster) out.push(n); return out; }

test('crown feeding: a cluster in one hand, picks from it with the other, then chewing; hands alternate', () => {
  for (const seed of [0.1, 0.45, 0.62, 0.93]) {
    const L = feedCycle(seed), PULL = feedPull(seed), PICK = feedPick(seed);
    assert.ok(L >= 9 && L <= 14, 'the mean cycle'); assert.ok(PULL >= 1.5 && PULL <= 2.1 && PICK >= 1.8 && PICK <= 2.5);
    const counts = new Set<number>();
    for (let n = 3; n < 40; n++) assert.notEqual(feedHold(n, seed), feedHold(n + 1, seed), 'the holding hand changes every cycle');
    for (const n of clusterCycles(seed, 30)) {
      const plan = feedPlan(n, seed), picks = plan.picks, hold = plan.hold, T0 = plan.start;
      assert.equal(picks, feedPicks(n, seed)); assert.equal(hold, feedHold(n, seed));
      assert.ok(picks >= 1 && picks <= 5);
      counts.add(picks);
      // In the middle of the first pick the holding hand has the cluster and the other hand the fruit.
      feed(seed, T0 + PULL + 0.5 * PICK);
      assert.equal(hold ? pose.propR : pose.propL, PROP.leaves, 'the free hand holds a leaf-and-fruit cluster');
      assert.equal(hold ? pose.propL : pose.propR, PROP.fruit, 'the other hand has plucked from it');
      // Chewing: the rest of the cycle after the last pick (and the pauses between picks), with the jaw working and
      // both hands empty at the end.
      const eating = PULL + picks * PICK + plan.gap.reduce((a, b) => a + b, 0), chew = plan.len - eating;
      assert.ok(chew >= FEED_CHEW_MIN_S - 1e-9, `chewing lasts ${chew.toFixed(1)} s`);
      let open = 0, shut = 1;
      for (let k = 0; k < 20; k++) { const v = feed(seed, T0 + eating + 0.05 + k * 0.05); open = Math.max(open, v[PI.mouth]); shut = Math.min(shut, v[PI.mouth]); }
      assert.ok(open - shut > 0.08, 'the jaw works while chewing');
      feed(seed, T0 + eating + 1.1);
      assert.ok(pose.propL === 0 && pose.propR === 0, 'nothing in the hands once it only chews');
    }
    assert.ok(counts.size >= 2, 'the number of picks varies from cycle to cycle');
    // The pick point on the cluster differs between picks of one cycle and between cycles.
    const pts = new Set<string>();
    for (const n of clusterCycles(seed, 6)) { const plan = feedPlan(n, seed); let a = plan.start + PULL; for (let j = 0; j < plan.picks; j++) { a += plan.gap[j]; const v = feed(seed, a + 0.28 * PICK), o = PI.ik + (plan.hold ? 0 : 1) * 5; pts.add(`${Math.abs(v[o]).toFixed(3)},${v[o + 1].toFixed(3)}`); a += PICK; } }
    assert.ok(pts.size >= 4, 'the picks land on different points');
  }
});

test('crown feeding: the hand reaches the mouth with the elbow below the shoulder, at every age and on both sides', () => {
  for (const [age, sex] of [[24, 'male'], [21, 'female'], [8, 'male'], [2, 'female']] as const) {
    const m = morphOf(age, sex), s = m.size;
    for (const seed of [0.3, 0.7]) for (const n of clusterCycles(seed, 2, 4)) {
      const T0 = feedPlan(n, seed).start, PULL = feedPull(seed), PICK = feedPick(seed), pick = feedHold(n, seed) ? 0 : 1;
      let worst = -Infinity, sawMouth = false;
      // The whole pick, in 30 ms steps: the elbow never rises above the shoulder; at the mouth the fingers are at the lips.
      for (let t = 0; t <= PICK; t += 0.03) {
        const v = feed(seed, T0 + PULL + t, age);
        solveFK(pose, m, fk, null);
        const shoulder = at(pick ? B.uarmR : B.uarmL, s), elbow = at(pick ? B.farmR : B.farmL, s);
        worst = Math.max(worst, elbow[1] - shoulder[1]);
        if (v[PI.ik + pick * 5 + 3] < 1e-3) {   // the arm is on its joint angles alone: the hand is at the mouth
          sawMouth = true;
          const gap = dist(at(pick ? B.fingR : B.fingL, s), at(B.lipL, s));
          assert.ok(gap < 0.06, `fingers ${gap.toFixed(3)} body lengths from the lower lip (age ${age}, seed ${seed}, cycle ${n})`);
          assert.ok(shoulder[1] - elbow[1] > 0.2, `elbow ${(shoulder[1] - elbow[1]).toFixed(2)} below the shoulder at the mouth`);
        }
      }
      assert.ok(sawMouth, 'the pick reaches the mouth');
      assert.ok(worst < 0, `the picking elbow stays below the shoulder all through the pick (highest ${worst.toFixed(3)})`);
    }
  }
  // On the ground the old loop is untouched (and still lifts the elbow: the rig change is deferred).
  w.bind(pose).reset(); CLIPS.forage(w, ctx({ inTree: false, t: 2 }));
  assert.equal(pose.v[PI.ground], 1);
});

// Stage W11 (docs/staging/w11-polish.md), item 8. The arm's angles at the mouth were solved for the head as the clip
// tips it; the look system could turn the head away meanwhile, and the hand then met the cheek.
test('crown feeding: the head is held while a hand is at the mouth, whatever the look system wants', () => {
  assert.equal(headLook(0.4, 0.9), 0.9); assert.equal(headLook(0.7, 0.2), 0.7); assert.equal(headLook(0, 0.5), 0.5);
  assert.equal(headLook(-1, 0.9), 0); assert.ok(Math.abs(headLook(-0.5, 0.8) - 0.4) < 1e-12); assert.equal(headLook(-3, 1), 0);
  const look = new Float32Array(3);
  let worstHeld = 0, worstFree = 0;
  for (const [age, sex] of [[24, 'male'], [8, 'male']] as const) {
    const m = morphOf(age, sex), s = m.size;
    for (const seed of [0.3, 0.7]) for (const side of [-1, 1]) {
      const n = clusterCycles(seed, 1, 4)[0], T0 = feedPlan(n, seed).start, PULL = feedPull(seed), PICK = feedPick(seed), pick = feedHold(n, seed) ? 0 : 1;
      for (let t = 0; t <= PICK; t += 0.03) {
        const v = feed(seed, T0 + PULL + t, age);
        const atMouth = v[PI.ik + pick * 5 + 3] < 1e-3;
        // The clip's own request: nothing outside a pick's way to the mouth, the whole head at the mouth.
        assert.ok(v[PI.look] <= 0 && v[PI.look] >= -1);
        if (atMouth) assert.ok(v[PI.look] < -0.999, 'at the mouth the clip holds the head wholly');
        if (!atMouth) continue;
        // A look point far out to one side at eye height, at full weight: as the layer does it (headLook), then as it was (the larger of the two).
        look[0] = side * 5 * s; look[1] = 0.8 * s; look[2] = 1 * s;
        const clip = v[PI.look];
        v[PI.look] = headLook(clip, 1); solveFK(pose, m, fk, look);
        worstHeld = Math.max(worstHeld, dist(at(pick ? B.fingR : B.fingL, s), at(B.lipL, s)));
        v[PI.look] = Math.max(clip, 1); solveFK(pose, m, fk, look);
        worstFree = Math.max(worstFree, dist(at(pick ? B.fingR : B.fingL, s), at(B.lipL, s)));
        v[PI.look] = clip;
      }
    }
  }
  assert.ok(worstHeld < 0.06, `held: fingers at most ${worstHeld.toFixed(3)} body lengths from the lower lip`);
  assert.ok(worstFree > 2 * worstHeld, `as it was, a head turned by a gaze left them ${worstFree.toFixed(3)} away`);
  // Chewing and reaching leave the head to the look system.
  { const n = clusterCycles(0.3, 1, 4)[0], plan = feedPlan(n, 0.3), chew = feed(0.3, plan.start + plan.len - 0.6, 24); assert.equal(chew[PI.look], 0); }
});

// ---- A partner with an infant on its body (poses.ts groomerRole) ----
test('a partner carrying an infant is groomed where the infant is not', () => {
  assert.equal(groomerRole(false, false, false), 0, 'one-way grooming is done from behind');
  assert.equal(groomerRole(false, false, true), 0, 'an infant on the belly is in front: the back is free');
  assert.equal(groomerRole(false, true, false), GROOM_FRONT, 'an infant on the back: the partner turns and its front is worked on');
  assert.equal(groomerRole(true, false, false), 1);
  assert.equal(groomerRole(true, true, false), 1, 'face to face, an infant on the back is out of the way');
  assert.equal(groomerRole(true, false, true), GROOM_HIGH, 'face to face, an infant on the belly is between the two');
  // Faced with an infant between them, the hands stay at the partner's shoulders and head, above the infant: a seated
  // partner 0.8 body lengths ahead, known by its root.
  let low = 9, lowMutual = 9;
  for (let i = 0; i < 400; i++) {
    const c = ctx({ inTree: false, hasTarget: true, tz: 0.8, tdist: 0.8, pairT: 50 + i * 0.1, t: i * 0.1, time: i * 0.1 });
    w.bind(pose).reset(); CLIPS.groom(w, { ...c, role: GROOM_HIGH }); low = Math.min(low, pose.v[PI.ik + 1], pose.v[PI.ik + 6]);
    w.bind(pose).reset(); CLIPS.groom(w, { ...c, role: 1 }); lowMutual = Math.min(lowMutual, pose.v[PI.ik + 1], pose.v[PI.ik + 6]);
  }
  assert.ok(low > 0.42, `the hands stay high (${low.toFixed(2)})`);
  assert.ok(lowMutual < low - 0.05, 'lower than that in ordinary mutual grooming');
});

// ---- Crown variants of other acts ----
test('sheltering, alarm and nursing have crown variants; their ground poses are untouched', () => {
  for (const clip of ['shelter', 'alarm', 'nurse']) {
    w.bind(pose).reset(); CLIPS[clip](w, ctx({ inTree: false, t: 1, time: 1 }));
    const ground = Float32Array.from(pose.v);
    assert.equal(ground[PI.ground], 1);
    w.bind(pose).reset(); CLIPS[clip](w, ctx({ inTree: true, t: 1, time: 1 }));
    assert.equal(pose.v[PI.ground], 0, `${clip}: on its branch`);
    assert.ok(pose.v[B.toeL * 3] > 0.5 && pose.v[B.toeR * 3] > 0.5, `${clip}: the feet grip`);
  }
  // Alarm in a crown: a hand holds on overhead.
  w.bind(pose).reset(); CLIPS.alarm(w, ctx({ inTree: true }));
  assert.ok(pose.v[PI.ik + 1] > 1.2 && pose.v[PI.ik + 3] === 1 && pose.v[B.fingL * 3] > 0.6);
});

// Stage W11 (docs/staging/w11-polish.md), item 5. The nest builder's turns, and why one heading target matters.
test('a nest builder faces five ways in turn, 1.9 rad apart, and one heading target does not depend on the frame time', () => {
  assert.equal(NEST_TURNS, 5); assert.equal(NEST_TURN_RAD, 1.9);
  const seen: number[] = [];
  for (let k = 0; k < 1; k += 0.001) { const t = nestTurn(k); if (seen[seen.length - 1] !== t) seen.push(t); }
  assert.equal(seen.length, 5, 'five headings');
  for (let i = 1; i < seen.length; i++) assert.ok(Math.abs(seen[i] - seen[i - 1] - 1.9) < 1e-12, 'each 1.9 rad on from the last');
  assert.equal(nestTurn(0), 0); assert.equal(nestTurn(1), 0, 'done: it lies down facing as it sat at first'); assert.equal(nestTurn(-0.1), 0);
  // The two pulls on a nesting animal's heading, as the layer applies them each frame: the motion step toward its
  // target at 4.5 a second of frame time, then the placement toward its own at 3 a second over a fixed thirtieth.
  // With two targets (the simulated heading and the turn) the heading settles between them at a point that moves with
  // the frame time, so uneven frames make it tremble and a turn of 1.9 rad comes out short. With one it sits still.
  const settle = (motionTarget: number, placeTarget: number, frames: number[]) => {
    let h = placeTarget, travel = 0, last = h;
    for (let i = 0; i < 600; i++) { const dt = frames[i % frames.length]; h = dampAngle(h, motionTarget, 4.5, dt); h = dampAngle(h, placeTarget, 3, 1 / 30); if (i >= 300) travel += Math.abs(h - last); last = h; }
    return { h, travel };
  };
  const even = [1 / 60], uneven = [1 / 60, 1 / 60, 1 / 60 + 0.035];
  const sim = 0.4, turn = 0.4 + 1.9;
  const two = settle(sim, turn, uneven), twoEven = settle(sim, turn, even), one = settle(turn, turn, uneven);
  assert.ok(two.travel > 1, `two targets, uneven frames: ${two.travel.toFixed(2)} rad of travel in 300 frames`);
  assert.ok(Math.abs(twoEven.h - turn) > 0.5, `two targets: it stops ${Math.abs(twoEven.h - turn).toFixed(2)} rad short of the turn`);
  assert.ok(one.travel < 1e-9 && Math.abs(one.h - turn) < 1e-9, 'one target: at the turn, and still');
});

// Stage W11, item 2. A pair is a pair for as long as the two drawn bodies are within reach of each other.
test('a pair is formed from the drawn bodies: a partner the simulation has already sent down its trunk is still within reach while its body sits there', () => {
  assert.equal(PAIR_REACH_M, 4.5); assert.equal(PAIR_HEIGHT_M, 1.5);
  // Two bodies on one bough, 1.2 m apart at one height.
  assert.ok(pairReach(0, 15, 0, 1.2, 15, 0));
  // The reach: 4.5 m in the plane whatever the height in between, 1.5 m in height.
  assert.ok(pairReach(0, 15, 0, 4.5, 15, 0)); assert.ok(!pairReach(0, 15, 0, 4.6, 15, 0));
  assert.ok(pairReach(0, 15, 0, 0.5, 13.5, 0)); assert.ok(!pairReach(0, 15, 0, 0.5, 13.4, 0)); assert.ok(pairReach(0, 13.6, 0, 0.5, 15, 0));
  assert.ok(pairReach(3, 0, 3.3, 0, 0, 0)); assert.ok(!pairReach(3.3, 0, 3.3, 0, 0, 0));
  // The case filmed: the leaving partner's simulated position is two ticks ahead of its drawn body, 3.8 m and then
  // 7.6 m down the trunk, while its drawn path is still at the bough. Asked with the simulated positions the pair was
  // gone; asked with the drawn paths it holds until the body itself has gone 1.5 m down.
  const stays = [0, 15.1, 0], drawn = [1.2, 15.1, 0];
  for (const simY of [11.3, 7.5]) assert.ok(!pairReach(stays[0], stays[1], stays[2], 1.2, simY, 0), 'by the simulated position: apart');
  assert.ok(pairReach(stays[0], stays[1], stays[2], drawn[0], drawn[1], drawn[2]), 'by the drawn bodies: together');
  assert.ok(!pairReach(stays[0], stays[1], stays[2], drawn[0], drawn[1] - 1.6, drawn[2]), 'and apart once the body is on its way down');
});

// Stage W11, item 1. A place in a tree that changes (a pairing ends, the body goes to the trunk) is reached at a
// clamber's speed, never in one frame.
test('a body in a tree goes to its place no faster than a clamber, plus what its own path moves', () => {
  assert.equal(CLAMBER_MPS, 2.5); assert.ok(CLAMBER_OFF_M < CLAMBER_ON_M); assert.ok(CROWN_JUMP_M > SEAT_REACH_M);
  assert.equal(clamberSpeed(1), 2.5); assert.equal(clamberSpeed(4), 2.5); assert.equal(clamberSpeed(60), 37.5);
  /** Frames and the largest step of a body going `dist` metres to a place that stands still. */
  const go = (dist: number, dts: number[], rate: number) => { let left = dist, frames = 0, worst = 0; while (left > 1e-9 && frames < 100000) { const dt = dts[frames % dts.length], k = crownStep(left, dt, rate, 0), step = left * k; worst = Math.max(worst, step); left -= step; frames++; } return { frames, worst }; };
  // The filmed case: 7.8 m across a crown. At 60 frames a second it takes 3.1 s and no frame moves it more than 4.2 cm;
  // with frames of a tenth of a second (the longest step the layer takes) no frame moves it more than 25 cm.
  const a = go(7.8, [1 / 60], 4), b = go(7.8, [0.1], 1), c = go(7.8, [1 / 60, 1 / 60, 1 / 60 + 0.035], 4);
  assert.ok(Math.abs(a.frames / 60 - 7.8 / 2.5) < 0.05 && a.worst < 0.042, `60 Hz: ${(a.frames / 60).toFixed(2)} s, largest step ${a.worst.toFixed(3)} m`);
  assert.ok(b.worst <= 0.25 + 1e-12 && c.worst < 0.13);
  // A place within one frame's reach is taken exactly: a body at its seat is exactly there.
  assert.equal(crownStep(0.03, 1 / 60, 1, 0), 1); assert.equal(crownStep(0, 1 / 60, 1, 0), 1);
  // What its own drawn path moved in the frame comes on top: a body is never held back from its path. Going down a
  // trunk at 1 min/s (half a metre a frame) with the bark 5 m from its seat, it gains on the bark every frame.
  assert.ok(Math.abs(crownStep(5, 1 / 60, 4, 0.5) * 5 - (2.5 / 60 + 0.5)) < 1e-12);
  assert.ok(crownStep(5, 1 / 60, 60, 0.5) * 5 > 0.5 + 0.6);
  // At 1 min/s the move takes the simulated time it takes at Watch 4x (15 times fewer real seconds).
  assert.ok(Math.abs(go(7.8, [1 / 60], 60).frames * 15 - a.frames) <= 15);
  // Clambering starts beyond a metre and ends within 30 cm, so a body does not flicker in and out of the clip.
  assert.ok(!clambering(false, 0.9)); assert.ok(clambering(false, 1.1)); assert.ok(clambering(true, 0.5)); assert.ok(!clambering(true, 0.25));
  // Second reading of stage W11: never above 2 min/s, where every place is drawn at once (the limit of the "about to"
  // tags, drawn.ts). At 1 min/s it still clambers.
  assert.equal(CLAMBER_MAX_RATE, ABOUT_MAX_RATE);
  assert.ok(clambering(false, 5, 60)); assert.ok(clambering(true, 0.5, CLAMBER_MAX_RATE));
  assert.ok(!clambering(false, 5, CLAMBER_MAX_RATE + 1)); assert.ok(!clambering(true, 5, 600));
});

// Second reading of stage W11. Whether a drawn path is on its trunk is asked twice a frame: by the crown layout (who
// sits in a crown) and by the placement (where the body is drawn). Asked of the same frame's path, the two agree. The
// layout used to read the placement's answer of the frame before, and a partner that had just set off down its trunk
// was a seated body for one more frame: the animal it left was sent to its bough and drawn clambering.
test('a path is on its trunk by one rule: faster than a shuffle up or down, and until it is much slower', () => {
  const M = PATH_MOVING_MPS;
  assert.ok(!trunkBound(0, false, M)); assert.ok(!trunkBound(M, false, M)); assert.ok(trunkBound(M * 1.01, false, M));
  // Once on the trunk it stays on it down to 0.4 of that speed: a climb that slows does not flicker off the bark.
  assert.ok(trunkBound(M * 0.5, true, M)); assert.ok(!trunkBound(M * 0.4, true, M)); assert.ok(!trunkBound(M * 0.5, false, M));
  // The filmed case: a partner that sets off down its trunk at 0.2 m a simulated second is on it from that frame.
  assert.ok(trunkBound(0.2, false, M));
});

// Stage W11, item 7. The bough reads as a limb of its tree, and the cluster as a spray held clear of an infant.
test('a bough is joined to its tree: its fork lies in a drawn limb, or a stem comes from the nearest limb, or from the bark', () => {
  const out = new Float64Array(4), r = 0.1;
  // The fork lies in the host's own limb (its axis 8 cm away, the limb 12 cm thick): the halves grow out of it, no stem.
  assert.equal(boughStem(3, 15, 0, r, true, 3, 14.92, 0, 0.12, 0, 0, 0.5, out), 0);
  // A limb half a metre below the fork: the stem begins on its axis, no thicker than the limb.
  assert.equal(boughStem(3, 15, 0, r, true, 3, 14.5, 0.1, 0.12, 0, 0, 0.5, out), 1);
  assert.deepEqual([out[0], out[1], out[2]], [3, 14.5, 0.1]); assert.ok(out[3] <= 0.12 && out[3] >= r);
  // No limb in reach (the nearest is further than STEM_REACH_M), or none drawn at all: the stem leaves the bark, on the
  // fork's side of the trunk, lower than the fork, and never from inside the trunk's axis or outside its bark.
  for (const limb of [true, false]) {
    assert.equal(boughStem(3, 15, 0, r, limb, 3, 15 - STEM_REACH_M - 0.5, 0, 0.12, 0, 0, 0.5, out), 2);
    const fromAxis = Math.hypot(out[0], out[2]);
    assert.ok(fromAxis > 0.3 && fromAxis <= 0.5, `it begins in the bark (${fromAxis.toFixed(2)} m from the axis of a trunk 0.5 m thick)`);
    assert.ok(out[0] > 0 && Math.abs(out[2]) < 1e-9, 'on the side the fork is on');
    assert.ok(out[1] < 15 && out[1] >= 15 - 1.2, 'and rises to the fork');
    assert.ok(out[3] <= 0.3, 'no thicker than the trunk allows');
  }
  // A fork on the trunk's axis (never laid, but it must not divide by nothing).
  assert.equal(boughStem(0, 15, 0, r, false, 0, 0, 0, 0, 0, 0, 0.5, out), 2); assert.ok([...out].every(Number.isFinite));
  assert.ok(LIMB_TIP > 0.4 && LIMB_TIP < 0.8, 'the branch prop tapers');
});

test('the cluster is a small leafy spray, and an animal with an infant on its belly holds it beside the infant', () => {
  // The spray: within 16 by 16 by 16 cm for a body length of 1 m (the block it replaces was 26 by 16 by 20 cm and solid),
  // a twig with five two-sided blades.
  const g = leafSprayGeometry(); g.computeBoundingBox();
  const b = g.boundingBox!, size = [b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z];
  assert.ok(size.every(d => d > 0.08 && d <= 0.16), `spray ${size.map(d => d.toFixed(3)).join(' x ')} m`);
  assert.ok(size[0] * size[1] * size[2] < 0.5 * 0.26 * 0.16 * 0.2, 'under half the block\'s box');
  assert.equal(g.getAttribute('position').count, (3 + 5 * 8) * 3, 'a three-sided twig and five blades of four facets, both faces');
  assert.ok(b.max.y > 0 && b.min.y < -0.1, 'the hand holds it near the top of the twig');
  g.dispose();
  // The holding hand: 0.11 body lengths from the mid-line without an infant (in front of the chest), 0.3 with one.
  for (const seed of [0.3, 0.7]) for (const n of clusterCycles(seed, 2, 4)) {
    const T0 = feedPlan(n, seed).start, PULL = feedPull(seed), hold = feedHold(n, seed), m = morphOf(21, 'female');
    for (let u = PULL; u < PULL + feedPick(seed); u += 0.1) {
      for (const bears of [0, 1, 2]) {
        w.bind(pose).reset(); CLIPS.forage(w, ctx({ seed, time: T0 + u, t: T0 + u, age: 21, male: false, bears }));
        solveFK(pose, m, fk, null);
        const hand = at(hold ? B.handR : B.handL, m.size), side = hold ? -1 : 1;
        if (bears & 1) { assert.ok(hand[0] * side > 0.27, `beside the infant: ${(hand[0] * side).toFixed(2)} from the mid-line`); assert.ok(hand[1] > 0.45, 'and no lower than its back'); }
        else assert.ok(Math.abs(hand[0] * side - 0.11) < 0.03, `in front of the chest: ${(hand[0] * side).toFixed(2)}`);
      }
    }
  }
  assert.deepEqual([...FEED_HOLD_INFANT], [0.3, 0.5, 0.36]);
});

// Stage W14: a body in a crown turns no faster than CROWN_TURN_MAX (perch.ts crownTurn). The clamber's line of travel,
// the seat's facing and the bark each pulled the heading by an exponential damper, so a half turn began at 16 to
// 25 rad/s: 68 turns faster than 6 rad/s in ten filmed scenes.
test('a body in a crown turns at most half a turn a second, and a small turn is drawn as given', () => {
  const dt = 1 / 60;
  let h = 0, steps = 0;
  const target = Math.PI * 0.98;
  while (Math.abs(target - h) > 1e-6 && steps < 600) {
    // what the old damper would have given this frame
    const next = h + (target - h) * (1 - Math.exp(-8 * dt));
    const drawn = crownTurn(h, next, dt);
    assert.ok(Math.abs(drawn - h) <= CROWN_TURN_MAX * dt + 1e-12, 'never faster than the limit');
    h = drawn; steps++;
  }
  assert.ok(steps * dt > Math.PI * 0.98 / CROWN_TURN_MAX - 0.05, `a half turn takes about a second (${(steps * dt).toFixed(2)} s)`);
  assert.equal(crownTurn(1, 1.02, dt), 1.02, 'a turn within the limit is untouched');
  // Across the wrap: from just under +π to just over −π is a small turn, not a whole one.
  const w = crownTurn(Math.PI - 0.01, -Math.PI + 0.01, dt);
  assert.ok(Math.abs(Math.atan2(Math.sin(w - (Math.PI - 0.01)), Math.cos(w - (Math.PI - 0.01)))) <= 0.02 + 1e-9);
  assert.equal(crownTurn(0, 2, 0), 0, 'no time, no turn');
});

test('branch adapter keeps legacy seats, resets malformed metadata and follows the tapered local axis', () => {
  const f = branchFrame();
  type Anchor = NonNullable<CreatureContext['branchAnchor']>;
  const read = (provider: Anchor, dx = 0) => readBranch({ branchAnchor: provider }, f, 10, 7, Math.PI / 2, dx, 0, 0);
  const full: Anchor = (_tree, _seed, out, axis, center) => {
    out.set(1, 2, 3); axis?.set(4, 3, 0, 0.16); center?.set(1, 1, 1);
    return true;
  };
  assert.ok(read(full)); assert.ok(f.valid);
  assert.ok(f.top.distanceTo(new Vector3(0.88, 1.16, 1)) < 1e-6);
  assert.ok(Math.abs(f.pitch + Math.asin(0.6)) < 1e-6);
  const contact = f.top.clone();
  assert.ok(branchContact(f, contact, 0.06, 1));
  assert.ok(Math.abs(contact.distanceTo(f.center) - 0.22) < 1e-6);
  assert.ok(!branchContact(f, contact.addScaledVector(f.axis, 0.26), 0.06, 1));
  read(full, -1); assert.ok(f.axis.x < 0);
  read(full, 0); assert.ok(f.axis.x < 0);
  const malformed: Anchor[] = [
    (_tree, _seed, out) => !!out.set(1, 2, 3),
    (t, s, p, a, c) => { full(t, s, p, a, c); a?.set(0, 0, 0, 0); return true; },
    (t, s, p, a, c) => { full(t, s, p, a, c); if (c) c.x = NaN; return true; },
    (t, s, p, a, c) => { full(t, s, p, a, c); a?.set(0, 1, 0, 1); return true; },
  ];
  for (const bad of malformed) {
    assert.ok(read(bad)); assert.equal(f.valid, false); assert.deepEqual(f.top.toArray(), [1, 2, 3]);
  }
  assert.equal(read(() => false), false); assert.equal(f.valid, false);
});

// ---- Stage AAA (A-perch, G-grasp): the swept bark perch and the planted grasp ----
test('the perch is one swept limb: a tapered tube with round caps whatever its length, graded and bark-mapped', () => {
  const g = perchGeometry();
  const pos = g.getAttribute('position'), nrm = g.getAttribute('normal'), cap = g.getAttribute('aCap'), col = g.getAttribute('color'), uv = g.getAttribute('uv');
  const cols = PERCH_SIDES + 1;
  assert.equal(pos.count, cols * (2 * PERCH_CAP_RINGS + PERCH_RINGS + 2));
  // Every face is wound outward once the caps take their place: emulate the vertex shader for limbs of several shapes.
  for (const [r, len] of [[0.1, 2], [0.06, 0.4], [0.2, 0.25]]) {
    const at = (i: number) => [pos.getX(i) * r, pos.getY(i) * len + cap.getX(i) * r, pos.getZ(i) * r];
    const index = g.getIndex()!;
    let volume = 0;
    for (let t = 0; t < index.count; t += 3) {
      const [a, b, c] = [index.getX(t), index.getX(t + 1), index.getX(t + 2)].map(at);
      volume += (a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
    // A cone frustum plus a hemisphere at each end.
    const tip = LIMB_TIP * r, want = Math.PI * len * (r * r + r * tip + tip * tip) / 3 + 2 / 3 * Math.PI * (r ** 3 + tip ** 3);
    assert.ok(volume > 0.93 * want && volume < 1.01 * want, `r ${r}, length ${len}: volume ${volume.toFixed(5)} of ${want.toFixed(5)}`);
    // Cap vertices lie on spheres round the end centres: radius r at the base, LIMB_TIP r at the tip.
    for (let i = 0; i < pos.count; i++) {
      if (cap.getX(i) === 0) continue;
      const p = at(i), base = cap.getX(i) < 0, c = base ? [0, 0, 0] : [0, len, 0];
      assert.ok(Math.abs(Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]) - (base ? r : tip)) < 1e-5 * len + 1e-6, 'cap vertex on its sphere');
    }
  }
  for (let i = 0; i < pos.count; i++) {
    assert.ok(Math.abs(Math.hypot(nrm.getX(i), nrm.getY(i), nrm.getZ(i)) - 1) < 1e-5, 'unit normals');
    assert.ok(cap.getX(i) >= -1 - 1e-6 && cap.getX(i) <= LIMB_TIP + 1e-6, 'cap offsets within the end radii');
    assert.ok(uv.getX(i) >= 0 && uv.getX(i) <= 1, 'uv round the limb in 0..1');
  }
  // Graded darker at the base, paler toward the tip, never far from the tree's own colour (the instance colour).
  let prevY = -1, prevC = 0;
  for (let i = 0; i < pos.count; i += cols) {
    if (cap.getX(i) !== 0) continue;
    assert.ok(pos.getY(i) >= prevY && col.getX(i) >= prevC - 1e-6, 'paler toward the tip');
    assert.ok(col.getX(i) >= 0.75 && col.getX(i) <= 1.1, 'grade near the tree colour');
    prevY = pos.getY(i); prevC = col.getX(i);
  }
  g.dispose();
});

test('the bark map tiles without a seam and is the same every time it is made', () => {
  const a = barkTexture(), b = barkTexture();
  const d = a.image.data as Uint8Array, w = a.image.width, h = a.image.height;
  assert.deepEqual(d, b.image.data);
  assert.ok(BARK_TILE_M[0] > 0.1 && BARK_TILE_M[1] > BARK_TILE_M[0], 'tile longer along the limb');
  // The step across the wrap is no larger than an ordinary step between neighbours, both ways.
  const at = (i: number, j: number) => d[(j * w + i) * 4];
  let inner = 0, wrapU = 0, wrapV = 0;
  for (let j = 0; j < h; j++) { for (let i = 0; i < w - 1; i++) inner += Math.abs(at(i + 1, j) - at(i, j)); wrapU += Math.abs(at(0, j) - at(w - 1, j)); }
  for (let i = 0; i < w; i++) wrapV += Math.abs(at(i, 0) - at(i, h - 1));
  const mean = inner / (h * (w - 1));
  assert.ok(wrapU / h < 2.5 * mean && wrapV / w < 2.5 * mean, `seam steps ${(wrapU / h).toFixed(1)}, ${(wrapV / w).toFixed(1)} against ${mean.toFixed(1)}`);
  let lichen = 0; for (let k = 1; k < d.length; k += 4) if (d[k] > 0) lichen++;
  assert.ok(lichen > 0.02 * w * h && lichen < 0.5 * w * h, 'lichen is patches, not everywhere or nowhere');
  a.dispose(); b.dispose();
});

test('wrapAngle closes a segment exactly onto the cylinder, not past it', () => {
  // Joint at height D above a horizontal axis along X, segment pointing along +Z: the end meets the cylinder r.
  for (const [D, len, r] of [[0.1, 0.05, 0.08], [0.12, 0.1, 0.05], [0.2, 0.15, 0.15]]) {
    const t = wrapAngle(0, D, 0, 0, 0, 1, len, 0, 0, 0, 1, 0, 0, r, 3);
    const end = [0, D - len * Math.sin(t), len * Math.cos(t)];
    if (t < 3) assert.ok(Math.abs(Math.hypot(end[1], end[2]) - r) < 1e-9, `D ${D}, len ${len}, r ${r}`);
  }
  assert.equal(wrapAngle(0, 0.06, 0, 0, -1, 0, 0.05, 0, 0, 0, 1, 0, 0, 0.1, 2), 0, 'already inside the bark: no curl');
  // Out of reach: the segment turns to point at the axis (a quarter turn here), not into a fist.
  assert.ok(Math.abs(wrapAngle(0, 1, 0, 0, 0, 1, 0.05, 0, 0, 0, 1, 0, 0, 0.1, 3) - Math.PI / 2) < 1e-9, 'out of reach: aims at the bark');
  assert.equal(wrapAngle(0, 1, 0, 0, 0, 1, 0.05, 0, 0, 0, 1, 0, 0, 0.1, 1.2), 1.2, 'and never past its limit');
  assert.equal(wrapAngle(0, 0.2, 0, 1, 0, 0, 0.05, 0, 0, 0, 1, 0, 0, 0.1, 1.2), 0, 'a segment along the axis does not curl');
});

/** A hanging adult left arm (zero pose) and the body-space frame of the hand. */
function hangingArm() {
  const m = morphOf(24, 'male'); const p = createPose(); solveFK(p, m, fk, null);
  return m;
}
const snap = () => ({ p: Float64Array.from(fk.p), q: Float64Array.from(fk.q), lq: Float64Array.from(fk.localQ) });
const axisOf = (bone: number, x: number, y: number, z: number) => { const o = new Float32Array(3); quat.rot(o, 0, fk.q, bone * 4, x, y, z); return o; };
const curlOf = (bone: number) => 2 * Math.atan2(fk.localQ[bone * 4], fk.localQ[bone * 4 + 3]);

test('a planted hand closes round a branch by its radius, and nothing but the wrist and fingers turns', () => {
  const m = hangingArm(), s = m.size;
  let prev = Infinity;
  for (const k of [0.03, 0.05, 0.08, 0.12, 0.2, 0.35]) {
    solveFK(createPose(), m, fk, null);
    const r = k * s, h = B.handL * 3;
    // The branch lies behind the hanging hand (the palm faces −Z) along X, the wrist a hand's pad off its bark.
    const c = [fk.p[h], fk.p[h + 1] - 0.03 * s, fk.p[h + 2] - (r + 0.05 * s) / Math.cos(Math.atan2(0.03 * s, r + 0.05 * s))];
    const before = snap();
    assert.ok(grasp(fk, m, LIMB.armL, 1, 0, 0, c[0], c[1], c[2], r, 1), `radius ${k}`);
    for (let i = 0; i < fk.p.length / 3; i++) {
      const digit = i === B.fingL || i === B.fingL2;
      for (let j = 0; j < 3; j++) if (!digit) assert.ok(Math.abs(fk.p[i * 3 + j] - before.p[i * 3 + j]) < 1e-6, `joint ${i} stays where IK put it`);
      if (!digit && i !== B.handL) for (let j = 0; j < 4; j++) assert.ok(Math.abs(fk.q[i * 4 + j] - before.q[i * 4 + j]) < 1e-6, `bone ${i} keeps its rotation`);
    }
    const curl = curlOf(B.fingL) + curlOf(B.fingL2);
    assert.ok(curl <= prev + 1e-6, `thinner branches close the fingers further (${k}: ${curl.toFixed(2)})`);
    assert.ok(curlOf(B.fingL) <= GRASP_MAX.fing + 1e-6 && curlOf(B.fingL2) <= GRASP_MAX.fing2 + 1e-6, 'within the curl limits');
    prev = curl;
    // The knuckle line lies along a thin branch.
    const x = axisOf(B.handL, 1, 0, 0);
    if (k <= 0.05) assert.ok(Math.abs(x[0]) > 0.99, `knuckles along the branch (${x[0].toFixed(3)})`);
    // The fingertip ends on the bark (one digit radius off it) unless the curl is at its limit.
    const f2 = B.fingL2 * 3, l1 = Math.hypot(OFFSET[f2], OFFSET[f2 + 1], OFFSET[f2 + 2]);
    const d = axisOf(B.fingL2, OFFSET[f2] / l1, OFFSET[f2 + 1] / l1, OFFSET[f2 + 2] / l1);
    const tip = [fk.p[f2] + d[0] * 0.04 * s, fk.p[f2 + 1] + d[1] * 0.04 * s, fk.p[f2 + 2] + d[2] * 0.04 * s];
    const off = Math.hypot(tip[1] - c[1], tip[2] - c[2]) - (r + 0.011 * s);
    // (Only where both joints are closing onto the bark: a straight finger can already lie on a thick trunk.)
    const c1 = curlOf(B.fingL), c2 = curlOf(B.fingL2);
    if (c1 > 1e-3 && c1 < GRASP_MAX.fing - 1e-3 && c2 > 1e-3 && c2 < GRASP_MAX.fing2 - 1e-3) assert.ok(Math.abs(off) < 0.004 * s, `radius ${k}: tip ${(off / s).toFixed(4)} body sizes off the bark`);
    if (k <= 0.08) assert.ok(off < 0.03 * s, `radius ${k}: the fingers close onto a thin branch (${(off / s).toFixed(3)})`);
  }
  assert.ok(prev < 1.6, `a trunk-thick support closes the hand less (${prev.toFixed(2)})`);
});

test('the grasp leaves a hand alone when it is not at the bark, and never straightens a closed grip', () => {
  const m = hangingArm(), s = m.size, h = B.handL * 3;
  const before = snap();
  assert.equal(grasp(fk, m, LIMB.armL, 1, 0, 0, fk.p[h], fk.p[h + 1], fk.p[h + 2] - 0.6 * s, 0.05 * s, 1), false);
  assert.deepEqual(Float64Array.from(fk.localQ), before.lq);
  assert.equal(grasp(fk, m, LIMB.armL, 1, 0, 0, fk.p[h], fk.p[h + 1], fk.p[h + 2] - 0.1 * s, 0.05 * s, 0), false, 'weight 0: no grasp');
  // A clip that already closes the fingers further keeps them closed on a thick support.
  const p = createPose(); p.v[B.fingL * 3] = 1.2; p.v[B.fingL2 * 3] = 1.5; solveFK(p, m, fk, null);
  const r = 0.35 * s;
  assert.ok(grasp(fk, m, LIMB.armL, 1, 0, 0, fk.p[h], fk.p[h + 1], fk.p[h + 2] - r - 0.05 * s, r, 1), 'thick support beside the closed hand');
  assert.ok(curlOf(B.fingL) > 1.19 && curlOf(B.fingL2) > 1.49, 'the clip\'s grip stays closed');
  // The turn of the wrist is limited: a support that asks for a half turn gets at most maxTurn.
  solveFK(createPose(), m, fk, null);
  const q0 = Float64Array.from(fk.q.subarray(B.handL * 4, B.handL * 4 + 4));
  // A thin branch along Z under the hanging hand: palm down and knuckles along Z is far more than 0.8 rad away.
  assert.ok(grasp(fk, m, LIMB.armL, 0, 0, 1, fk.p[h], fk.p[h + 1] - 0.09 * s, fk.p[h + 2], 0.04 * s, 1, 0.8), 'branch under the hand');
  const dot = Math.abs(q0[0] * fk.q[B.handL * 4] + q0[1] * fk.q[B.handL * 4 + 1] + q0[2] * fk.q[B.handL * 4 + 2] + q0[3] * fk.q[B.handL * 4 + 3]);
  const turn = 2 * Math.acos(Math.min(1, dot));
  assert.ok(turn <= 0.8 + 1e-4 && turn > 0.7, `the wrist turns ${turn.toFixed(3)} rad`);
});

test('a planted foot curls its toes round a branch by its radius; on a thick limb the sole only faces it', () => {
  const m = hangingArm(), s = m.size;
  let prev = Infinity;
  for (const k of [0.03, 0.06, 0.1, 0.2, 0.4]) {
    solveFK(createPose(), m, fk, null);
    const r = k * s, f = B.footR * 3, before = snap();
    assert.ok(grasp(fk, m, LIMB.legR, 1, 0, 0, fk.p[f], fk.p[f + 1] - r - 0.06 * s, fk.p[f + 2], r, 1), `foot on ${k}`);
    for (let j = 0; j < 3; j++) assert.ok(Math.abs(fk.p[f + j] - before.p[f + j]) < 1e-9, 'the ankle stays put');
    const curl = curlOf(B.toeR);
    assert.ok(curl <= prev + 1e-6 && curl >= 0 && curl <= GRASP_MAX.toe + 1e-6, `${k}: ${curl.toFixed(2)}`);
    prev = curl;
    for (const b of [B.footL, B.toeL, B.shinR, B.thighR, B.handL, B.handR]) for (let j = 0; j < 4; j++) assert.ok(Math.abs(fk.q[b * 4 + j] - before.q[b * 4 + j]) < 1e-9, `bone ${b} untouched`);
  }
  // A vertical trunk 0.4 body sizes thick: the toe line is not forced upright.
  solveFK(createPose(), m, fk, null);
  const f = B.footR * 3, r = 0.4 * s;
  assert.ok(grasp(fk, m, LIMB.legR, 0, 1, 0, fk.p[f], fk.p[f + 1], fk.p[f + 2] + r + 0.06 * s, r, 1), 'foot against a trunk');
  assert.ok(Math.abs(axisOf(B.footR, 1, 0, 0)[1]) < 0.3, 'the toe line stays level');
});

// ---- C2-C: climbing against the bark and the branch's own motion (PLAN-FABLE-CHAR-MOTION §1.5, GK-13) ----
// Torso ellipsoids of the body (body.ts ell, centres relative to their bone's joint), for the chest and belly fronts.
const TORSO: [number, [number, number, number], [number, number, number]][] = [
  [B.hips, [0, 0.005, -0.015], [0.12, 0.102, 0.1]], [B.spine, [0, 0.015, 0.028], [0.127, 0.108, 0.114]],
  [B.chest, [0, 0.005, 0.026], [0.13, 0.112, 0.11]], [B.chest, [0, 0.088, 0.032], [0.124, 0.08, 0.097]],
  [B.chest, [0, 0.07, -0.026], [0.114, 0.1, 0.076]], [B.chest, [0, 0.136, -0.014], [0.134, 0.056, 0.068]],
];
const PT = new Float32Array(3);
/** Frontmost body-space z (m) of the torso ellipsoids on the given bones, sampled over their surfaces. */
function torsoFront(m: Morph, bones: number[]): number {
  let f = -Infinity;
  for (const [b, c, r] of TORSO) {
    if (!bones.includes(b)) continue;
    for (let i = 0; i < 16; i++) for (let j = 0; j <= 8; j++) {
      const th = i / 16 * 2 * Math.PI, ph = j / 8 * Math.PI;
      bonePoint(fk, m, b, c[0] + r[0] * Math.sin(ph) * Math.cos(th), c[1] + r[1] * Math.cos(ph), c[2] + r[2] * Math.sin(ph) * Math.sin(th), PT);
      f = Math.max(f, PT[2]);
    }
  }
  return f;
}

test('GK-13: climbing, the chest stays 3 to 6 cm from the bark on average, never in it, and the belly stays out', () => {
  assert.equal(climbChestTarget(0), -0.02); assert.equal(climbChestTarget(1), -0.07);
  let mean = 0;
  for (let i = 0; i < 1000; i++) mean += climbPull(i / 1000, 0.42, 0.63) / 1000;
  assert.ok(Math.abs(mean - 0.63 / 2) < 1e-3, `mean pull ${mean}`);
  for (const [age, sex] of [[24, 'male'], [24, 'female'], [16, 'male'], [12, 'female']] as const) for (const seed of [0, 0.5, 1]) {
    const m = morphOf(age, sex), bark = CLIMB_BARK_Z * m.size;
    let sum = 0, near = Infinity, belly = Infinity, bob = [Infinity, -Infinity];
    for (let i = 0; i < 64; i++) {
      w.bind(pose).reset(); CLIPS.climb(w, ctx({ gaitV2: true, seed, phase: i / 64, speedU: 0.3, stride: 0.55 }));
      solveFK(pose, m, fk);
      const gap = bark - torsoFront(m, [B.chest]);
      sum += gap / 64; near = Math.min(near, gap); belly = Math.min(belly, bark - torsoFront(m, [B.hips, B.spine]));
      bob[0] = Math.min(bob[0], pose.v[PI.root + 1]); bob[1] = Math.max(bob[1], pose.v[PI.root + 1]);
    }
    assert.ok(sum >= 0.03 && sum <= 0.06, `${sex} ${age}, seed ${seed}: mean chest-to-bark ${(sum * 100).toFixed(2)} cm`);
    assert.ok(near > 0, `${sex} ${age}: the chest comes ${(near * 100).toFixed(2)} cm from the bark at its nearest`);
    assert.ok(belly > 0, `${sex} ${age}: the belly ${(belly * 100).toFixed(2)} cm from the bark`);
    assert.ok(Math.abs((bob[1] - bob[0]) / 2 - CLIMB_BOB) < 2e-3, `vertical bob ${(bob[1] - bob[0]) / 2}`);
  }
  // Without the C2 gait the climb is the pose of before.
  w.bind(pose).reset(); CLIPS.climb(w, ctx({ phase: 0.3, speedU: 0.3, stride: 0.55 }));
  assert.equal(pose.v[PI.root + 2], Math.fround(-0.02)); assert.equal(pose.v[B.hips * 3], Math.fround(-0.25));
});

test('GK-13: the climb attach weight changes at most 0.2 a frame, over 0.5 s, at any frame rate', () => {
  const W = new Float64Array(2);
  for (const hz of [30, 60, 144, 4, 1]) {
    let a = 0, t = 0, prev = 0, prevE = 0;
    W[1] = 0;
    while (a < 1 && t < 5) {
      stepAttach(W, 1, true, 1 / hz); a = W[1]; t += 1 / hz;
      assert.ok(a - prev <= ATTACH_MAX_STEP + 1e-12 && a >= prev, `${hz} Hz: step ${a - prev}`);
      assert.ok(Math.abs(attachEase(a) - prevE) <= 1.5 * ATTACH_MAX_STEP + 1e-12, `${hz} Hz: eased step`);
      prev = a; prevE = attachEase(a);
    }
    assert.equal(a, 1);
    if (hz >= 30) assert.ok(Math.abs(t - ATTACH_S) <= 1 / hz + 1e-9, `${hz} Hz: attached in ${t} s`);
    while (a > 0) { stepAttach(W, 1, false, 1 / hz); assert.ok(a - W[1] <= ATTACH_MAX_STEP + 1e-12); a = W[1]; }
    assert.equal(W[0], 0, 'other slots untouched');
  }
  W[0] = 0.4; stepAttach(W, 0, true, 0); assert.equal(W[0], 0.4); stepAttach(W, 0, true, -1); assert.equal(W[0], 0.4);
  assert.equal(attachEase(0), 0); assert.equal(attachEase(1), 1); assert.equal(attachEase(0.5), 0.5);
});

/** A branch anchor like vegetation's: a bough along +X tilted 0.2 rad up, radius 0.09, at (2, 9, 1). */
const boughCtx: Pick<CreatureContext, 'branchAnchor'> = {
  branchAnchor(_tree: number, _seed: number, out: Vector3, ar?: Vector4, center?: Vector3) {
    const ax = Math.cos(0.2), ay = Math.sin(0.2);
    center?.set(2, 9, 1); ar?.set(ax, ay, 0, 0.09); out.set(2, 9.13, 1);
    return true;
  },
};
const frameValues = (f: ReturnType<typeof branchFrame>) => [...f.center.toArray(), ...f.top.toArray(), ...f.axis.toArray(), ...f.normal.toArray(), ...f.lateral.toArray(), f.yaw, f.pitch, f.axisRadius.w];

test('branchOffset: absent or inactive, the perch frame is untouched bit for bit', () => {
  const ref = branchFrame(), f = branchFrame(), sc = branchOffsetScratch();
  readBranch(boughCtx, ref, 4, 11, 0.3, 1, 0, 0);
  readBranch(boughCtx, f, 4, 11, 0.3, 1, 0, 0);
  assert.equal(f.valid, true);
  assert.equal(applyBranchOffset(f, 4, 11, 0.5, undefined, sc), false);
  assert.deepEqual(frameValues(f), frameValues(ref));
  // vegetation.ts's own still branch, verbatim: .set() on both outputs (a plain {x, y, z} would throw here).
  sc.prev.set(0.3, -0.1, 0.2);
  const still: BranchOffset = (_t, _s, out, _u, _p, tan) => { out.set(0, 0, 0); tan?.set(0, 0, 0); return false; };
  assert.equal(applyBranchOffset(f, 4, 11, 0.5, still, sc), false);
  assert.deepEqual(frameValues(f), frameValues(ref));
  assert.deepEqual(sc.prev.toArray(), [0, 0, 0], 'an inactive branch has no offset to remember');
  // A non-finite offset is refused the same way.
  sc.prev.set(0.3, 0, 0);
  const broken: BranchOffset = (_t, _s, out, _u, prev, tan) => { out.set(prev ? 0 : NaN, 0, 0); tan?.set(0, 0, 0); return true; };
  assert.equal(applyBranchOffset(f, 4, 11, 0.5, broken, sc), false);
  assert.deepEqual(frameValues(f), frameValues(ref));
  assert.deepEqual(sc.prev.toArray(), [0, 0, 0]);
  // The scratch is real Vector3s, reused.
  assert.ok(sc.off instanceof Vector3 && sc.prev instanceof Vector3 && sc.tan instanceof Vector3);
});

test('branchOffset: applied once to the rest centre and the seat, with the axis renormalized and the frame rebuilt', () => {
  const f = branchFrame(), sc = branchOffsetScratch(), rest = branchFrame();
  readBranch(boughCtx, rest, 4, 11, 0.3, 1, 0, 0);
  // Like vegetation.ts: .set() on the outputs, and previous = true answers with last frame's offset (none on the first).
  let current = 0, previous = 0, frameNo = 0;
  const sway: BranchOffset = (tree, seed, out, u, prev, tan) => {
    assert.equal(tree, 4); assert.equal(seed, 11); assert.equal(u, 0.62);
    if (prev) { previous++; if (frameNo === 0) return false; out.set(0.01, -0.035 + 0.001 * (frameNo - 1), 0.02); return true; }
    current++;
    out.set(0.01, -0.035 + 0.001 * frameNo, 0.02); tan?.set(0, -0.03, 0.05);
    return true;
  };
  for (let frame = 0; frame < 3; frame++) {
    frameNo = frame;
    readBranch(boughCtx, f, 4, 11, 0.3, 1, 0, 0);       // the rest frame, read every frame
    assert.equal(applyBranchOffset(f, 4, 11, 0.62, sway, sc), true);
    assert.equal(current, frame + 1, 'one query for this frame');
    assert.equal(previous, frame + 1, 'one query for the frame before');
    assert.deepEqual(sc.prev.toArray(), frame ? [0.01, -0.035 + 0.001 * (frame - 1), 0.02] : [0, 0, 0], 'prev is the environment\'s previous offset');
    const oy = -0.035 + 0.001 * frame;
    // Centre moved by exactly the offset, once.
    assert.ok(Math.abs(f.center.x - (rest.center.x + 0.01)) < 1e-12 && Math.abs(f.center.y - (rest.center.y + oy)) < 1e-12 && Math.abs(f.center.z - (rest.center.z + 0.02)) < 1e-12);
    // Axis: the rest axis plus the tangent change, unit.
    const a = new Vector3(rest.axis.x, rest.axis.y - 0.03, rest.axis.z + 0.05).normalize();
    assert.ok(f.axis.distanceTo(a) < 1e-12 && Math.abs(f.axis.length() - 1) < 1e-12);
    // Orthonormal frame, normal up-ish, seat r + 0.04 above the moved centre.
    assert.ok(Math.abs(f.normal.dot(f.axis)) < 1e-12 && Math.abs(f.lateral.dot(f.axis)) < 1e-12 && Math.abs(f.lateral.dot(f.normal)) < 1e-12);
    assert.ok(Math.abs(f.normal.length() - 1) < 1e-12 && Math.abs(f.lateral.length() - 1) < 1e-12 && f.normal.y > 0.9);
    assert.ok(f.top.distanceTo(f.center.clone().addScaledVector(f.normal, 0.09 + 0.04)) < 1e-12);
    // Same handedness as readBranch: lateral = normal × axis.
    assert.ok(f.lateral.distanceTo(new Vector3().crossVectors(f.normal, f.axis).normalize()) < 1e-12);
    assert.ok(Math.abs(f.yaw - Math.atan2(f.axis.x, f.axis.z)) < 1e-12 && Math.abs(f.pitch + Math.asin(f.axis.y)) < 1e-12);
  }
  // A tangent change that would stand the branch up is refused: the frame stays at rest.
  const steep: BranchOffset = (_t, _s, out, _u, _p, tan) => { out.set(1, 0, 0); tan?.set(-Math.cos(0.2), 2, 0); return true; };
  readBranch(boughCtx, f, 4, 11, 0.3, 1, 0, 0);
  assert.equal(applyBranchOffset(f, 4, 11, 0.5, steep, sc), false);
  assert.deepEqual(frameValues(f), frameValues(rest));
});

function allocPerCall(setup: string, n = 1e7): number {
  const code = `import { PerformanceObserver } from 'node:perf_hooks';\n${setup}\nrun(${n / 5});\nglobalThis.gc(); globalThis.gc();\nlet gcs = 0; const obs = new PerformanceObserver(l => { gcs += l.getEntries().length; }); obs.observe({ entryTypes: ['gc'] });\nconst h0 = process.memoryUsage().heapUsed; run(${n}); const h1 = process.memoryUsage().heapUsed;\nawait new Promise(r => setTimeout(r, 20)); obs.disconnect();\nconsole.log(JSON.stringify({ grow: h1 - h0, gcs }));`;
  const r = spawnSync(process.execPath, ['--expose-gc', '--max-semi-space-size=1', '--import', 'tsx', '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 120000 });
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const p = JSON.parse(r.stdout.trim().split('\n').pop()!) as { grow: number; gcs: number };
  return (Math.max(0, p.grow) + p.gcs * 1048576) / n;
}

test('the climb and branch-offset helpers allocate nothing per call', () => {
  const HEAD = `const P = await import('./src/render/creatures/perch.ts');
const v = () => ({ x: 0, y: 0, z: 0 });
const f = { center: v(), top: v(), axis: v(), normal: v(), lateral: v(), axisRadius: { w: 0.09 }, yaw: 0, pitch: 0 }, sc = P.branchOffsetScratch(), sink = new Float64Array(1), A = new Float64Array(8);
// Shaped like vegetation.ts's hook: .set() on Vector3s, previous = true answers last frame's offset.
const hook = (t, s, out, u, prev, tan) => { if (prev) { out.set(0.012, -0.02, 0); return true; } out.set(0.01, -0.02, 0); if (tan) tan.set(0, 0.01, 0); return true; };
const still = (t, s, out, u, prev, tan) => { out.set(0, 0, 0); if (tan) tan.set(0, 0, 0); return false; };
function rest() { f.center.x = 2; f.center.y = 9; f.center.z = 1; f.axis.x = 0.98; f.axis.y = 0.2; f.axis.z = 0; }`;
  // (u is a constant here: a number computed in the loop and handed to a call V8 does not inline is boxed by the caller,
  // as for any number argument; the function itself must add nothing.)
  for (const call of ['rest(); P.applyBranchOffset(f, 4, 11, 0.62, hook, sc)', 'P.applyBranchOffset(f, 4, 11, 0.62, still, sc)', 'acc += P.climbPull(s, 0.42, 0.63)', 'acc += P.climbChestTarget(s)', 'P.stepAttach(A, i & 7, (i & 8) === 0, 1 / 60)', 'acc += P.attachEase(s)']) {
    const per = allocPerCall(`${HEAD}\nfunction run(n) { let acc = 0; for (let i = 0; i < n; i++) { const s = (i % 997) / 997; ${call}; } sink[0] = acc; }`);
    assert.ok(per < 1, `${call}: ${per.toFixed(3)} B a call`);
  }
});
