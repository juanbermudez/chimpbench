import assert from 'node:assert/strict';
import test from 'node:test';
import { JUMP2, TICK_HOURS, advancePlayback, createPlayback, createTrack, maxTickStep, pushSample, relocationJump2 } from '../src/render/creatures/playback';
import { resolveParams } from '../src/sim/params';
import { pchipTangent, sampleSmooth } from '../src/render/creatures/motion';
import { IDLE, constrainRider, riderEnvelope } from '../src/render/creatures/secondary';
import { createStage, stageGolden } from './helpers/creature-stage';
import { Line3, Vector3 } from 'three';

test('the smooth path passes through every sim sample', () => {
  const tr = createTrack();
  const pts = [[0, 0], [0.6, 0.1], [1.1, 0.5], [1.3, 1.2], [1.3, 1.9], [1.0, 2.4]];
  pts.forEach(([x, z], i) => pushSample(tr, i * TICK_HOURS, x, 0, z));
  for (let i = 1; i < pts.length - 1; i++) {
    sampleSmooth(tr, i * TICK_HOURS);
    assert.ok(Math.abs(tr.x - pts[i][0]) < 1e-9 && Math.abs(tr.z - pts[i][1]) < 1e-9, `sample ${i}`);
  }
});

test('velocity is continuous across samples while playback runs two ticks behind', () => {
  // A curving walk with uneven steps, played like the frame loop at 1 min/s.
  const pb = createPlayback(), tr = createTrack();
  let acc = 0, time = 0, k = 0;
  const pos = (n: number) => [Math.sin(n * 0.4) * 3 + n * 0.3, Math.cos(n * 0.3) * 2];
  let prevV: [number, number] | null = null, worst = 0, maxV = 0;
  for (let f = 0; f < 900; f++) {
    acc += (1 / 60) * 60;
    while (acc >= 15) { acc -= 15; time += TICK_HOURS; k++; }
    const [x, z] = pos(k);
    if (advancePlayback(pb, time, acc / 15, 2) || tr.n === 0) pushSample(tr, time, x, 0, z);
    sampleSmooth(tr, pb.renderT);
    if (f > 60) {
      if (prevV) worst = Math.max(worst, Math.hypot(tr.vx - prevV[0], tr.vz - prevV[1]));
      maxV = Math.max(maxV, Math.hypot(tr.vx, tr.vz));
    }
    prevV = [tr.vx, tr.vz];
  }
  // Per-frame velocity change stays small relative to the speed (a kink would jump by a large fraction of it).
  assert.ok(worst / maxV < 0.08, `velocity jumps ${(worst / maxV * 100).toFixed(1)}% of max speed in one frame`);
});

test('stop-go motion eases into the stop without overshoot', () => {
  const tr = createTrack();
  const xs = [0, 0.5, 1.0, 1.5, 1.5, 1.5];
  xs.forEach((x, i) => pushSample(tr, i * TICK_HOURS, x, 0, 0));
  let last = -Infinity;
  for (let s = 0; s <= 200; s++) {
    sampleSmooth(tr, (s / 200) * 5 * TICK_HOURS);
    assert.ok(tr.x <= 1.5 + 1e-9, 'overshot the stop');
    assert.ok(tr.x >= last - 1e-9, 'moved backwards');
    last = tr.x;
  }
  sampleSmooth(tr, 3 * TICK_HOURS);
  assert.ok(Math.abs(tr.vx) < 1e-9, 'arrives at rest');
});

test('pchip tangents are zero at extrema and bounded by the slopes', () => {
  assert.equal(pchipTangent(1, -1, 1, 1), 0);
  assert.equal(pchipTangent(0, 2, 1, 1), 0);
  const m = pchipTangent(1, 3, 1, 1);
  assert.ok(m > 1 && m < 3);
});

