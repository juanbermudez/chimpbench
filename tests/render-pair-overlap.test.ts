import assert from 'node:assert/strict';
import test from 'node:test';
import { FEND, HUG, fendStyle } from '../src/render/creatures/poses';
import { B } from '../src/render/creatures/rig';
import { hash01 } from '../src/render/creatures/util';
import { HAND, Solid, TRUNK, pairStage, type Who } from './helpers/pair-stage';

// Two bodies in contact stay out of each other, on the body the forest draws up close, through the real layer (layout,
// clips, IK, limb clearing, skinning). Distances are in body lengths of an adult male: 0.01 is 1 cm of a real animal.
const attack = (a: number, v: number, sex: Who['sex'], age: number, by: Who['sex'] = 'male', byAge = 27): Who[] => [{ id: v, age, sex, action: 'submit', vocal: 'scream', mood: 'fearful', x: 0.7 }, { id: a, age: byAge, sex: by, action: 'attack', target: v, mood: 'aggressive', x: 0 }];
const mutual = (a: number, b: number, sex: Who['sex'], x: number, y: number): Who[] => [{ id: a, age: x, sex: 'male', action: 'attack', target: b, x: 0.7 }, { id: b, age: y, sex, action: 'attack', target: a, x: 0 }];
const hug = (a: number, v: number, act: 'reconcile' | 'console', sex: Who['sex'], age: number, by: Who['sex'], byAge: number): Who[] => [{ id: v, age, sex, action: 'rest', x: 0.7 }, { id: a, age: byAge, sex: by, action: act, target: v, x: 0 }];

/** Deepest any vertex of one goes into the other over `seconds`, looked at `looks` times. */
async function deepest(who: Who[], seconds: number, looks: number) {
  const st = await pairStage(who, { grounded: true, close: true }), ids = who.map(w => w.id);
  st.run(2.5);
  let worst = 0; const clips = ids.map(id => st.anim(id).clip);
  for (let n = 0; n < looks; n++) {
    st.run(seconds / looks);
    const skins = ids.map(id => st.skin(id)), solids = skins.map(s => new Solid(s)), size = Math.max(...skins.map(s => s.size));
    for (const k of [0, 1]) for (let i = 0, p = skins[k].p; i < p.length; i += 15) worst = Math.max(worst, solids[1 - k].depth(p[i], p[i + 1], p[i + 2]) / size);
  }
  return { st, ids, clips, worst };
}

test('a hug: chest to chest, both palms on the other back, and no body part inside the other animal', async t => {
  for (const [name, who] of Object.entries({
    'two males': hug(2, 1, 'reconcile', 'male', 24, 'male', 27), 'male and female': hug(4, 3, 'reconcile', 'female', 24, 'male', 27), 'a juvenile consoled': hug(8, 7, 'console', 'male', 7, 'female', 27),
    'elder and adolescent': hug(16, 15, 'reconcile', 'female', 13, 'male', 40),
  })) {
    const { st, ids, clips, worst } = await deepest(who, 0.5, 2);
    assert.deepEqual(clips, ['embrace', 'embrace'], name);
    const skins = ids.map(id => st.skin(id)), solids = skins.map(s => new Solid(s)), size = Math.max(...skins.map(s => s.size));
    const near = (k: number, bones: readonly number[], pads = false) => { const s = skins[k], z = s.g.getAttribute('aRegC'), p = s.p; let d = Infinity; s.vertices(bones).forEach((v, i) => { if (pads ? z.getZ(v) > -0.5 : i % 12) return; d = Math.min(d, solids[1 - k].near(p[v * 3], p[v * 3 + 1], p[v * 3 + 2]) / size); }); return d; };
    const palms = [0, 1].flatMap(k => HAND.map(h => near(k, h, true))), chests = near(0, TRUNK);
    t.diagnostic(`${name}: deepest ${(100 * worst).toFixed(1)} cm; palms ${palms.map(d => (100 * d).toFixed(1))} cm from the coat, trunks ${(100 * chests).toFixed(1)} cm`);
    assert.ok(worst < 0.022, `${name}: ${(100 * worst).toFixed(1)} cm inside the other (it was 4.5 to 5.4)`);
    assert.ok(Math.max(...palms) < 0.03, `${name}: a palm ${(100 * Math.max(...palms)).toFixed(1)} cm off the coat (the hands used to hang in the air behind the back)`);
    assert.ok(chests < 0.05, `${name}: the trunks are ${(100 * chests).toFixed(1)} cm apart`);
    const over = ids.map(id => st.joint(id, B.farmR).y - st.joint(id, B.head).y);
    t.diagnostic(`${name}: the high elbow ${over.map(d => (100 * d).toFixed(1))} cm over its head joint`);
    assert.ok(Math.max(...over) < 0, `${name}: the arm goes over the partner's shoulder, its elbow not up over the heads`);
    for (const id of ids) for (const hand of [B.fingL, B.fingR]) assert.ok(st.joint(id, hand).y > 0.15, `${name}: the hands are on the back and the waist, not on the ground`);
    st.dispose();
  }
  assert.ok(HUG.sep < 0.26, 'they sit closer than the old hug did');
});

