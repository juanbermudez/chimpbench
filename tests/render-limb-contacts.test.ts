import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Line3, Quaternion, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import type { Chimp } from '../src/types';
import { adultHeroGeometry } from '../src/render/creatures/body-hero';
import { GAITS } from '../src/render/creatures/gait';
import { CLIPS, GROOMEE, PROP, Pw, type PoseCtx } from '../src/render/creatures/poses';
import { B, LIMBS, PI, ROW_TEXELS, bonePoint, computeMorph, createFK, createMorph, createPose, lowestPoint, solveFK, writeSkin } from '../src/render/creatures/rig';
import { skinPositions } from './helpers/rig-fixture';

const ctx: PoseCtx = {
  t: 0, time: 0, phase: 0, speedU: 0, freq: 0, seed: 0.21, stage: 'adult', male: true, age: 24, injury: 0, mood: 'calm', energy: 1,
  vocal: null, hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 99, tsize: 1, role: 0, inTree: false, wet: 0, stride: 0, lp: 0.6,
  lapse: 0, settle: 0, pb: new Float32Array(21), hasBones: false, pairT: 0, side: 1, groundedGait: true,
};
// Partner joints in the groomer's frame, in the order captured by captureGroomPose.
const partner = {
  hasBones: true, hasTarget: true, tz: 0.72, tdist: 0.72,
  pb: new Float32Array([0, 0.14, 0.68, 0, 0.24, 0.64, 0, 0.37, 0.65, 0, 0.52, 0.72, 0, 0.57, 0.79, -0.185, 0.5, 0.7, 0.185, 0.5, 0.7]),
};
const morph = createMorph(), pose = createPose(), fk = createFK(), w = new Pw().bind(pose);
computeMorph({ age: ctx.age, sex: 'male' } as Chimp, morph);
morph.size = 1; // All distances in adult bind metres, before the renderer's scale.
const point = (b: number) => new Vector3().fromArray(fk.p, b * 3);
const bend = (b: number) => new Quaternion().fromArray(fk.localQ, b * 4).angleTo(new Quaternion()) * 180 / Math.PI;
function sample(clip: string, over: Partial<PoseCtx>) {
  CLIPS[clip](w.reset(), { ...ctx, ...over });
  solveFK(pose, morph, fk);
  return -lowestPoint(fk, morph) * pose.v[PI.ground];
}

test('ground feeding picks up the fruit beside the foot and brings it to the lips with the elbow down', () => {
  const fruit = new Float32Array(3);
  for (const seed of [0.21, 0.73]) {
    let pickup = Infinity, bite = Infinity, highest = -Infinity, jump = 0;
    const prev = [new Vector3(), new Vector3()];
    for (let i = 0; i <= 600; i++) {
      const lift = sample('forage', { seed, t: i / 60, time: i / 60 });
      for (const side of [0, 1]) {
        const { upper, lower } = LIMBS[side], elbow = point(lower);
        highest = Math.max(highest, elbow.y - point(upper).y);
        if (i) jump = Math.max(jump, elbow.distanceTo(prev[side]));
        prev[side].copy(elbow);
        if ((side ? pose.propR : pose.propL) !== PROP.fruit) continue;
        // The attachment used by emitProps. The sphere has a 30 mm radius.
        bonePoint(fk, morph, side ? B.fingR : B.fingL, 0, -0.03, -0.012, fruit);
        pickup = Math.min(pickup, fruit[1] + lift);
        bite = Math.min(bite, point(B.lipL).distanceTo(new Vector3().fromArray(fruit)));
      }
    }
    assert.ok(bite < 0.06, `seed ${seed} closest fruit to lip ${bite} m`);
    assert.ok(pickup > 0.018 && pickup < 0.06, `seed ${seed} lowest fruit centre ${pickup} m`);
    assert.ok(highest < 0 && jump < 0.04, `seed ${seed} elbow above shoulder ${highest} m, step ${jump} m`);
  }
});

test('a seated groomer and a receiver folding a hand behind the head keep the wrists open', () => {
  const arms = LIMBS.slice(0, 2);
  for (let i = 0; i < 1200; i++) {
    const pairT = 100 + i / 60;
    sample('groom', { ...partner, pairT });
    for (const { upper, lower, end } of arms) {
      assert.ok(bend(end) < 110, `groom frame ${i} wrist rotation ${bend(end)} degrees`);
      assert.ok(point(lower).y < point(upper).y, `groom frame ${i} elbow above shoulder`);
    }
  }
  for (const seed of [0.21, 0.8]) for (let n = 0; n < 5; n++) {
    const pairT = n * (20 + 40 * seed) + 2;
    sample('groomee', { role: GROOMEE.present, seed, pairT, time: pairT });
    const hand = seed > 0.5 ? B.handR : B.handL;
    assert.ok(bend(hand) < 90, `folded wrist rotation ${bend(hand)} degrees`);
    // The rear of the adult skull is 86 mm behind its joint in the head frame.
    const knuckle = point(seed > 0.5 ? B.fingR : B.fingL).sub(point(B.head))
      .applyQuaternion(new Quaternion().fromArray(fk.q, B.head * 4).invert());
    assert.ok(knuckle.z < -0.086 && knuckle.length() < 0.14, `seed ${seed} lean ${n} knuckle ${knuckle.toArray()}`);
  }
});