test('relocations cut instead of sliding', () => {
  const tr = createTrack();
  pushSample(tr, 0, 0, 0, 0); pushSample(tr, TICK_HOURS, 0.5, 0, 0); pushSample(tr, 2 * TICK_HOURS, 40, 0, 0);
  sampleSmooth(tr, 1.5 * TICK_HOURS);
  assert.equal(tr.jumped, true); assert.equal(tr.x, 40);
});

test('relocation threshold from the world: a field patrol walking home stays smooth, a teleport still cuts', () => {
  const field = resolveParams('field'), compressed = resolveParams('compressed');
  const jump2 = relocationJump2(field);
  assert.equal(Math.sqrt(jump2), 2 * maxTickStep(field), 'twice the largest legal tick step');
  assert.ok(Math.sqrt(relocationJump2(compressed)) >= Math.sqrt(JUMP2), 'never under the 6 m floor');
  assert.equal(relocationJump2({ runMps: 0.1, climbMps: 0.1, walkMps: 0.05, tickSeconds: 15 }), JUMP2, 'slow worlds keep 6 m');
  // Field profile: 6.8 m per tick (patrol return, 1.3 × 0.35 m/s) along x, then a 200 m jump (a save loaded).
  const step = 6.8, tr = createTrack();
  for (let i = 0; i < 5; i++) pushSample(tr, i * TICK_HOURS, i * step, 0, 0);
  let prev = -1;
  for (let s = 0; s <= 40; s++) {
    const t = TICK_HOURS * (1 + s / 20);
    sampleSmooth(tr, t, jump2);
    assert.equal(tr.jumped, false);
    assert.ok(tr.x > prev, 'moves forward every frame');
    assert.ok(Math.abs(tr.vx * TICK_HOURS - step) < 1e-6, 'constant speed: one step per tick');
    prev = tr.x;
  }
  sampleSmooth(tr, 2.5 * TICK_HOURS);
  assert.equal(tr.jumped, true, 'the fixed 6 m threshold would have cut this walk');
  pushSample(tr, 5 * TICK_HOURS, 4 * step + 200, 0, 0);
  sampleSmooth(tr, 4.5 * TICK_HOURS, jump2);
  assert.equal(tr.jumped, true); assert.equal(tr.x, 4 * step + 200);
});

test('posed rider clears both maternal capsules within 6 cm of its independent reference', () => {
  for (const sign of [-1, 1]) for (const bend of [0, 0.3, -0.9, 1]) {
    const e = riderEnvelope();
    e.side.set([0, 0, sign]); e.lateral.set([1, 0, 0]); e.radii.set([0.22, 0.25]);
    const springs = [{ v: 0 }, { v: 0 }, { v: -sign }];
    for (let i = 0; i < 120; i++) {
      e.axis.set([0, 0, 0, 0, bend === 1 ? 0 : 0.2, 0, 0.1, 0.4, bend]);
      e.point.set([0, 0.2, -sign * 0.1 * Math.sin(i)]);
      e.reference.set([i / 300, 0.2, sign * 0.1]);
      constrainRider(e, springs);
      for (const p of [e.point, e.reference]) for (let j = 0; j < 2; j++) {
        const line = new Line3(new Vector3().fromArray(e.axis, j * 3), new Vector3().fromArray(e.axis, j * 3 + 3));
        const v = new Vector3().fromArray(p);
        assert.ok(line.closestPointToPoint(v, true, new Vector3()).distanceTo(v) >= e.radii[j] - 1e-8);
      }
      assert.ok(new Vector3().fromArray(e.point).distanceTo(new Vector3().fromArray(e.reference)) <= 0.060);
    }
  }
});

