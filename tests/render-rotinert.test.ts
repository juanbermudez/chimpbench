// Gate GK-11 (plan C2 section 1.5 and 4.2): bones whose offset exceeds 0.5 rad at a transition blend as rotation
// vectors, and the blend stays within 0.1 rad of the shortest arc for offsets up to 2.5 rad. Also: the same quintic
// as the Euler inertialization, the skip hand-off, the mask layout, the Euler bridge, and no allocation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ROT_INERT_MIN, ROT_STRIDE, applyRotInertia, applyRotInertiaEuler, clearRotInertia, createRotInertia, rotActive, rotMasked, startRotInertia, stepRotInertia } from '../src/render/creatures/rotinert';
import { B, BONE_COUNT, POSE_SIZE, quat } from '../src/render/creatures/rig';
import { inertialize } from '../src/render/creatures/secondary';
import { allocProbe } from './helpers/ground-fixture';
import { mulberry32 } from './helpers/rig-fixture';

const DT = 1 / 60, DURATION = 0.7;
const Q = new Float32Array(16);

/**
 * Rotation angle between unit quaternions a and b (shortest), as 2 asin of the part of b orthogonal to a: well
 * conditioned near zero, where 2 acos(a.b) turns the float32 rounding of the quaternions into a milliradian.
 */
function angleBetween(a: Float32Array, ao: number, b: Float32Array, bo: number): number {
  let d = 0; for (let k = 0; k < 4; k++) d += a[ao + k] * b[bo + k];
  let o = 0; for (let k = 0; k < 4; k++) { const x = b[bo + k] - d * a[ao + k]; o += x * x; }
  const sn = Math.min(1, Math.sqrt(o));
  return Math.abs(d) >= Math.SQRT1_2 ? 2 * Math.asin(sn) : 2 * Math.acos(Math.min(1, Math.abs(d)));
}
/**
 * Distance (rotation angle) from p to the shortest arc from a to b, and where along it p sits (0 at a, 1 at b).
 * The arc is the great circle through a and b (b taken in a's hemisphere) between the two; the distance is 2 asin of
 * the part of p orthogonal to that circle's plane.
 */
function arcDistance(p: Float32Array, po: number, a: Float32Array, ao: number, b: Float32Array, bo: number): { dist: number; s: number } {
  let dot = 0; for (let k = 0; k < 4; k++) dot += a[ao + k] * b[bo + k];
  const sg = dot < 0 ? -1 : 1; dot *= sg;
  const perp = [0, 0, 0, 0]; let pl = 0;
  for (let k = 0; k < 4; k++) { perp[k] = sg * b[bo + k] - dot * a[ao + k]; pl += perp[k] * perp[k]; }
  pl = Math.sqrt(pl);
  let pa = 0, pp = 0; for (let k = 0; k < 4; k++) { pa += p[po + k] * a[ao + k]; pp += p[po + k] * perp[k] / pl; }
  let o = 0; for (let k = 0; k < 4; k++) { const x = p[po + k] - pa * a[ao + k] - pp * perp[k] / pl; o += x * x; }
  if (pa < 0) { pa = -pa; pp = -pp; }
  const total = Math.acos(Math.min(1, dot));
  return { dist: 2 * Math.asin(Math.min(1, Math.sqrt(o))), s: Math.atan2(pp, pa) / total };
}
/** Random Euler pairs for one bone whose offset rotation lies in (lo, hi]. */
function pairs(n: number, lo: number, hi: number, seed: number): { src: Float32Array; dst: Float32Array }[] {
  const rnd = mulberry32(seed), out: { src: Float32Array; dst: Float32Array }[] = [];
  while (out.length < n) {
    const src = new Float32Array(3), dst = new Float32Array(3);
    for (let k = 0; k < 3; k++) { src[k] = (rnd() * 2 - 1) * 2.2; dst[k] = (rnd() * 2 - 1) * 1.6; }
    quat.fromEuler(Q, 0, src[0], src[1], src[2]); quat.fromEuler(Q, 4, dst[0], dst[1], dst[2]);
    const a = angleBetween(Q, 0, Q, 4);
    if (a > lo && a <= hi) out.push({ src, dst });
  }
  return out;
}
function poses(bone: number, src: Float32Array, dst: Float32Array) {
  const s = new Float32Array(POSE_SIZE), d = new Float32Array(POSE_SIZE);
  s.set(src, bone * 3); d.set(dst, bone * 3);
  return { s, d, vel: new Float32Array(POSE_SIZE), skip: new Uint8Array(POSE_SIZE) };
}
/** Local quaternions of the new pose for every bone, then the blend applied. */
function blended(st: ReturnType<typeof createRotInertia>, d: Float32Array, lq: Float32Array) {
  for (let b = 0; b < BONE_COUNT; b++) quat.fromEuler(lq, b * 4, d[b * 3], d[b * 3 + 1], d[b * 3 + 2]);
  applyRotInertia(st, lq);
}

