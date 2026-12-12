import assert from 'node:assert/strict';
import test from 'node:test';
import type { Interaction, World } from '../src/types';
import { axisSide, crossesLine, groupFrame, outsideDeadZone, pushOutOfTrunks, sightBlocked, tooSimilar, trunkBlocks, capsuleEntry, coverage, coverageScratch, createView, grazingEligible, scoreSubject, setBasis } from '../src/render/env/camera-rules';
import { createCameraRig, resolveGroup } from '../src/render/env/camera';
import { packProxyRow, proxyRow } from '../src/render/creatures';
import { Vector3 } from 'three';
import { B, createFK, createMorph } from '../src/render/creatures/rig';

const trunks = new Float32Array([0, 0, 0.5, 12, 10, 0, 0.8, 15]);

test('trunk avoidance keeps the camera radius + pad from every trunk', () => {
  const out = [0, 0];
  for (const [x, z] of [[0.3, 0.2], [0, 0.9], [10.5, 0.1], [-0.2, -0.1]]) {
    pushOutOfTrunks(x, z, trunks, 0.6, out);
    for (let i = 0; i < trunks.length; i += 4) assert.ok(Math.hypot(out[0] - trunks[i], out[1] - trunks[i + 1]) >= trunks[i + 2] + 0.6 - 1e-6);
  }
  assert.equal(pushOutOfTrunks(5, 5, trunks, 0.6, out), false);
});

test('sight tests see trunks between camera and subject, not behind or above the crown base', () => {
  assert.equal(sightBlocked(-5, 1.5, 0, 5, 1.5, 0, trunks, 0.1), true);
  assert.equal(sightBlocked(-5, 1.5, 3, 5, 1.5, 3, trunks, 0.1), false);
  assert.equal(sightBlocked(-5, 20, 0, 5, 20, 0, trunks, 0.1), false, 'above the crown base');
});

test('sightBlocked skips only the host tree: a trunk beside a ground forager still counts', () => {
  // Forager 1 m past trunk 0 (bark gap 0.5 m), camera on the far side.
  assert.equal(sightBlocked(-5, 1.5, 0, 1.0, 1.5, 0, trunks, 0.1), true, 'a non-host trunk beside the subject blocks');
  assert.equal(sightBlocked(-5, 1.5, 0, 1.0, 1.5, 0, trunks, 0.1, 0), false, 'the host tree is skipped');
  assert.equal(trunkBlocks(-5, 1.5, 0, 1.0, 1.5, 0, trunks, 0, 0.1), true, 'the host trunk alone blocks (re-orbit)');
  assert.equal(trunkBlocks(-5, 1.5, 0, 1.0, 1.5, 0, trunks, 1, 0.1), false);
});

test('the shot-grammar validator rejects cuts that cross the line of action', () => {
  const side = axisSide(0, 0, 4, 0, 2, 3);
  assert.equal(crossesLine(side, 0, 0, 4, 0, 1, 5), false);
  assert.equal(crossesLine(side, 0, 0, 4, 0, 1, -5), true);
  assert.equal(tooSimilar(0, 0.3), true);
  assert.equal(tooSimilar(0, 0.7), false);
});

test('the dead zone ignores sub-threshold motion', () => {
  assert.equal(outsideDeadZone(0.3, 8, 0.08), false);
  assert.equal(outsideDeadZone(0.7, 8, 0.08), true);
});

// Stage W14: the cinematic director's subject (camera-rules.ts groupFrame). subjectOf read each participant's position
// into the vector it was summing into: an episode of one animal was framed at twice its coordinates.
test('an episode is framed on its actor and the participants near it, wherever the caller keeps its result', () => {
  const at: Record<number, [number, number, number]> = { 2: [-47.3, 1, 4.9], 3: [-40.6, 1, 2.8], 9: [43, 1, 5] };
  const pos = (id: number, o: Float64Array) => { const p = at[id]; if (!p) return false; o[0] = p[0]; o[1] = p[1]; o[2] = p[2]; return true; };
  const out = new Float64Array(3);
  // One animal (a display, participants [actor]): exactly where it is, not at twice its coordinates.
  assert.equal(groupFrame([2], 2, pos, 12, out), 1.6);
  assert.deepEqual([...out], [-47.3, 1, 4.9]);
  // Two within 12 m: their middle, sized to hold both.
  const size = groupFrame([2, 3], 2, pos, 12, out);
  assert.ok(Math.abs(out[0] - (-43.95)) < 1e-9 && Math.abs(out[2] - 3.85) < 1e-9 && size > 1.6);
  // A target 90 m off is left out: the actor alone.
  groupFrame([2, 9], 2, pos, 12, out);
  assert.deepEqual([...out], [-47.3, 1, 4.9]);
  // Nobody drawn: 0, and out untouched by any other caller's data.
  assert.equal(groupFrame([5, 6], 5, pos, 12, out), 0);
});