// --- Rig ABI v2 + Wave 2 C2-E biomechanics on the whole layer: a headless stage of 49 scripted animals ---------------
test('the layer draws deterministic rows with C2-E biomechanics: 600 frames of 49 animals hash to the locked golden', async () => {
  // Bones 0..30 and parameter texels P0..P7 of every animal, every frame (walk, climb, groom, carry, display, play,
  // forced scratching), after Wave 2 C2-E integration (gaitV2, girdle, contact, rotinert, leap, cling, gaze, breath,
  // earFlickStep, groom SDF) with Node 22.19.0.
  const g = await stageGolden();
  assert.deepEqual(g.lods, [9, 33, 6, 1], 'animals at every body level');
  for (const clip of ['walk', 'climb', 'groom', 'groomee', 'carryDorsal', 'display', 'pantHoot', 'play', 'forage', 'rest']) assert.ok(g.clips.includes(clip), `${clip} on stage`);
  assert.ok(g.scratching > 100, `${g.scratching} scratching samples`);
  assert.equal(g.hash, 'caeac869f484a874f43ce89de910fa13006344a83d1f534b75067c70f3162d39');
});

test('GR-6: the whole skeleton and trunk are each solved at most once per animal per frame; post-FK passes solve limbs only', async () => {
  const stage = createStage();
  await stage.ready();
  stage.step(1 / 60); // the first frame takes the animals on
  const anims = stage.ids.map(id => stage.anim(id)), n = anims.length;
  const full = new Uint32Array(n), limb = new Uint32Array(n), trk = new Uint32Array(n);
  const kinds = ['walk', 'climb', 'groom', 'carry', 'scratch', 'display'] as const;
  const seen: Record<string, { frames: number; whole: number; most: number; limbs: number; trunk: number }> = {};
  for (const k of kinds) seen[k] = { frames: 0, whole: 0, most: 0, limbs: 0, trunk: 0 };
  const kindsOf = (a: (typeof anims)[number]) => {
    const out: string[] = [];
    if (a.clip === 'walk') out.push('walk');
    if (a.clip === 'climb' || a.clip === 'clingTrunk') out.push('climb');
    if (a.clip === 'groom') out.push('groom');
    if (a.clip === 'carryDorsal' || a.carry > 0.5) out.push('carry');
    if (a.scratchK > 0.01) out.push('scratch');
    if (a.clip === 'display' || a.clip === 'swagger' || a.clip === 'pantHoot') out.push('display');
    return out;
  };
  const run = (frames: number) => {
    for (let f = 0; f < frames; f++) {
      for (let i = 0; i < n; i++) { full[i] = anims[i].fk.solves[0]; limb[i] = anims[i].fk.solves[1]; trk[i] = anims[i].fk.solves[2]; }
      stage.step(1 / 60);
      for (let i = 0; i < n; i++) {
        const a = anims[i], whole = a.fk.solves[0] - full[i], limbs = a.fk.solves[1] - limb[i], trunk = a.fk.solves[2] - trk[i];
        assert.ok(whole <= 1, `frame ${f}: animal ${a.id} (${a.clip}) solved whole ${whole} times`);
        assert.ok(trunk <= 1, `frame ${f}: animal ${a.id} (${a.clip}) solved trunk ${trunk} times`);
        for (const k of kindsOf(a)) { const s = seen[k]; s.frames++; s.whole += whole; s.most = Math.max(s.most, whole); s.limbs += limbs; s.trunk += trunk; }
      }
    }
  };
  run(300);
  stage.layer.debug.idleForce = { kind: IDLE.scratch };
  run(240);
  stage.layer.debug.idleForce = undefined;
  for (const k of kinds) {
    const s = seen[k];
    assert.ok(s.frames > 200, `${k}: ${s.frames} animal-frames`);
    assert.ok(s.whole > 0 && s.most === 1, `${k}: ${s.whole} whole solves, at most ${s.most} in a frame`);
  }
  // C2 pre-FK two-girdle contact solves the trunk once before the single whole solve on grounded walkers; climbing,
  // grooming, infant cling and scratching solve dirty limbs only after FK.
  assert.ok(seen.walk.trunk > 50, `walk: ${seen.walk.trunk} pre-FK trunk solves`);
  for (const k of ['climb', 'groom', 'scratch']) assert.ok(seen[k].limbs > 50, `${k}: ${seen[k].limbs} limb solves`);
  stage.dispose();
});