test('GK-11: the rotation-vector blend stays on the shortest arc for offsets up to 2.5 rad', () => {
  const bone = B.uarmL, st = createRotInertia(), lq = new Float32Array(BONE_COUNT * 4), a = new Float32Array(4), b = new Float32Array(4);
  let worst = 0, worstEuler = 0, n = 0;
  const euler = new Float32Array(4);
  for (const { src, dst } of pairs(300, ROT_INERT_MIN, 2.5, 11)) {
    const { s, d, vel, skip } = poses(bone, src, dst);
    startRotInertia(st, s, vel, d, DURATION, skip);
    assert.ok(rotMasked(st, bone), 'masked');
    quat.fromEuler(a, 0, src[0], src[1], src[2]); quat.fromEuler(b, 0, dst[0], dst[1], dst[2]);
    blended(st, d, lq);
    assert.ok(angleBetween(lq, bone * 4, a, 0) < 1e-5, `starts at the old rotation: ${angleBetween(lq, bone * 4, a, 0)}`);
    let prevS = 0;
    const theta0 = st.offsets[bone * ROT_STRIDE + 8];
    for (let t = DT; t < DURATION + DT; t += DT) {
      stepRotInertia(st, DT);
      blended(st, d, lq);
      const { dist, s: along } = arcDistance(lq, bone * 4, a, 0, b, 0);
      worst = Math.max(worst, dist);
      assert.ok(along >= prevS - 1e-4 && along <= 1 + 1e-4, `moves forward along the arc: ${prevS} -> ${along}`);
      prevS = along;
      // The Euler-channel blend with the same decay, for comparison: it leaves the arc.
      const f = inertialize(theta0, 0, DURATION, t) / theta0;
      quat.fromEuler(euler, 0, dst[0] + (src[0] - dst[0]) * f, dst[1] + (src[1] - dst[1]) * f, dst[2] + (src[2] - dst[2]) * f);
      worstEuler = Math.max(worstEuler, arcDistance(euler, 0, a, 0, b, 0).dist);
    }
    assert.ok(angleBetween(lq, bone * 4, b, 0) < 1e-6 && !rotActive(st), 'ends on the new rotation');
    n++;
  }
  assert.equal(n, 300);
  assert.ok(worst <= 0.1, `largest distance from the shortest arc ${worst} rad (at most 0.1)`);
  assert.ok(worst < 1e-3, `in fact on it: ${worst} rad`);
  assert.ok(worstEuler > 0.1, `the Euler-channel blend leaves the arc by ${worstEuler} rad, so the gate tells them apart`);
});

