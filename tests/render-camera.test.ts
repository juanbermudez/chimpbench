import assert from 'node:assert/strict';
import test from 'node:test';
import type { Interaction, World } from '../src/types';
import { axisSide, crossesLine, groupFrame, outsideDeadZone, pushOutOfTrunks, sightBlocked, tooSimilar, trunkBlocks, capsuleEntry, coverage, coverageScratch, createView, grazingEligible, scoreSubject, setBasis } from '../src/render/env/camera-rules';
import { createCameraRig, resolveGroup, type RigOptions } from '../src/render/env/camera';
import { packProxyRow, proxyRow } from '../src/render/creatures';
import { OrthographicCamera, PerspectiveCamera, Raycaster, Vector2, Vector3 } from 'three';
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

function navigation(size = 160, opts?: RigOptions) {
  const el = cameraElement();
  el.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 700 }) as DOMRect;
  const world = { size, chimps: [{ id: 1, alive: true }, { id: 2, alive: true }] } as World;
  const rig = createCameraRig(el, world, () => 0, (id, out) => {
    out.set(id === 1 ? 24 : -18, 0, 0); return true;
  }, new Float32Array(), undefined, opts);
  rig.resize(1000, 700);
  let frame = 0;
  const tick = (n = 1) => { for (let i = 0; i < n; i++) rig.update(1 / 60, ++frame / 60, null); };
  const key = (key: string, down = true, shiftKey = false) => el.ownerDocument.dispatchEvent(
    Object.assign(new Event(down ? 'keydown' : 'keyup', { cancelable: true }), { key, shiftKey }));
  const wheel = (deltaY: number) => el.dispatchEvent(Object.assign(new Event('wheel', { cancelable: true }),
    { clientX: 610, clientY: 385, deltaMode: 0, deltaY }));
  return { rig, el, tick, key, wheel };
}

test('a macro orbit tracks the posed head at 0.65 m and projects it onto the inset pick ray', () => {
  const row = actor(1, 24, 0);
  const poses = { rows: [actor(2, -18, 0), row], serial: 5, count: 2 };
  const { rig, tick, wheel } = navigation(160, { keptProxies: () => poses });
  assert.equal(rig.setHeadOrbit(1, 0.15, 0.8), false);
  rig.setView('close', 2);
  rig.setInsets({ left: 0, right: 220, top: 70, bottom: 0 });
  const head = new Vector3(24.28, 0.92, -0.37);
  const ray = new Raycaster();
  for (const az of [0, Math.PI / 4, Math.PI / 2]) {
    head.toArray(row.points, 9);
    assert.ok(rig.setHeadOrbit(1, 0.15, az));
    const cam = rig.camera;
    assert.ok(cam instanceof PerspectiveCamera);
    assert.ok(cam.near > 0 && cam.near < 0.4);
    assert.equal(cam.fov, 42);
    assert.equal(rig.blending, false);
    const check = () => {
      assert.equal(rig.followId, 1);
      assert.deepEqual(rig.subjectIds.slice(0, rig.subjectCount), [1]);
      assert.ok(rig.target.distanceTo(head) < 1e-9);
      const arm = new Vector3(Math.cos(az) * Math.cos(0.15), Math.sin(0.15), Math.sin(az) * Math.cos(0.15));
      assert.ok(cam.position.distanceTo(arm.multiplyScalar(0.65).add(head)) < 1e-9);
      assert.ok(Math.abs(rig.focusDistance - 0.65) < 1e-9 && Math.abs(cam.focus - 0.65) < 1e-9);
      ray.setFromCamera(new Vector2(-0.22, -0.1), cam);
      assert.ok(ray.ray.distanceToPoint(head) < 1e-9);
      assert.ok(Math.abs(head.clone().project(cam).z) < 1);
    };
    check();
    head.x += 0.18; head.y += 0.1;
    head.toArray(row.points, 9); poses.serial++;
    tick(120); check();
  }
  wheel(-100); tick(120);
  assert.equal(rig.camera.near, 0.4);
  assert.ok(Math.abs(rig.camera.position.distanceTo(rig.target) - 3.5) < 1e-6);
  assert.equal(rig.followId, 1);
  rig.dispose();
});

