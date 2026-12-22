import assert from 'node:assert/strict';
import test from 'node:test';
import { B } from '../src/render/creatures/rig';
import { HAND, TRUNK, gap, pairStage, type PairStage, type Who } from './helpers/pair-stage';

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