test('GK-11: with the old pose moving, the blend still starts at it and stays on the arc', () => {
  const bone = B.thighR, st = createRotInertia(), lq = new Float32Array(BONE_COUNT * 4), a = new Float32Array(4), b = new Float32Array(4);
  const rnd = mulberry32(5);
  for (const { src, dst } of pairs(100, 0.6, 2.5, 23)) {
    const { s, d, vel, skip } = poses(bone, src, dst);
    for (let k = 0; k < 3; k++) vel[bone * 3 + k] = (rnd() * 2 - 1) * 4;
    startRotInertia(st, s, vel, d, DURATION, skip);
    quat.fromEuler(a, 0, src[0], src[1], src[2]); quat.fromEuler(b, 0, dst[0], dst[1], dst[2]);
    blended(st, d, lq);
    assert.ok(angleBetween(lq, bone * 4, a, 0) < 1e-5, 'starts at the old rotation');
    while (rotActive(st)) {
      stepRotInertia(st, DT); blended(st, d, lq);
      assert.ok(arcDistance(lq, bone * 4, a, 0, b, 0).dist < 1e-3, 'on the arc');
    }
  }
});

test('the offset angle follows the Euler inertialization quintic (secondary.ts)', () => {
  const bone = B.chest, st = createRotInertia();
  const { s, d, vel, skip } = poses(bone, Float32Array.of(1.2, 0, 0), Float32Array.of(0, 0, 0));
  vel[bone * 3] = 2.5;   // moving away: Bollo's rule drops the outward velocity
  startRotInertia(st, s, vel, d, DURATION, skip);
  const o = bone * ROT_STRIDE;
  assert.ok(Math.abs(st.offsets[o] - 1) < 1e-6, 'about +X');
  for (let t = 0; t < DURATION; t += 0.05) {
    const want = inertialize(1.2, 2.5, DURATION, t);
    const c = st.offsets, k = o + 3;
    const got = t >= c[k + 6] ? 0 : ((((c[k] * t + c[k + 1]) * t + c[k + 2]) * t + c[k + 3]) * t + c[k + 4]) * t + c[k + 5];
    assert.ok(Math.abs(got - want) < 2e-5, `t ${t}: ${got} vs ${want}`);
  }
  // Moving toward the new pose fast enough shortens the blend so it cannot overshoot.
  vel[bone * 3] = -12;
  startRotInertia(st, s, vel, d, DURATION, skip.fill(0));
  assert.ok(st.end < DURATION && Math.abs(st.end - 5 * 1.2 / 12) < 1e-3, `shortened to ${st.end}`);
});

test('only offsets over 0.5 rad are taken over; their Euler channels are handed off through skip', () => {
  const st = createRotInertia(), s = new Float32Array(POSE_SIZE), d = new Float32Array(POSE_SIZE), vel = new Float32Array(POSE_SIZE), skip = new Uint8Array(POSE_SIZE);
  s[B.neck * 3] = 0.45;                     // under the threshold
  s[B.head * 3 + 1] = 0.9;                  // over
  s[B.scapR * 3 + 2] = 1.4;                 // over, bone 32: the second mask word
  s[B.footL * 3] = 2.0; skip[B.footL * 3 + 1] = 1;   // over, but the caller already skips a channel of it
  startRotInertia(st, s, vel, d, DURATION, skip);
  assert.ok(!rotMasked(st, B.neck) && skip[B.neck * 3] === 0, 'small offset stays with the Euler blend');
  assert.ok(rotMasked(st, B.head) && skip[B.head * 3] === 1 && skip[B.head * 3 + 1] === 1 && skip[B.head * 3 + 2] === 1, 'large offset handed off');
  assert.equal(B.scapR, 32);
  assert.equal(st.mask[1], 1, 'bone 32 is bit 0 of the second word');
  assert.ok(!rotMasked(st, B.footL) && skip[B.footL * 3] === 0, 'a bone the caller skips is left alone');
  assert.equal(st.mask[0], 1 << B.head);
  // A shortest-arc offset near PI is still taken the short way.
  const s2 = new Float32Array(POSE_SIZE); s2[B.hips * 3 + 1] = 3.0;
  startRotInertia(st, s2, vel, d, DURATION, null);
  assert.ok(rotMasked(st, B.hips) && Math.abs(st.offsets[B.hips * ROT_STRIDE + 8] - 3.0) < 1e-5, `angle ${st.offsets[B.hips * ROT_STRIDE + 8]}`);
  const s3 = new Float32Array(POSE_SIZE); s3[B.hips * 3 + 1] = 3.5;   // the long way round is 3.5, the short way 2.78
  startRotInertia(st, s3, vel, d, DURATION, null);
  assert.ok(Math.abs(st.offsets[B.hips * ROT_STRIDE + 8] - (2 * Math.PI - 3.5)) < 1e-5 && st.offsets[B.hips * ROT_STRIDE + 1] < 0, 'short way, opposite axis');
  clearRotInertia(st);
  assert.ok(!rotActive(st) && st.mask[0] === 0 && st.offsets.every(x => x === 0), 'cleared');
});