test('macro placement declines stale, missing, nonfinite or obstructed poses without moving the camera', () => {
  const row = actor(1, 24, 0);
  const poses = { rows: [row], serial: 7, count: 1 };
  const { rig, tick } = navigation(8000, { keptProxies: () => poses });
  rig.setView('close', 1);
  rig.setOrbit(1.6, 0.15, 0.8, true);
  const before = rig.camera.position.clone();
  assert.equal(rig.setHeadOrbit(2, 0.15, 0), false);
  assert.equal(rig.setHeadOrbit(1, NaN, 0), false);
  row.ageS = 0.31;
  assert.equal(rig.setHeadOrbit(1, 0.15, 0), false);
  row.ageS = 0;
  for (const y of [NaN, 0.1]) {
    row.points[10] = y;
    assert.equal(rig.setHeadOrbit(1, 0.15, 0), false);
  }
  row.points[10] = 1;
  rig.setObstacles(new Float32Array(), new Float32Array([24.65, 0, 0.3, 8]), 24, 0);
  poses.serial++;
  assert.equal(rig.setHeadOrbit(1, 0.15, 0), false);
  assert.ok(before.equals(rig.camera.position));
  assert.equal(rig.camera.near, 0.4);
  assert.ok(rig.setHeadOrbit(1, 0.15, Math.PI));
  rig.setObstacles(new Float32Array(), new Float32Array(), 40, 0);
  assert.equal(rig.setHeadOrbit(1, 0.15, 0), false);
  tick();
  assert.equal(rig.camera.near, 0.4);
  poses.serial++;
  assert.ok(rig.setHeadOrbit(1, 0.15, 0));
  rig.setOrbit(1.6, 0.15, 0.8, true); tick();
  assert.equal(rig.camera.near, 0.4);
  assert.ok(rig.target.distanceTo(new Vector3(24, 1.1, 0)) < 1e-8);
  assert.ok(Math.abs(rig.camera.position.distanceTo(rig.target) - 1.6) < 1e-8);
  rig.dispose();
});

test('only deliberate close follow extends wheel zoom to 1.6 m and frames the posed upper body', () => {
  const row = actor(1, 24, 0);
  row.points.set([24.2, 0.72, 0, 24.4, 0.96, 0], 6);
  const poses = { rows: [row], serial: 1, count: 1 };
  const { rig, tick, wheel, key } = navigation(160, { keptProxies: () => poses });
  const distance = () => rig.camera.position.distanceTo(rig.target);
  const zoomIn = () => { for (let i = 0; i < 6; i++) wheel(-300); tick(120); };
  assert.equal(rig.followClose(3), false);
  assert.equal(rig.mode, 'rts');
  rig.setView('close', 1); rig.follow(1, true); tick(60);
  zoomIn();
  assert.ok(Math.abs(distance() - 3.5) < 1e-6);
  assert.ok(rig.followClose(1));
  tick();
  assert.ok(distance() > 1.6 && distance() < 3.5);
  tick(120);
  assert.ok(Math.abs(distance() - 1.6) < 1e-6);
  assert.equal(rig.followId, 1);
  assert.equal(rig.followGliding, false);
  assert.equal(rig.camera.near, 0.4);
  assert.ok(rig.target.distanceTo(new Vector3(24.3, 0.84, 0)) < 0.1);
  assert.ok(Math.abs(rig.focusDistance - 1.6) < 0.1);
  wheel(100); tick(90);
  assert.ok(distance() > 1.6 && distance() < 2);
  zoomIn();
  assert.ok(Math.abs(distance() - 1.6) < 1e-6);
  for (let i = 0; i < 3; i++) wheel(300);
  tick(90); zoomIn();
  assert.ok(Math.abs(distance() - 3.5) < 1e-6);
  rig.followClose(1); tick(120);
  key('d'); tick(4); key('d', false);
  assert.equal(rig.followId, null);
  zoomIn();
  assert.ok(Math.abs(distance() - 3.5) < 1e-6);
  rig.dispose();
});

test('losing the rendered subject ends both forms of close follow', () => {
  const world = { size: 160, chimps: [{ id: 1, alive: true }] } as World;
  const poses = { rows: [actor(1, 0, 0)], serial: 1, count: 1 };
  let present = true;
  const rig = createCameraRig(cameraElement(), world, () => 0, (_, p) => {
    p.set(0, 0, 0); return present;
  }, new Float32Array(), undefined, { keptProxies: () => poses });
  for (const macro of [false, true]) {
    present = true;
    assert.ok(rig.followClose(1));
    if (macro) assert.ok(rig.setHeadOrbit(1, 0.15, 0));
    present = false;
    for (let i = 0; i < 120; i++) rig.update(1 / 60, i / 60, null);
    assert.equal(rig.followId, null);
    assert.equal(rig.subjectCount, 0);
    assert.equal(rig.camera.near, 0.4);
    assert.ok(Math.abs(rig.camera.position.distanceTo(rig.target) - 3.5) < 1e-6);
  }
  rig.dispose();
});

