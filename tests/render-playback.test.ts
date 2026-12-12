import assert from 'node:assert/strict';
import test from 'node:test';
import { TICK_HOURS, advancePlayback, createPlayback, createTrack, pushSample, sampleAt } from '../src/render/creatures/playback';
import { collectCues, createCues } from '../src/render/creatures/social';
import { rainEdge, type Anim } from '../src/render/creatures';
import type { World } from '../src/types';

/**
 * Drives playback like the frame loop: a fixed-step clock accrues eco-seconds, whole 15 s ticks move an animal
 * `step` metres along x, and each frame samples the rendered x. Returns per-frame rendered speed (m per real s).
 */
function play(ecoPerSecond: number, frames: number, dts: (f: number) => number, step = 0.6, block?: (f: number) => boolean) {
  const pb = createPlayback(), tr = createTrack();
  let acc = 0, time = 0, x = 0, last = NaN;
  const speeds: number[] = [], xs: number[] = [];
  for (let f = 0; f < frames; f++) {
    const dt = dts(f);
    if (block?.(f)) acc = 0; // lockstep: the clock forgets accrued time while waiting
    else { acc += dt * ecoPerSecond; while (acc >= 15) { acc -= 15; time += TICK_HOURS; x += step; } }
    if (advancePlayback(pb, time, acc / 15) || tr.n === 0) pushSample(tr, time, x, 0, 0);
    sampleAt(tr, pb.renderT);
    if (Number.isFinite(last)) speeds.push((tr.x - last) / dt);
    last = tr.x; xs.push(tr.x);
  }
  return { speeds, xs };
}
const spread = (v: number[]) => { const m = v.reduce((a, b) => a + b, 0) / v.length; return Math.max(...v.map(s => Math.abs(s - m))) / m; };

test('constant sim velocity renders as constant screen velocity at 1 min/s, 10 min/s, 1 h/s and 6 h/s', () => {
  for (const rate of [60, 600, 3600, 21600]) {
    // At 6 h/s a 0.6 m/tick walker covers 14 m per frame, past the relocation cut; use a slow mover there.
    const step = rate > 3600 ? 0.1 : 0.6;
    const { speeds } = play(rate, 600, () => 1 / 60, step);
    const steady = speeds.slice(120);
    const expected = step / 15 * rate;
    assert.ok(spread(steady) < 0.01, `${rate} eco-s/s: per-frame speed varies ${(spread(steady) * 100).toFixed(2)}%`);
    assert.ok(Math.abs(steady.reduce((a, b) => a + b, 0) / steady.length - expected) / expected < 0.01, `${rate}: mean speed off`);
  }
});

test('uneven frame times still give even motion per real second', () => {
  const { speeds } = play(600, 600, f => (f % 3 === 0 ? 0.021 : 0.0145));
  assert.ok(spread(speeds.slice(120)) < 0.02, `speed varies ${(spread(speeds.slice(120)) * 100).toFixed(2)}%`);
});

test('a lockstep block holds the animal still and never moves it backwards', () => {
  const { xs } = play(60, 400, () => 1 / 60, 0.6, f => f >= 150 && f < 250);
  for (let i = 1; i < xs.length; i++) assert.ok(xs[i] >= xs[i - 1] - 1e-12, `moved back at frame ${i}`);
  assert.ok(xs[249] - xs[200] < 1e-9, 'moved while blocked');
  assert.ok(xs[399] > xs[250], 'resumed after the block');
});

test('relocations cut instead of sliding, and a single sample renders in place', () => {
  const pb = createPlayback(), tr = createTrack();
  advancePlayback(pb, 0, 0); pushSample(tr, 0, 1, 2, 3); sampleAt(tr, pb.renderT);
  assert.deepEqual([tr.x, tr.y, tr.z], [1, 2, 3]);
  advancePlayback(pb, TICK_HOURS, 0.5); pushSample(tr, TICK_HOURS, 40, 0, 3); sampleAt(tr, pb.renderT);
  assert.equal(tr.x, 40); assert.equal(tr.jumped, true);
});