test('the Euler bridge builds the same rotation and keeps the channels near their own values', () => {
  const st = createRotInertia(), lq = new Float32Array(BONE_COUNT * 4), q = new Float32Array(4);
  for (const { src, dst } of pairs(100, ROT_INERT_MIN, 2.5, 31)) {
    const bone = B.uarmR, { s, d, vel, skip } = poses(bone, src, dst);
    startRotInertia(st, s, vel, d, DURATION, skip);
    for (let f = 0; f < 20; f++) {
      stepRotInertia(st, DT);
      blended(st, d, lq);
      const v = Float32Array.from(d);
      applyRotInertiaEuler(st, v);
      quat.fromEuler(q, 0, v[bone * 3], v[bone * 3 + 1], v[bone * 3 + 2]);
      assert.ok(angleBetween(q, 0, lq, bone * 4) < 1e-5, `same rotation: ${angleBetween(q, 0, lq, bone * 4)}`);
      for (let k = 0; k < 3; k++) assert.ok(Math.abs(v[bone * 3 + k] - d[bone * 3 + k]) <= Math.PI + 1e-6, 'within a half turn of the channel');
    }
  }
});

test('GP-1 (rotinert): 10,000 frames of blending allocate nothing', () => {
  const r = allocProbe(`
    const R = await import('./src/render/creatures/rotinert.ts');
    const { BONE_COUNT, POSE_SIZE } = await import('./src/render/creatures/rig.ts');
    const st = R.createRotInertia(), src = new Float32Array(POSE_SIZE), dst = new Float32Array(POSE_SIZE), vel = new Float32Array(POSE_SIZE);
    const skip = new Uint8Array(POSE_SIZE), lq = new Float32Array(BONE_COUNT * 4), v = new Float32Array(POSE_SIZE), DT = 1 / 60;
    for (let b = 0; b < BONE_COUNT; b++) { src[b * 3] = 0.3 + 0.07 * b; src[b * 3 + 1] = -0.9 + 0.05 * b; dst[b * 3 + 2] = 0.4; vel[b * 3] = 0.5; }
  `, `
    if ((i & 63) === 0) { skip.fill(0); src[(i >> 6) % 99] += 0.01; R.startRotInertia(st, src, vel, dst, 0.7, skip); }
    R.stepRotInertia(st, DT);
    for (let k = 0; k < BONE_COUNT * 4; k += 4) { lq[k] = 0; lq[k + 1] = 0; lq[k + 2] = 0; lq[k + 3] = 1; }
    R.applyRotInertia(st, lq);
    v.set(dst);
    R.applyRotInertiaEuler(st, v);
  `);
  assert.equal(r.gc, 0, `${r.gc} collections`);
  assert.ok(r.growth <= 1024, `new space grew ${r.growth} B over ${r.iterations} iterations (windows ${r.rounds.join(', ')}; measurement baseline ${r.baseline} B)`);
});