test('close follow keeps trunk clearance across a window swap and releases on retarget', () => {
  const { rig, tick } = navigation(8000);
  assert.ok(rig.followClose(1));
  assert.equal(rig.mode, 'close');
  tick(120);
  const camera = rig.camera;
  assert.ok(Math.abs(camera.position.distanceTo(rig.target) - 1.6) < 1e-6);
  const trunk = new Float32Array([camera.position.x, camera.position.z, 0.4, 12]);
  rig.setObstacles(new Float32Array(), trunk, 16, 0);
  tick();
  assert.ok(Math.hypot(camera.position.x - trunk[0], camera.position.z - trunk[1]) >= 1 - 1e-6);
  assert.equal(rig.followId, 1);
  rig.setObstacles(new Float32Array(), new Float32Array(), 0, 0);
  tick(120);
  assert.ok(Math.abs(camera.position.distanceTo(rig.target) - 1.6) < 1e-6);
  rig.follow(2); tick(180);
  assert.equal(rig.followId, 2);
  assert.ok(Math.abs(camera.position.distanceTo(rig.target) - 3.5) < 1e-6);
  rig.dispose();
});

test('the field probe frames 8 km on the RTS camera without changing the wheel limit', () => {
  const { rig, tick, wheel } = navigation(8000);
  rig.setView('close', 1); tick();
  assert.equal(rig.setFrameHeightNow(8000), false);
  rig.setView('rts', null);
  rig.panTo(220, -135);
  const focus = rig.target.clone();
  rig.setZoomNow(0);
  assert.ok(Math.abs(rig.frameHeight() - 7360) < 1e-8);
  assert.ok(rig.setFrameHeightNow(8000));
  const camera = rig.camera;
  assert.ok(camera instanceof OrthographicCamera);
  const check = () => {
    assert.equal(rig.camera, camera);
    assert.ok(rig.target.equals(focus));
    assert.ok(Math.abs(rig.zoom().hf - 8000) < 1e-8);
    assert.equal(rig.zoom().band, 'overview');
    assert.ok(Math.abs(camera.position.distanceTo(focus) - 12800) < 1e-8);
    const edge = new Vector3(0, 4000, 0).applyQuaternion(camera.quaternion).add(focus).project(camera);
    assert.ok(Math.abs(edge.y - 1) < 1e-8 && Math.abs(edge.z) < 1);
  };
  check();
  tick(120); check();
  rig.resize(1920, 1080); tick(); check();
  for (const span of [0, NaN, Infinity, 8001]) assert.equal(rig.setFrameHeightNow(span), false);
  check();
  wheel(100); tick(120);
  assert.ok(Math.abs(rig.frameHeight() - 7360) < 1e-5);
  rig.dispose();
  const compressed = navigation().rig;
  assert.equal(compressed.setFrameHeightNow(8000), false);
  assert.ok(compressed.setFrameHeightNow(80));
  assert.ok(Math.abs(compressed.frameHeight() - 80) < 1e-8);
  compressed.dispose();
});

test('focus glides from the rendered position, restarting cleanly on retarget and cutting with reduced motion', () => {
  const { rig, tick } = navigation();
  rig.follow(1); tick(6);
  const x = rig.target.x;
  assert.ok(x > 0 && x < 24);
  rig.follow(2); tick();
  assert.ok(rig.target.x < x && rig.target.x > -18);
  tick(90);
  assert.equal(rig.target.x, -18);
  assert.equal(rig.followGliding, false);
  rig.dispose();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia');
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: true }) });
  try {
    const n = navigation();
    n.rig.follow(1, true); n.tick();
    assert.ok(n.rig.frameHeight() < 55);
    assert.equal(n.rig.target.x, 24);
    assert.equal(n.rig.followGliding, false);
    assert.ok(n.rig.followClose(2)); n.tick();
    assert.equal(n.rig.blending, false);
    assert.equal(n.rig.followGliding, false);
    assert.equal(n.rig.target.x, -18);
    assert.ok(Math.abs(n.rig.camera.position.distanceTo(n.rig.target) - 1.6) < 1e-8);
    n.rig.dispose();
  } finally {
    if (old) Object.defineProperty(globalThis, 'matchMedia', old);
    else Reflect.deleteProperty(globalThis, 'matchMedia');
  }
});