test('capsules handle end caps, tangency, interior, parallel axes and rearward misses', () => {
  const p = [0, 0, 0, 0, 1, 0], ray = [0, 0, -1];
  assert.equal(capsuleEntry([0, 0.5, 0], ray, p, 0, 3, 1), 0);
  assert.equal(capsuleEntry([0, 3, 0], [0, -1, 0], p, 0, 3, 1), 1);
  assert.equal(capsuleEntry([1, 0.5, 3], ray, p, 0, 3, 1), 3);
  assert.equal(capsuleEntry([0, 0, 3], ray, p, 0, 0, 1), 2);
  assert.equal(capsuleEntry([0, 0, -3], ray, p, 0, 3, 1), Infinity);
});

function actor(id: number, x: number, z: number) {
  const r = proxyRow();
  r.id = id; r.size = 1.4; r.ageS = 0;
  for (let i = 0; i < 27; i += 3) r.points.set([x, i < 12 ? 0.6 + 0.08 * i : 0, z], i);
  return r;
}

test('coverage counts foreground bodies, clipped heads and only deep self overlap', () => {
  const a = actor(1, 0, 0), v = createView(), s = coverageScratch(), out = coverage();
  setBasis(v, 0, 1, 4, 0, 1, 0);
  v.projection[0] = 2; v.projection[5] = 3;
  for (const z of [0.3, 0.6, 0.9, -0.9]) {
    const rows = [a, actor(2, 0, z)];
    scoreSubject(v, a, { rows, count: 2, serial: 1 }, false, s, out);
    assert.equal(out.seen < 16, z > 0);
    assert.equal(out.selfHits, 0);
  }
  a.points.set([0, 1.32, 1.1], 12);
  scoreSubject(v, a, { rows: [a], count: 1, serial: 2 }, true, s, out);
  assert.ok(out.selfHits > 0);
  a.low = true;
  assert.ok(grazingEligible(a, v.forward, 3.8, 0.14));
  assert.ok(!grazingEligible(a, v.forward, 3.8, Math.PI / 6));
  a.ageS = 0.31;
  assert.ok(!grazingEligible(a, v.forward, 3.8, 0.14));
  v.projection[9] = -1;
  scoreSubject(v, a, { rows: [a], count: 1, serial: 2 }, false, s, out);
  assert.equal(out.headSeen, 0);
});

test('crowd of 40, trial 208: a body behind four missed bounding spheres blocks all 16 rays', () => {
  let seed = 1660154880;
  const draw = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const pose = [[0, 0.45, 0], [0, 0.6, 0.02], [0, 0.75, 0.05], [0, 0.95, 0.12],
    [-0.3, 0.4, 0.15], [0.3, 0.4, 0.15], [-0.15, 0, 0], [0.15, 0, 0], [0, 0, 0]];
  const rows = Array.from({ length: 40 }, (_, id) => {
    const angle = id ? draw() * 6.28 : 0, radius = id ? 0.8 + draw() * 6 : 0;
    const x = Math.cos(angle) * radius, z = Math.sin(angle) * radius;
    const yaw = draw() * 6.28, c = Math.cos(yaw), s = Math.sin(yaw);
    const row = actor(id, x, z);
    pose.forEach(([u, h, w], i) => row.points.set([
      x + (u * c + w * s) * row.size, h * row.size, z + (w * c - u * s) * row.size,
    ], i * 3));
    return row;
  });
  const v = createView(), scratch = coverageScratch(), out = coverage();
  const az = draw() * 6.28, dist = 6 + draw() * 6;
  setBasis(v, Math.cos(az) * dist, 1 + draw() * 3, Math.sin(az) * dist, 0, 0.9, 0);
  v.projection[0] = 1.5; v.projection[5] = 2.4;
  scoreSubject(v, rows[0], { rows, count: rows.length, serial: 1 }, false, scratch, out);
  assert.ok(scratch.count > 4);
  assert.equal(out.otherHits, 16);
  assert.equal(out.seen, 0);
});

test('director orders real participants, drops duplicates, and keeps numeric prey ids out', () => {
  const ids = Array(6).fill(-1);
  const pos = (id: number, out: Float64Array) => { out.set([id, 0, 0]); return id !== 7; };
  const episode: Interaction = { actorId: 1, targetId: 3, participants: [2, 3, 3, 1, 20], kind: 'groom',
    id: 10, start: 0, end: null, intensity: 1, position: [0, 0, 0], troopId: 1 };
  const read = () => resolveGroup(episode, -1, pos, ids, new Float64Array(3), new Float64Array(3));
  assert.equal(read(), 3); assert.deepEqual(ids.slice(0, 3), [1, 3, 2]);
  episode.kind = 'hunt'; episode.participants = [1, 2]; assert.equal(read(), 2);
  episode.actorId = 7; assert.equal(read(), 2); assert.equal(ids[0], 1);
});