test('side rest lies on the flank without a knee propping up the body or a reversed ankle', () => {
  for (const seed of [0.2, 0.8]) {
    const lift = sample('rest', { seed, energy: 0.1 });
    assert.ok(point(B.hips).y + lift < 0.19, `rest pelvis height ${point(B.hips).y + lift} m`);
    for (const { end } of LIMBS) assert.ok(bend(end) < 95, `side rest joint ${end} rotation ${bend(end)} degrees`);
  }
});

test('adult skin clears the shins and the floor through rest, feeding, grooming and a full stride', async () => {
  const bytes = readFileSync(new URL('../public/models/chimp/male-lod3.6db6770a1d6838ea.glb', import.meta.url));
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const { scene } = await loader.parseAsync(new Uint8Array(bytes).buffer, '');
  const { body } = adultHeroGeometry(scene, bytes.length);
  const row = new Float32Array(ROW_TEXELS * 4), q = new Float32Array([0, 0, 0, 1]);
  const { position, aSkinIndex, aSkinWeight } = body.attributes, skin = new Float32Array(position.count * 3);
  const limbs = LIMBS.map(({ upper, lower, end }, i) => {
    const digits = [[B.fingL, B.fingL2], [B.fingR, B.fingR2], [B.toeL], [B.toeR]][i];
    const arm: number[] = [], contact: number[] = [];
    for (let j = 0; j < position.count; j++) {
      let k = 0;
      for (let n = 1; n < 4; n++) if (aSkinWeight.getComponent(j, n) > aSkinWeight.getComponent(j, k)) k = n;
      const bone = aSkinIndex.getComponent(j, k);
      if (bone === end || digits.includes(bone)) contact.push(j * 3);
      if (i < 2 && (bone === upper || bone === lower || bone === end || digits.includes(bone))) arm.push(j * 3);
    }
    return { arm, contact };
  });
  const v = new Vector3(), nearest = new Vector3();
  function check(clip: string, over: Partial<PoseCtx>) {
    const lift = sample(clip, over);
    writeSkin(fk, morph, q, 0, 0, 0, 0, row, 0, pose);
    skinPositions(body, row, skin);
    if ((clip === 'rest' && over.energy === 0.1) || (clip === 'groomee' && over.role === GROOMEE.side)) {
      // The upper hand settles over the lower one as the chest breathes.
      let clearance = Infinity;
      for (const left of limbs[0].contact) {
        v.fromArray(skin, left);
        for (const right of limbs[1].contact) clearance = Math.min(clearance, v.distanceToSquared(nearest.fromArray(skin, right)));
      }
      assert.ok(clearance > 0.005 ** 2, `${clip} hand clearance ${Math.sqrt(clearance)} m`);
    }
    for (const [i, { arm, contact }] of limbs.entries()) {
      const where = `${clip} role ${over.role ?? 0} at ${over.phase ?? over.t ?? over.pairT ?? 0} limb ${i}`;
      let low = Infinity;
      for (const o of contact) low = Math.min(low, skin[o + 1] + lift);
      assert.ok(low >= -0.003 && (!pose.v[PI.contact + i] || low < 0.01), `${where} floor gap ${low} m`);
      if (clip === 'walk') {
        const angle = bend(LIMBS[i].end);
        assert.ok(angle < 70, `${where} wrist or ankle rotation ${angle} degrees`);
      }
      if (i >= 2) continue;
      const { lower, end } = LIMBS[i + 2], shin = new Line3(point(lower), point(end));
      for (const o of arm) {
        v.fromArray(skin, o);
        const gap = v.distanceTo(shin.closestPointToPoint(v, true, nearest));
        if (!(gap > 0.055)) assert.fail(`${where} vertex ${o / 3} only ${gap} m from shin axis`);
      }
    }
  }
  check('stand', {});
  check('rest', {});
  check('rest', { seed: 0.41 });
  for (const seed of [0.2, 0.8]) for (let i = 0; i < 12; i++) {
    const time = i * 0.5;
    check('rest', { seed, energy: 0.1, time });
    check('groomee', { role: GROOMEE.prone, seed, time });
    check('groomee', { role: GROOMEE.present, seed, time, pairT: i * 11 });
    check('groomee', { role: GROOMEE.side, seed, time });
  }
  for (let i = 0; i < 120; i++) {
    for (const seed of [0.21, 0.73]) check('forage', { seed, t: i / 24, time: i / 24 });
    check('groom', { ...partner, pairT: 100 + i / 6 });
    for (const lp of [0.4, 0.5, 0.6, 0.7]) check('walk', { lp, phase: i / 120, speedU: 1.8, stride: GAITS.walk.strideMax });
  }
});
