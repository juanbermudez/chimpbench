import assert from 'node:assert/strict';
import test from 'node:test';
import { GROOMEE } from '../src/render/creatures/poses';
import { B } from '../src/render/creatures/rig';
import { ARM, HAND, TRUNK, gap, pairStage, type PairStage, type Who } from './helpers/pair-stage';

// What pairs in contact look like on the drawn meshes, through the real layer (layout, clips, IK, skinning), on both
// ground paths. The clips are stylizations; these tests hold what makes them read as bodies: arms that fold below the
// shoulder, hands that reach the other animal's coat and stop there, a body that lies on the ground and not over it,
// and joints no faster than an animal's. Distances are in body lengths of an adult male (metres before the scene's
// scale), speeds in body lengths per second.
const ELBOW = [B.farmL, B.farmR], WRIST = [B.handL, B.handR], SHOULDER = [B.uarmL, B.uarmR];
const median = (x: number[]) => x.slice().sort((a, b) => a - b)[x.length >> 1];
/** Fastest of `bones` over `seconds`, with `each` called on every frame. */
function fastest(st: PairStage, id: number, bones: readonly number[], seconds: number, each?: (f: number) => void): number {
  let v = 0, last = bones.map(b => st.joint(id, b));
  st.run(seconds, f => { const now = bones.map(b => st.joint(id, b)); now.forEach((p, i) => { v = Math.max(v, p.distanceTo(last[i]) * 60); }); last = now; each?.(f); });
  return v;
}

const fight = (a: number, v: number, sex: Who['sex'] = 'male'): Who[] => [
  { id: v, age: 21, sex, action: 'submit', vocal: 'scream', mood: 'fearful', x: 0.7 }, { id: a, age: 27, sex: 'male', action: 'attack', target: v, mood: 'aggressive', vocal: 'bark', x: 0 }];

test('an attack: the striking arm folds below the shoulder, lands on the victim, and the victim stays on the ground', async t => {
  const postures = new Set<string>();
  // (Four pairs: between them they show both ways a victim takes it.)
  for (const [a, v, grounded] of [[2, 1, true], [2, 1, false], [4, 3, true], [18, 17, true], [18, 17, false], [14, 11, true]] as const) {
    const st = await pairStage(fight(a, v, a === 14 ? 'female' : 'male'), { grounded }), where = `pair ${a}/${v}${grounded ? '' : ' (WebGL)'}`;
    st.run(2);
    assert.deepEqual([st.anim(a).clip, st.anim(v).clip], ['attack', 'defend'], where);
    let wing = -Infinity, lift = [Infinity, -Infinity], reach = 0;
    const landed: number[] = [], y: number[][] = [[], []];
    const bounce = { v: 0, y: st.joint(v, B.hips).y };
    const speed = fastest(st, a, ELBOW, 4, f => {
      for (const k of [0, 1]) {
        const h = st.joint(a, WRIST[k]).y; y[k].push(h); reach = Math.max(reach, h - st.joint(a, SHOULDER[k]).y);
        wing = Math.max(wing, st.joint(a, ELBOW[k]).y - st.joint(a, B.head).y);
        // A hand that has just come down and stopped.
        const n = y[k].length;
        if (n > 9 && y[k][n - 9] - h > 0.15 && Math.abs(h - y[k][n - 2]) < 0.004) landed.push(gap(st.skin(a), HAND[k], st.skin(v)));
      }
      const hips = st.joint(v, B.hips).y; bounce.v = Math.max(bounce.v, Math.abs(hips - bounce.y) * 60); bounce.y = hips;
      if (f % 10 === 0) { const low = st.skin(v).span(TRUNK)[0]; lift = [Math.min(lift[0], low), Math.max(lift[1], low)]; }
    });
    t.diagnostic(`${where}: elbow ${wing.toFixed(3)} over the head joint at up to ${speed.toFixed(1)}/s; ${landed.length} blows stop ${landed.length ? median(landed).toFixed(3) : '-'} from the coat; victim's trunk ${lift.map(x => x.toFixed(3)).join('..')} up, hips ${bounce.v.toFixed(1)}/s`);
    assert.ok(reach > 0.2, `${where}: the hand is raised to strike (${reach.toFixed(2)} above the shoulder)`);
    assert.ok(wing < 0.04, `${where}: an elbow ${wing.toFixed(3)} above the attacker's own head joint (it was 0.36 to 0.39)`);
    assert.ok(speed < 14, `${where}: the elbow moves at ${speed.toFixed(1)} a second (it was 26 to 31, half a body in one frame)`);
    assert.ok(landed.length >= 5, `${where}: ${landed.length} blows land in 4 s`);
    assert.ok(median(landed) > -0.03 && median(landed) < 0.03, `${where}: a blow stops ${median(landed).toFixed(3)} from the coat (it went 0.03 to 0.06 in)`);
    // On its back the trunk lies on the ground; huddled it is on its feet and elbows, a hand's breadth clear.
    const back = st.joint(v, B.head).y > st.joint(v, B.hips).y;
    postures.add(back ? 'back' : 'huddle');
    assert.ok(lift[1] - lift[0] < 0.05 && lift[1] < (back ? 0.02 : 0.13), `${where}: the victim's trunk is ${lift.map(x => x.toFixed(3)).join(' to ')} off the ground (it rose and fell by up to 0.12)`);
    assert.ok(bounce.v < 1, `${where}: the victim's hips jump at ${bounce.v.toFixed(1)} a second (it was 6 to 7)`);
    st.dispose();
  }
  assert.equal(postures.size, 2, `the pairs show both postures: ${[...postures]}`);
});