function cameraElement() {
  const ownerDocument = new EventTarget();
  return Object.assign(new EventTarget(), { style: {}, ownerDocument, getRootNode: () => ownerDocument }) as unknown as HTMLElement;
}

function direct(blocked: boolean, fallback: boolean) {
  const rows = [actor(1, -1, 0), actor(2, 1, 0), actor(3, 0, 0)];
  const world = { size: 160, seed: 48, time: 0, chimps: rows.map(r => ({ id: r.id, alive: true, action: 'groom' })),
    interactions: [{ kind: 'groom', id: 10, actorId: 1, targetId: 2, participants: [2, 1], start: 0, end: null, intensity: 1 }] } as World;
  const snap = { serial: 1, rows, count: 3 };
  const rig = createCameraRig(cameraElement(), world, () => 0, (id, out) => { const p = rows[id - 1]?.points; if (!p) return false; out.set(p[0], 0, p[2]); return true; },
    blocked ? new Float32Array([0, 0, 0, 100, 1]) : new Float32Array(), undefined, { keptProxies: () => fallback ? undefined : snap });
  rig.resize(1440, 900); rig.setView('cinematic', null);
  for (let i = 0; i < 900; i++) {
    snap.serial++;
    rig.update(1 / 60, i / 60, null);
    if (blocked) assert.equal(rig.subjectCount, 0);
    else if (rig.subjectCount) assert.deepEqual(rig.subjectIds.slice(0, 2), [1, 2]);
  }
  rig.dispose();
  return rig.log.cuts;
}
test('seeded time-sliced cuts use positional fallback, preserve the pair side and reject unsafe cranes', () => {
  const first = direct(false, false);
  assert.ok(first.length > 0 && first.length <= 3);
  assert.deepEqual(direct(false, false), first);
  assert.ok(first.every(c => c.side === first[0].side));
  assert.ok(direct(false, true).length > 0);
  assert.equal(direct(true, false).length, 0);
});

test('proxy packing retains final world-space feet, posed head, rider and host across slot reuse', () => {
  const r = proxyRow(), points = r.points, fk = createFK();
  fk.p.set([0.25, 0.5, 0.75], B.footR * 3);
  const a: Parameters<typeof packProxyRow>[1] = { id: 5, morph: createMorph(), carry: 2, clip: 'carryDorsal', poseAge: 0.125,
    bx: 16031, by: 5, bz: -70000, bodyQ: new Float32Array([0, 0, 0, 1]), fk,
    lift: 0.125, head: new Vector3(16031, 5.3, -70000) };
  packProxyRow(r, a, 7);
  assert.deepEqual([...points.slice(9, 12)], a.head.toArray());
  assert.deepEqual([...points.slice(21)], [16031.25, 5.625, -69999.25, 16031, 5, -70000]);
  assert.deepEqual([r.carried, r.low, r.hostTree, r.ageS], [true, true, 7, 0.125]);
  a.head.y = 6;
  packProxyRow(r, { ...a, id: 3, carry: 0, poseAge: 0 }, -1);
  assert.deepEqual([r.carried, r.low, r.id, r.hostTree, r.ageS], [false, false, 3, -1, 0]);
  assert.equal(r.points, points);
});

test('low close follow corrects foreground overlap, then returns to the requested orbit without drift', () => {
  const target = actor(1, 0, 0), other = actor(2, 0, 1.2);
  target.low = true;
  const snap = { rows: [target, other], count: 2, serial: 1 };
  const world = { size: 160, seed: 48, time: 0, chimps: [{ id: 1, alive: true, action: 'rest' }], interactions: [] } as unknown as World;
  const rig = createCameraRig(cameraElement(), world, () => 0, (id, p) => { p.set(0, 0, 0); return id === 1; },
    new Float32Array(), undefined, { keptProxies: () => snap });
  rig.resize(1440, 900);
  rig.setView('close', 1);
  const settle = () => {
    for (let i = 0; i < 150; i++) rig.update(1 / 60, ++snap.serial / 60, 1);
    return rig.camera.position.clone();
  };
  rig.setOrbit(3.8, 8 * Math.PI / 180, Math.PI / 2, true);
  const requested = rig.camera.position.clone();
  const corrected = settle();
  assert.ok(requested.distanceTo(corrected) > 0.1);
  snap.count = 1;
  assert.ok(requested.distanceTo(settle()) < 0.01);
  snap.count = 2;
  rig.setOrbit(3.8, Math.PI / 6, Math.PI / 2, true);
  const clear = rig.camera.position.clone();
  assert.ok(clear.distanceTo(settle()) < 0.01);
  rig.dispose();
});
