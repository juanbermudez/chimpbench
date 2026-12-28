import assert from 'node:assert/strict';
import test from 'node:test';
import { OBSTACLES, addBody } from '../src/render/creatures/contact';
import { B, quat } from '../src/render/creatures/rig';
import { HAND, Solid, boneOf, pairStage, type PairStage, type Who } from './helpers/pair-stage';

// Hands and feet on bark, infants on their mothers, and an animal's hands on itself stay on the surface, on the body the
// forest draws up close. Distances are in body lengths of an adult male: 0.01 is 1 cm of a real animal.
const cm = (d: number) => `${(100 * d).toFixed(1)} cm`;

test('climbing: hands and feet lie on the bark of any trunk, on the way up and holding still', async t => {
  for (const radius of [0.15, 0.35, 0.7]) for (const [name, age, sex] of [['a male', 26, 'male'], ['a juvenile', 6, 'male']] as const) for (const up of [0, 0.4]) {
    const st = await pairStage([{ id: 1, age, sex, action: 'climb', target: 1, x: 0.4, y: 3 }], { grounded: true, close: true, trunks: [{ id: 1, x: 0, z: 0, height: 60, radius }] });
    let into = 0, palm = 0;
    st.run(up ? 14.9 : 1);
    if (up) { st.chimp(1).position[1] += up * 15; st.run(15); st.chimp(1).position[1] += up * 15; st.run(3); }
    for (let n = 0; n < 10; n++) {
      st.run(0.25);
      const s = st.skin(1), d = boneOf(s.g), off = (i: number) => (Math.hypot(s.p[i * 3], s.p[i * 3 + 2]) - radius) / s.size;
      let near = Infinity;
      for (let i = 0; i < d.length; i++) { const o = off(i); into = Math.max(into, -o); if (HAND[0].includes(d[i]) || HAND[1].includes(d[i])) near = Math.min(near, o); }
      palm = Math.max(palm, near);
    }
    const what = `${name} ${up ? 'climbing' : 'holding'} a trunk of ${radius} m`;
    assert.equal(st.anim(1).clip, up ? 'climb' : 'clingTrunk', what);
    t.diagnostic(`${what}: deepest ${cm(into)}, the nearer hand ${cm(palm)} off`);
    assert.ok(into < 0.025, `${what}: ${cm(into)} inside the wood (closed fists were 5 to 9)`);
    assert.ok(palm < 0.02, `${what}: a hand holds on (${cm(palm)})`);
    st.dispose();
  }
});

const mother = (action: Who['action'], infant: number, on: Partial<Who> = {}): Who[] => [{ id: 1, age: 24, sex: 'female', action, target: action === 'rest' || action === 'travel' ? undefined : 2, x: 0 }, { id: 2, age: infant, sex: 'male', action: 'rest', mother: 1, x: 0.1, ...on }];
/** Deepest either animal goes into the other over three seconds. */
async function overlap(who: Who[]) {
  const st = await pairStage(who, { grounded: true, close: true }); st.run(2.5);
  let worst = 0;
  for (let n = 0; n < 4; n++) {
    st.run(0.75);
    const skins = who.map(w => st.skin(w.id)), solids = skins.map(s => new Solid(s)), size = Math.max(...skins.map(s => s.size));
    for (const k of [0, 1]) for (let i = 0, p = skins[k].p; i < p.length; i += 15) worst = Math.max(worst, solids[1 - k].depth(p[i], p[i + 1], p[i + 2]) / size);
  }
  return { st, worst };
}

test('an infant on its mother: held, nursed, carried or groomed, its limbs are on her coat and hers on its', async t => {
  for (const [name, most, who] of [
    ['a newborn held at rest', 0.04, mother('rest', 0.2)], ['a newborn at the breast', 0.03, mother('nurse', 0.2, { action: 'nurse', target: 1 })], ['an infant at the breast', 0.035, mother('nurse', 0.8, { action: 'nurse', target: 1 })],
    ['a newborn carried', 0.03, mother('travel', 0.2, { action: 'follow', y: 0.5 })], ['an infant riding', 0.02, mother('travel', 2, { action: 'follow', y: 0.5 })],
    ['an infant groomed', 0.03, mother('groom', 0.8)], ['a big infant groomed', 0.035, mother('groom', 2.5, { y: 0.5 })],
  ] as const) {
    const { st, worst } = await overlap(who);
    t.diagnostic(`${name} (${st.anim(2).clip}): deepest ${cm(worst)}`);
    assert.ok(st.anim(2).carry !== 0, `${name}: it is on her`);
    assert.ok(worst < most, `${name}: ${cm(worst)} inside the other (held infants were 4.5 to 6.2)`);
    st.dispose();
  }
});