test('a fight: over a huddled victim, over one on its back and face to face, no body part goes inside the other animal', async t => {
  const styles = new Set<string>();
  for (const [name, who] of Object.entries({
    'over a male': attack(2, 1, 'male', 21), 'over a female': attack(14, 11, 'female', 21), 'over a juvenile': attack(4, 3, 'male', 8), 'over an elder': attack(20, 19, 'male', 38, 'male', 18), 'by a female': attack(12, 9, 'female', 22, 'female', 40),
    'on its back': attack(18, 17, 'male', 21), 'juvenile on its back': attack(18, 17, 'male', 8, 'female', 30),
    'two males': mutual(1, 2, 'male', 22, 24), 'male and female': mutual(3, 4, 'female', 27, 21), 'against an adolescent': mutual(5, 6, 'male', 27, 12),
  })) {
    const { st, ids, clips, worst } = await deepest(who, 3, 10);
    const [a, b] = [...ids].sort((x, y) => x - y), way = fendStyle(hash01(a * 7 + b, 5));
    styles.add(clips[0] === 'attack' ? 'face to face' : way === FEND.back ? 'on its back' : 'huddled');
    t.diagnostic(`${name} (${clips.join('/')}): deepest ${(100 * worst).toFixed(1)} cm`);
    assert.ok(worst < 0.03, `${name}: ${(100 * worst).toFixed(1)} cm inside the other (it was 3.3 to 6.4)`);
    st.dispose();
  }
  assert.deepEqual([...styles].sort(), ['face to face', 'huddled', 'on its back'], 'the pairs show all three');
});

// Both do the same to each other: wrestling in play (which pairs wrestle and which tickle is by their ids) or grooming.
const both = (action: 'play' | 'groom', a: number, b: number, sexA: Who['sex'], ageA: number, sexB: Who['sex'], ageB: number): Who[] => [{ id: a, age: ageA, sex: sexA, action, target: b, x: 0.7 }, { id: b, age: ageB, sex: sexB, action, target: a, x: 0 }];

test('play-wrestling: through whole swaps of who is on top, no body part goes inside the other animal', async t => {
  for (const [name, most, who] of [
    ['two juveniles', 0.02, both('play', 1, 3, 'male', 7, 'male', 8)], ['a juvenile and its mother', 0.02, both('play', 3, 4, 'male', 7, 'female', 24)], ['two males', 0.02, both('play', 1, 3, 'male', 23, 'male', 24)],
    ['an adolescent and a male', 0.02, both('play', 4, 8, 'male', 12, 'male', 30)], ['two young females', 0.02, both('play', 13, 20, 'female', 7, 'female', 8)],
    // (Far apart in size the big one's hand still presses into the small one's upper arm.)
    ['an infant and a juvenile', 0.05, both('play', 2, 5, 'female', 3, 'male', 7)],
  ] as const) {
    const { st, clips, worst } = await deepest(who, 6, 14);
    assert.deepEqual(clips, ['wrestle', 'wrestle'], name);
    t.diagnostic(`${name}: deepest ${(100 * worst).toFixed(1)} cm`);
    assert.ok(worst < most, `${name}: ${(100 * worst).toFixed(1)} cm inside the other (two juveniles were 8.7)`);
    st.dispose();
  }
});

test('two that groom each other: the four arms pass, and no hand goes inside the other animal', async t => {
  for (const [name, who] of Object.entries({
    'two males': both('groom', 5, 6, 'male', 22, 'male', 24), 'male and female': both('groom', 3, 4, 'male', 26, 'female', 23), 'two females': both('groom', 7, 9, 'female', 30, 'female', 19),
    'a juvenile and a female': both('groom', 11, 14, 'male', 8, 'female', 28), 'an elder and an adolescent': both('groom', 2, 5, 'male', 40, 'male', 17),
  })) {
    const { st, ids, clips, worst } = await deepest(who, 5, 14);
    assert.deepEqual(clips, ['groom', 'groom'], name);
    t.diagnostic(`${name}: deepest ${(100 * worst).toFixed(1)} cm`);
    assert.ok(worst < 0.035, `${name}: ${(100 * worst).toFixed(1)} cm inside the other (it was 4.3 to 5.3)`);
    for (const id of ids) for (const elbow of [B.farmL, B.farmR]) assert.ok(st.joint(id, elbow).y < st.joint(id, B.head).y, `${name}: an elbow stands up over the head`);
    st.dispose();
  }
});