test('keyboard pan scales with frame height, normalizes diagonals, boosts, coasts and detaches follow', () => {
  function travel(z: number, boost: boolean, diagonal: boolean) {
    const { rig, key, tick } = navigation();
    rig.setZoomNow(z); rig.follow(1);
    const start = rig.target.clone();
    key('w', true, boost); if (diagonal) key('ArrowLeft', true, boost);
    tick(12);
    assert.equal(rig.followId, null);
    const d = start.distanceTo(rig.target);
    key('w', false); key('ArrowLeft', false);
    tick(); const d1 = start.distanceTo(rig.target);
    tick(); const d2 = start.distanceTo(rig.target);
    assert.ok(d2 > d1 && d1 > d && d2 - d1 < d1 - d);
    tick(90); const end = rig.target.clone(); tick(30);
    assert.ok(end.equals(rig.target));
    rig.dispose();
    return d;
  }
  const base = travel(2, false, false);
  assert.ok(Math.abs(travel(4, false, true) / base - 0.5) < 1e-6);
  assert.ok(Math.abs(travel(2, true, false) / base - 2.2) < 1e-6);
});

test('pan yields to editable focus, consumed keys and sound taps, and removes listeners on disposal', () => {
  const { rig, el, key, tick } = navigation();
  const root = el.ownerDocument, start = rig.target.clone();
  key('s'); tick(3); assert.ok(key('s', false)); tick(5);
  const consumed = Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowDown' });
  consumed.preventDefault(); root.dispatchEvent(consumed);
  for (const field of ['input', 'textarea', 'select', '[contenteditable]']) {
    Object.assign(root, { closest: (selector: string) => selector.includes(field) ? root : null });
    key('d'); tick(3); key('d', false);
  }
  Reflect.deleteProperty(root, 'closest');
  assert.ok(start.equals(rig.target));
  rig.dispose();
  assert.ok(key('w'));
});

test('arrows scroll focused controls and pan only from the page, viewport or map', () => {
  const { rig, el, key, tick } = navigation();
  const root = el.ownerDocument, start = rig.target.clone();
  const button = { matches: () => false };
  Object.assign(root, { activeElement: button });
  assert.ok(key('ArrowDown')); tick(10);
  assert.ok(start.equals(rig.target));
  for (const focus of [root.body, el, ...['#viewport', 'canvas.map'].map(name => ({ matches: (s: string) => s.includes(name) }))]) {
    Object.assign(root, { activeElement: focus });
    assert.ok(!key('ArrowDown')); tick(4);
    assert.ok(start.distanceTo(rig.target) > 0);
    key('ArrowDown', false); rig.reset();
  }
  rig.dispose();
});

test('S uses elapsed milliseconds for taps, holds between frames and movement chords', t => {
  const { rig, el, key, tick } = navigation();
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const press = (down: boolean) => {
    const event = Object.assign(new Event(down ? 'keydown' : 'keyup', { cancelable: true }), { key: 's' });
    Object.defineProperty(event, 'timeStamp', { value: now });
    return el.ownerDocument.dispatchEvent(event);
  };
  const start = rig.target.clone();
  press(true); now += 200; tick(20);
  assert.ok(press(false), 'a deliberate tap reaches the sound shortcut');
  assert.ok(start.equals(rig.target));
  press(true); now += 500;
  assert.ok(!press(false), 'a hold between frames never toggles sound');
  assert.ok(start.distanceTo(rig.target) > 1);
  rig.reset();
  press(true); now += 300; tick(5);
  assert.ok(start.distanceTo(rig.target) > 1);
  assert.ok(!press(false));
  rig.reset();
  key('w'); press(true); tick(4);
  assert.ok(!press(false), 'opposing movement keys do not toggle sound');
  assert.ok(start.equals(rig.target));
  rig.dispose();
});

test('the orbit target stays centered in the usable viewport when the inspector opens and closes', () => {
  const { rig, tick } = navigation();
  for (const mode of ['rts', 'close'] as const) {
    rig.setView(mode, null); tick(90);
    for (const right of [320, 0]) {
      rig.setInsets({ left: 0, right, top: 48, bottom: 72 });
      tick();
      rig.camera.updateMatrixWorld();
      const target = rig.target.clone().project(rig.camera);
      assert.ok(Math.abs((target.x + 1) * 500 - (1000 - right) / 2) < 0.5, mode);
      assert.ok(Math.abs((1 - target.y) * 350 - (700 + 48 - 72) / 2) < 0.5, mode);
    }
  }
  rig.dispose();
});