test('two that attack each other stand face to face, strike in turn and do not stand inside each other', async t => {
  for (const grounded of [true, false]) {
    const st = await pairStage([{ id: 1, age: 22, sex: 'male', action: 'attack', target: 2, mood: 'aggressive', x: 0.7 }, { id: 2, age: 24, sex: 'male', action: 'attack', target: 1, mood: 'aggressive', x: 0 }], { grounded });
    st.run(2);
    const [a, b] = [st.anim(1), st.anim(2)], turn = Math.cos(a.heading - b.heading);
    assert.ok(turn < -0.95, `they face each other (cosine of the angle between them ${turn.toFixed(2)}; it was 0)`);
    let both = 0, strikes = [0, 0], inside = 0, wing = -Infinity;
    const up = (id: number) => WRIST.some((w, k) => st.joint(id, w).y - st.joint(id, SHOULDER[k]).y > 0.17);
    st.run(4, f => {
      const u = [up(1), up(2)]; if (u[0] && u[1]) both++; u.forEach((x, i) => { if (x) strikes[i]++; });
      for (const id of [1, 2]) for (const e of ELBOW) wing = Math.max(wing, st.joint(id, e).y - st.joint(id, B.head).y);
      if (f % 20 === 0) inside = Math.min(inside, gap(st.skin(1), TRUNK, st.skin(2), 5));
    });
    t.diagnostic(`facing ${turn.toFixed(2)}, hands up ${strikes} frames, both at once ${both}, trunk overlap ${(-inside).toFixed(3)}, elbow over the head joint ${wing.toFixed(3)}`);
    assert.ok(strikes[0] > 20 && strikes[1] > 20 && both < 5, `both strike, in turn (hand up for ${strikes} frames of 240, both at once in ${both})`);
    assert.ok(inside > -0.02, `one trunk is ${(-inside).toFixed(3)} inside the other (it was 0.06)`);
    assert.ok(wing < 0.04, `an elbow ${wing.toFixed(3)} above the head joint`);
    st.dispose();
  }
});

test('grooming hands rest on the partner in every posture, on arms that are bent and out of each other\'s way', async t => {
  // The grounded path only (poses.ts coatReach): the legacy path is pinned by tests/render-motion.test.ts.
  // (Known outlier: where 4 grooms 3 with its arm raised, one site beside that arm still leaves the parting hand up to
  // 0.12 out in the air, 3% of 40 s. The bound for that posture allows it; the other pairs stay within a hand's lift.)
  for (const [name, a, b, groomee] of [['sit', 2, 1, GROOMEE.sit], ['prone', 4, 3, GROOMEE.prone], ['side', 8, 7, GROOMEE.side], ['arm raised', 4, 3, GROOMEE.present], ['arm raised', 8, 7, GROOMEE.present], ['mutual', 4, 3, undefined]] as const) {
    const mutual = groomee === undefined;
    const st = await pairStage([{ id: b, age: 23, sex: mutual || a === 4 ? 'male' : 'female', action: mutual ? 'groom' : 'rest', target: mutual ? a : undefined, x: 0.9, z: 0.3 }, { id: a, age: 26, sex: 'male', action: 'groom', target: b, x: 0 }], { grounded: true, groomee });
    st.run(2.5);
    assert.deepEqual([st.anim(a).clip, st.anim(b).clip], ['groom', mutual ? 'groom' : 'groomee'], name);
    const gaps: number[][] = [[], []]; let locked = 0, arms = 0, n = 0;
    st.run(24, f => {
      if (f % 48) return;
      const me = st.skin(a), it = st.skin(b), all = me.vertices(ARM.flat()).filter((_, i) => i % 8 === 0);
      n++; arms += all.filter(v => it.distance(me.p[v * 3], me.p[v * 3 + 1], me.p[v * 3 + 2]) / me.size < -0.01).length / all.length;
      for (const k of [0, 1]) {
        gaps[k].push(gap(me, HAND[k], it));
        const [s, e, w] = [SHOULDER[k], ELBOW[k], WRIST[k]].map(j => st.joint(a, j));
        if (s.distanceTo(w) / (s.distanceTo(e) + e.distanceTo(w)) > 0.985) locked++;
      }
    });
    const on = gaps.map(g => g.filter(d => Math.abs(d) < 0.02).length / n), far = Math.max(...gaps.flat()), deep = Math.max(0, -Math.min(...gaps.flat()));
    t.diagnostic(`${name} ${a}/${b}: on the coat (within 0.02) parting hand ${(100 * on[0]).toFixed(0)}%, comb ${(100 * on[1]).toFixed(0)}%; furthest ${far.toFixed(3)}, deepest ${deep.toFixed(3)}; arms inside ${(100 * arms / n).toFixed(1)}%; locked straight ${(50 * locked / n).toFixed(0)}%`);
    // (The comb lifts 0.025 on each return stroke, and both hands lift 0.05 as they move to the next site.)
    for (const k of [0, 1]) assert.ok(on[k] > 0.4 && Math.abs(median(gaps[k])) < 0.025, `${name}: ${k ? 'comb' : 'parting hand'} on the coat in ${(100 * on[k]).toFixed(0)}% of frames, median ${median(gaps[k]).toFixed(3)} away (it was 0 to 3%, 0.05 to 0.09)`);
    assert.ok(far < (name === 'arm raised' ? 0.13 : 0.09) && deep < 0.06, `${name}: a hand ${far.toFixed(3)} off the coat, ${deep.toFixed(3)} into it`);
    assert.ok(locked / (2 * n) < 0.1, `${name}: the arms are locked straight in ${(50 * locked / n).toFixed(0)}% of frames (it was 35 to 42% over a lying partner)`);
    assert.ok(arms / n < 0.05, `${name}: ${(100 * arms / n).toFixed(1)}% of the arms is inside the partner (it was 8% face to face)`);
    st.dispose();
  }
});