test('an infant its mother grooms sits in her lap, upright, and she stays seated on the ground', async () => {
  const st = await pairStage(mother('groom', 0.8), { grounded: true, close: true }); st.run(5);
  const inf = st.anim(2), k = inf.morph.size / st.anim(1).morph.size;
  assert.ok(inf.lapK > 0.99);
  assert.ok(st.joint(2, B.head).y - st.joint(2, B.hips).y > 0.3, 'its head is over its hips');
  assert.ok(st.joint(2, B.chest).z * k > st.joint(1, B.chest).z + 0.1, 'it is in front of her');
  assert.ok(st.anim(1).lift < 0.02, `she is not raised off the ground by the hand under it (${st.anim(1).lift.toFixed(2)} m)`);
  st.dispose();
});

test('hands laid on another animal are open on its coat: mounting, tickling, and grooming a partner from two sides', async t => {
  const three: Who[] = [{ id: 1, age: 26, sex: 'male', action: 'rest', x: 0.7 }, { id: 3, age: 30, sex: 'male', action: 'groom', target: 1, x: 0 }, { id: 2, age: 24, sex: 'female', action: 'groom', target: 1, x: 1.4 }];
  for (const [name, most, who, clip] of [
    ['mounting', 0.025, [{ id: 1, age: 24, sex: 'female', action: 'mate', target: 2, swelling: 1, x: 0.5 }, { id: 2, age: 26, sex: 'male', action: 'mate', target: 1, x: 0 }], 'mate'],
    ['tickling', 0.035, [{ id: 5, age: 7, sex: 'male', action: 'play', target: 6, x: 0.7 }, { id: 6, age: 24, sex: 'female', action: 'play', target: 5, x: 0 }], 'tickle'],
    ['one of two groomers', 0.035, three, 'groomee'],
  ] as const) {
    const { st, worst } = await overlap([...who]);
    assert.equal(st.anim(who[0].id).clip, clip, name);
    t.diagnostic(`${name}: deepest ${cm(worst)}`);
    assert.ok(worst < most, `${name}: ${cm(worst)} inside the other (it was 4.1 to 4.8)`);
    st.dispose();
  }
});

/** Deepest any vertex of `bones` is in the animal's own torso (0 belly, 1 chest) or head (3), as contact.ts has them. */
function inItself(st: PairStage, id: number, bones: readonly number[], caps: readonly number[]): number {
  const a = st.anim(id), k = st.skin(id), d = boneOf(k.g), c = OBSTACLES.caps, back = Float32Array.of(-a.bodyQ[0], -a.bodyQ[1], -a.bodyQ[2], a.bodyQ[3]), v = new Float32Array(3); let worst = 0;
  OBSTACLES.n = 0; addBody(a, a, false);
  for (let i = 0; i < d.length; i++) {
    if (!bones.includes(d[i])) continue;
    quat.rot(v, 0, back, 0, k.p[i * 3] - a.bx, k.p[i * 3 + 1] - a.by, k.p[i * 3 + 2] - a.bz); v[1] -= a.lift;
    for (const n of caps) {
      const o = n * 8, dx = c[o + 3] - c[o], dy = c[o + 4] - c[o + 1], dz = c[o + 5] - c[o + 2], x = v[0] - c[o], y = v[1] - c[o + 1], z = v[2] - c[o + 2], u = Math.max(0, Math.min(1, (x * dx + y * dy + z * dz) / (dx * dx + dy * dy + dz * dz)));
      worst = Math.max(worst, (c[o + 6] - Math.hypot(x - dx * u, y - dy * u, z - dz * u)) / k.size);
    }
  }
  return worst;
}

test('a scratching hand rakes the coat, not the inside of the belly', async t => {
  let scratches = 0, worst = 0;
  for (const id of [1, 9]) {
    const st = await pairStage([{ id, age: 26, sex: 'male', action: 'rest' }], { grounded: true, close: true });
    for (let n = 0; n < 150; n++) { st.run(0.5); const a = st.anim(id); if (a.scratchK < 0.9) continue; scratches++; worst = Math.max(worst, inItself(st, id, HAND[a.scrSide], [0, 1])); }
    st.dispose();
  }
  t.diagnostic(`${scratches} looks at a scratch: deepest ${cm(worst)}`);
  assert.ok(scratches > 5, 'they scratch');
  assert.ok(worst < 0.025, `${cm(worst)} inside its own body (it was 8.5)`);
});

test('sitting out the rain, the arms go round the shins and not through the bowed face', async t => {
  for (const [id, age, sex] of [[1, 26, 'male'], [2, 24, 'female'], [3, 7, 'male'], [12, 30, 'female']] as const) {
    const st = await pairStage([{ id, age, sex, action: 'shelter' }], { grounded: true, close: true }); st.run(2);
    let worst = 0; for (let n = 0; n < 12; n++) { st.run(1); worst = Math.max(worst, inItself(st, id, [B.farmL, B.farmR], [3])); }
    t.diagnostic(`${sex} of ${age}: deepest ${cm(worst)}`);
    assert.ok(worst < 0.035, `${sex} of ${age}: a forearm ${cm(worst)} inside its head (it was 4.7 to 6.2)`);
    st.dispose();
  }
});