function drawnSignals(...kinds: World['interactions'][number]['kind'][]) {
  const list = [0, 3, 1.5, 20].map((x, i) => ({
    id: i + 1, chimp: Object.freeze({ alive: true, troopId: 1, heading: 0 }),
    track: { x, y: 0, z: 0, jumped: false }, tx: x, tz: 0, late: 0, heading: 0,
    cues: createCues(), morph: { size: 1.4 }, act: 'rest', actTarget: -1, drumTree: -1,
  } as Anim));
  const anims = new Map(list.map(a => [a.id, a]));
  const world = Object.freeze({
    troops: [{ id: 1, alphaId: 1 }], time: 2, stimuli: [],
    interactions: kinds.map((kind, i) => Object.freeze({
      kind, id: i + 8, actorId: 1, targetId: 2, participants: [2, 1, 3], start: 1, end: null,
    })),
  }) as unknown as World;
  function step(t: number, dt = 0.01, cut = false, locks = true) {
    for (const a of list) a.tx = a.track.x;
    collectCues(world, list, anims, t, dt, 15, () => 0, cut, locks);
  }
  return { list, world, step };
}

test('coalition and chase share drawn time while keeping allies distinct and paths intact', () => {
  const { list, step, world } = drawnSignals('coalition', 'chase');
  const [a, b, ally, far] = list, before = JSON.stringify(world);
  a.act = 'charge'; a.actTarget = b.id;
  b.act = 'flee'; b.actTarget = a.id; b.late = 0.2;
  step(1.1);
  assert.equal(a.cues.chase.active, false);
  list.reverse();
  step(1.3);
  step(1.4, 0.2);
  assert.equal(a.cues.coalition.other, ally.id);
  assert.equal(a.cues.coalition.weight, ally.cues.coalition.weight);
  assert.equal(a.cues.coalition.weight, 1);
  assert.ok(ally.cues.ally && !b.cues.ally && !far.cues.ally);
  assert.ok(Math.hypot(ally.tx - ally.track.x, ally.tz - ally.track.z) <= 0.18 * ally.morph.size);
  assert.ok(b.cues.fleeing);
  for (let i = 0; i < 30; i++) step(1.5);
  assert.ok(b.cues.glance > 0);
  b.actTarget = -1;
  step(1.6);
  assert.ok(!b.cues.fleeing && !b.cues.glance);
  assert.equal(JSON.stringify(world), before);
});

test('rain episodes release once and require a descending reachable hand for wet impact', () => {
  for (const level of [undefined, NaN, 0.4]) {
    const { list: [a], step } = drawnSignals('rain-display');
    const c = a.cues, query = { groundHeight: () => 0, waterLevelAt: () => level ?? NaN };
    step(1);
    assert.equal(c.phase, 'off');
    a.act = 'display';
    step(1, 0);
    assert.equal(c.phase, 'off');
    step(1);
    assert.equal(c.phase, 'drag');
    step(1, 0.68);
    assert.ok(c.release && c.released);
    rainEdge(c, a.id, 1, 0.8, 2, 1, query, true);
    assert.ok(!c.impact.pending);
    step(1, 0);
    assert.ok(!c.release);
    rainEdge(c, a.id, 1, (level || 0) + 0.02, 2, 1, query, true);
    assert.ok(c.impact.pending);
    assert.equal(c.impact.wet, level === 0.4);
    c.impact.pending = false;
    rainEdge(c, a.id, 1, level || 0, 2, 1, query, true);
    assert.ok(!c.impact.pending);
    step(1, 0.01, true);
    assert.ok(!c.release && !c.impact.pending);
  }
});

test('takeover flare requires a fresh crossing and reaches nearby witnesses only', () => {
  const { list: [winner, witness, directed, far], step } = drawnSignals('takeover');
  directed.act = 'pant-grunt'; directed.actTarget = winner.id;
  step(0.99);
  step(1.01);
  step(1.2, 0.35);
  assert.equal(winner.cues.takeover.weight, 1);
  assert.equal(witness.cues.winner, winner.id);
  assert.equal(directed.cues.witness, 1);
  assert.equal(far.cues.winner, -1);
  step(1.3, 1.6);
  step(1.4);
  assert.ok(!winner.cues.takeover.active);
  const old = drawnSignals('takeover');
  old.step(1.5);
  assert.ok(!old.list[0].cues.takeover.active);
});