test('free zoom pins the cursor through both handoffs, including the field overview and sidebar offsets', () => {
  for (const size of [160, 8000]) {
    const { rig, tick, wheel } = navigation(size);
    rig.setInsets({ left: 180, right: 110, top: 50, bottom: 100 });
    const ray = new Raycaster(), pointer = new Vector2(0.22, -0.1);
    const ground = () => {
      rig.camera.updateMatrixWorld();
      ray.setFromCamera(pointer, rig.camera);
      return ray.ray.at(-ray.ray.origin.y / ray.ray.direction.y, new Vector3());
    };
    const check = (delta: number) => {
      const before = ground(), hf = rig.frameHeight();
      // Two deltas before the render tick exercise the handoff camera used by rapid trackpad input.
      wheel(delta / 2); wheel(delta / 2);
      for (let i = 0; i < 80; i++) {
        tick();
        assert.ok(ground().distanceTo(before) < 0.001, 'ground anchor at frame ' + i);
      }
      assert.ok(delta > 0 ? rig.frameHeight() > hf : rig.frameHeight() < hf);
    };
    check(-100);
    rig.panTo(0, 0); rig.setZoomNow(6);
    check(-100); assert.equal(rig.mode, 'close');
    rig.setOrbit(70, null, null, true);
    check(100); assert.equal(rig.mode, 'rts');
    rig.dispose();
  }
});

test('a held pan survives the UI close-view shortcut and releases into a coast', () => {
  const { rig, tick, key } = navigation();
  key('d'); tick(3); rig.setView('close', 1); rig.follow(1, true); tick(60);
  assert.equal(rig.followId, null);
  const start = rig.target.clone();
  tick(6); const moving = rig.target.clone();
  key('d', false); tick(6);
  const step = moving.distanceTo(start), coast = rig.target.distanceTo(moving);
  assert.ok(step > 0.05 && coast > 0 && coast < step);
  rig.dispose();
});

test('an interrupted shortcut blend keeps its lens and framing during a keyboard pan', () => {
  const { rig, tick, key } = navigation();
  rig.setView('close', 1); tick(10); key('w'); tick(3);
  for (const mode of ['cinematic', 'rts', 'close', 'cinematic'] as const) {
    const hf = rig.frameHeight(), position = rig.camera.position.clone(), direction = rig.camera.quaternion.clone();
    const fov = (rig.camera as { fov?: number }).fov;
    rig.setView(mode, 1);
    assert.ok(Math.abs(rig.frameHeight() - hf) < 1e-6);
    assert.ok(position.distanceTo(rig.camera.position) < 1e-6);
    assert.ok(direction.angleTo(rig.camera.quaternion) < 1e-6);
    if (fov) assert.ok(Math.abs((rig.camera as { fov?: number }).fov! - fov) < 1e-6);
  }
  key('w', false); tick();
  rig.dispose();
});

test('wheel zoom from a steep placed orbit retains the cursor anchor without a pitch jump', () => {
  const { rig, tick, wheel } = navigation();
  rig.setView('close', 1); rig.place(1, 10, 2, 0, 0, 0); tick();
  const ray = new Raycaster(), pointer = new Vector2(0.22, -0.1);
  function ground() {
    rig.camera.updateMatrixWorld();
    ray.setFromCamera(pointer, rig.camera);
    return ray.ray.at(-ray.ray.origin.y / ray.ray.direction.y, new Vector3());
  }
  const anchor = ground(), start = rig.camera.position.clone();
  wheel(-100); tick();
  assert.ok(start.distanceTo(rig.camera.position) < 0.6);
  for (let i = 0; i < 160; i++) {
    assert.ok(ground().distanceTo(anchor) < 0.001, 'anchor at ' + i);
    tick();
  }
  rig.dispose();
});

test('close-view keyboard pan leaves follow and translates parallel to the ground without changing the orbit', () => {
  const { rig, tick, key } = navigation();
  rig.setView('close', 1);
  rig.setOrbit(11, null, null, true);
  const focus = rig.target.clone(), arm = rig.camera.position.clone().sub(focus);
  key('ArrowUp'); tick(10); key('ArrowUp', false);
  assert.equal(rig.followId, null);
  assert.ok(focus.distanceTo(rig.target) > 0.1);
  assert.equal(focus.y, rig.target.y);
  assert.ok(rig.camera.position.clone().sub(rig.target).distanceTo(arm) < 1e-6);
  rig.dispose();
});
