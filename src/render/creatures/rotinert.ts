// Rotation-vector inertialization for large bone offsets (plan C2 section 1.5, gate GK-11). Pure and allocation-free.
//
// The pose inertialization (secondary.ts) decays each Euler channel on its own. For small offsets that is a fine
// approximation of a rotation; past about half a radian the three channels decaying separately leave the shortest
// arc (and near gimbal configurations swing the limb through a detour). Bones whose offset at the start of a
// transition exceeds ROT_INERT_MIN instead decay as one rotation: the offset quaternion conj(qNew) * qOld, taken in
// the shortest hemisphere, is written as an axis and an angle, and the angle follows the same quintic as the Euler
// channels (Bollo's rules, secondary.ts inertCoeffs). Applied after eulerToQuat as qNew * exp(axis * angle(t) / 2):
// at t = 0 that is the old rotation, at the end the new one, and in between it stays on the great circle from one to
// the other while the new pose holds still (GK-11).
//
// State per bone, 10 floats: axis xyz, then the 7 quintic slots of secondary.ts (A, B, C, a0/2, v0, x0, duration).
// mask has one bit per bone (bone b: mask[b >> 5] bit b & 31).
import { BONE_COUNT } from './rig';

const K_ROT_MIN = 0.5, K_ROT_STRIDE = 10, K_BONES = BONE_COUNT;
/** Offsets above this angle (rad) blend as rotation vectors. */
export const ROT_INERT_MIN = K_ROT_MIN;
export const ROT_STRIDE = K_ROT_STRIDE;

export interface RotInertia {
  readonly offsets: Float32Array;
  readonly mask: Uint32Array;
  /** Seconds since the transition started, and when it ends. */
  t: number;
  end: number;
}
export function createRotInertia(): RotInertia {
  return { offsets: new Float32Array(BONE_COUNT * ROT_STRIDE), mask: new Uint32Array(2), t: 0.5, end: 0.5 };
}
export function clearRotInertia(st: RotInertia): void { st.offsets.fill(0); st.mask[0] = st.mask[1] = 0; st.t = st.end = 0; }
export function rotMasked(st: RotInertia, bone: number): boolean { return (st.mask[bone >> 5] & (1 << (bone & 31))) !== 0; }
/** Whether any bone is still blending. */
export function rotActive(st: RotInertia): boolean { return (st.mask[0] | st.mask[1]) !== 0 && st.t < st.end; }

// Scratch (doubles): [0..3] q old, [4..7] q new, [8..11] offset, [12..15] probe, [16..19] work, [20..22] Euler angles.
const S = new Float64Array(24);

/** S[o..o+3] = eulerToQuat of the angles a[ai..ai+2] (array input, so no double crosses the call). */
function eulerS(o: number, a: Float32Array | Float64Array, ai: number) {
  const x = a[ai], y = a[ai + 1], z = a[ai + 2];
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  S[o] = s1 * c2 * c3 + c1 * s2 * s3;
  S[o + 1] = c1 * s2 * c3 - s1 * c2 * s3;
  S[o + 2] = c1 * c2 * s3 + s1 * s2 * c3;
  S[o + 3] = c1 * c2 * c3 - s1 * s2 * s3;
}
/** S[o] = conj(S[a]) * S[b]. */
function conjMulS(o: number, a: number, b: number) {
  const ax = -S[a], ay = -S[a + 1], az = -S[a + 2], aw = S[a + 3];
  const bx = S[b], by = S[b + 1], bz = S[b + 2], bw = S[b + 3];
  S[o] = ax * bw + aw * bx + ay * bz - az * by;
  S[o + 1] = ay * bw + aw * by + az * bx - ax * bz;
  S[o + 2] = az * bw + aw * bz + ax * by - ay * bx;
  S[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
}

const PROBE_H = 1e-3;

/**
 * Starts a transition from src (the current output pose, velocity srcVel per channel) to dst (the new pose), like
 * secondary.ts startInertia. Every bone whose offset rotation exceeds ROT_INERT_MIN is taken over here: its bit is
 * set in the mask and its three Euler channels are marked in skip so the Euler inertialization leaves them alone.
 * Call it before startInertia with the same skip array. Bones whose channels skip already marks are left out.
 */
const RI_DUR = new Float64Array(1);
export function startRotInertia(st: RotInertia, src: Float32Array, srcVel: Float32Array, dst: Float32Array, duration: number, skip: Uint8Array | null): void {
  RI_DUR[0] = duration;
  startRotInertiaAt(st, src, srcVel, dst, RI_DUR, 0, skip);
}
export function startRotInertiaAt(st: RotInertia, src: Float32Array, srcVel: Float32Array, dst: Float32Array, durArr: Float64Array, durIdx: number, skip: Uint8Array | null): void {
  const duration = durArr[durIdx];
  const off = st.offsets;
  st.mask[0] = st.mask[1] = 0;
  let end = 0;
  for (let b = 0; b < K_BONES; b++) {
    const i = b * 3, o = b * K_ROT_STRIDE;
    for (let k = 0; k < K_ROT_STRIDE; k++) off[o + k] = 0;
    if (skip && (skip[i] || skip[i + 1] || skip[i + 2])) continue;
    eulerS(0, src, i);
    eulerS(4, dst, i);
    conjMulS(8, 4, 0);
    if (S[11] < 0) { S[8] = -S[8]; S[9] = -S[9]; S[10] = -S[10]; S[11] = -S[11]; }
    const sn = Math.sqrt(S[8] * S[8] + S[9] * S[9] + S[10] * S[10]);
    const angle = 2 * Math.atan2(sn, S[11]);
    if (!(angle > K_ROT_MIN)) continue;
    const ax = S[8] / sn, ay = S[9] / sn, az = S[10] / sn;
    // Offset velocity along the axis: where the old pose is a moment later, measured about the same axis (the part
    // of its angular velocity off the axis is dropped; the Euler path would drop none of it but leave the arc).
    S[20] = src[i] + srcVel[i] * PROBE_H; S[21] = src[i + 1] + srcVel[i + 1] * PROBE_H; S[22] = src[i + 2] + srcVel[i + 2] * PROBE_H;
    eulerS(0, S, 20);
    conjMulS(12, 4, 0);
    if (S[12] * S[8] + S[13] * S[9] + S[14] * S[10] + S[15] * S[11] < 0) { S[12] = -S[12]; S[13] = -S[13]; S[14] = -S[14]; S[15] = -S[15]; }
    const angle2 = 2 * Math.atan2(S[12] * ax + S[13] * ay + S[14] * az, S[15]);
    off[o] = ax; off[o + 1] = ay; off[o + 2] = az;
    // Inline quintic of secondary.ts inertCoeffs so no helper float-boxes on cold transitions (GP-1).
    const qx0 = angle, qv0 = (angle2 - angle) / PROBE_H;
    const sgn = qx0 < 0 ? -1 : 1, x = qx0 * sgn;
    let v = qv0 * sgn;
    if (v > 0) v = 0;
    let T = duration;
    if (v < 0) { const tCap = -5 * x / v; if (tCap < T) T = tCap; }
    const qo = o + 3;
    if (T > 1e-4 && x >= 1e-7) {
      const T2 = T * T, T3 = T2 * T, a = (-8 * v * T - 20 * x) / T2;
      off[qo] = sgn * -(a * T2 + 6 * v * T + 12 * x) / (2 * T3 * T2);
      off[qo + 1] = sgn * (3 * a * T2 + 16 * v * T + 30 * x) / (2 * T2 * T2);
      off[qo + 2] = sgn * -(3 * a * T2 + 12 * v * T + 20 * x) / (2 * T3);
      off[qo + 3] = sgn * a / 2;
      off[qo + 4] = sgn * v;
      off[qo + 5] = sgn * x;
      off[qo + 6] = T;
    }
    if (off[o + 9] <= 0) continue;
    st.mask[b >> 5] |= 1 << (b & 31);
    if (skip) skip[i] = skip[i + 1] = skip[i + 2] = 1;
    if (off[o + 9] > end) end = off[o + 9];
  }
  st.t = 0; st.end = end;
}

/** Advances the blend by dt (as applyInertia does before evaluating). Clears the mask once it ends. */
export function stepRotInertia(st: RotInertia, dt: number): boolean {
  st.t += dt;
  if (st.t >= st.end) { st.mask[0] = st.mask[1] = 0; return false; }
  return (st.mask[0] | st.mask[1]) !== 0;
}
/** Allocation-free stepRotInertia reading dt from dtArr[dtIdx] (GP-1). */
export function stepRotInertiaAt(st: RotInertia, dtArr: Float64Array, dtIdx: number): boolean {
  st.t += dtArr[dtIdx];
  if (st.t >= st.end) { st.mask[0] = st.mask[1] = 0; return false; }
  return (st.mask[0] | st.mask[1]) !== 0;
}

/** Offset angle of bone b at the current time into S[16]; 0 past its end. */
function angleS(st: RotInertia, b: number) {
  const c = st.offsets, o = b * K_ROT_STRIDE + 3, t = st.t;
  S[16] = t >= c[o + 6] ? 0 : ((((c[o] * t + c[o + 1]) * t + c[o + 2]) * t + c[o + 3]) * t + c[o + 4]) * t + c[o + 5];
}

/**
 * Applies the blend to local quaternions already built from the new pose (after eulerToQuat): for every masked bone,
 * lq[b] = lq[b] * exp(axis * angle(t) / 2). lq has 4 floats per bone (FKState.localQ layout).
 */
export function applyRotInertia(st: RotInertia, lq: Float32Array): void {
  if ((st.mask[0] | st.mask[1]) === 0) return;
  for (let b = 0; b < BONE_COUNT; b++) {
    if (!(st.mask[b >> 5] & (1 << (b & 31)))) continue;
    angleS(st, b);
    const o = b * ROT_STRIDE, h = S[16] * 0.5, sh = Math.sin(h);
    const bx = st.offsets[o] * sh, by = st.offsets[o + 1] * sh, bz = st.offsets[o + 2] * sh, bw = Math.cos(h);
    const q = b * 4, ax = lq[q], ay = lq[q + 1], az = lq[q + 2], aw = lq[q + 3];
    lq[q] = ax * bw + aw * bx + ay * bz - az * by;
    lq[q + 1] = ay * bw + aw * by + az * bx - ax * bz;
    lq[q + 2] = az * bw + aw * bz + ax * by - ay * bx;
    lq[q + 3] = aw * bw - ax * bx - ay * by - az * bz;
  }
}

/**
 * The same blend for consumers that hold Euler pose channels rather than quaternions: each masked bone's channels in v
 * are replaced by the Euler XYZ angles of eulerToQuat(v) * offset, choosing of the two equivalent triples the one
 * nearer the channels' own values. Up to float rounding the rig then builds the same quaternion applyRotInertia would.
 */
export function applyRotInertiaEuler(st: RotInertia, v: Float32Array): void {
  if ((st.mask[0] | st.mask[1]) === 0) return;
  for (let b = 0; b < K_BONES; b++) {
    if (!(st.mask[b >> 5] & (1 << (b & 31)))) continue;
    const i = b * 3, o = b * K_ROT_STRIDE;
    angleS(st, b);
    eulerS(4, v, i);
    const h = S[16] * 0.5, sh = Math.sin(h);
    const bx = st.offsets[o] * sh, by = st.offsets[o + 1] * sh, bz = st.offsets[o + 2] * sh, bw = Math.cos(h);
    const ax = S[4], ay = S[5], az = S[6], aw = S[7];
    const x = ax * bw + aw * bx + ay * bz - az * by;
    const y = ay * bw + aw * by + az * bx - ax * bz;
    const z = az * bw + aw * bz + ax * by - ay * bx;
    const w = aw * bw - ax * bx - ay * by - az * bz;
    // Euler XYZ of the rotation matrix of (x, y, z, w), as three.js Euler.setFromRotationMatrix('XYZ').
    const m11 = 1 - 2 * (y * y + z * z), m12 = 2 * (x * y - w * z), m13 = 2 * (x * z + w * y);
    const m22 = 1 - 2 * (x * x + z * z), m23 = 2 * (y * z - w * x), m32 = 2 * (y * z + w * x), m33 = 1 - 2 * (x * x + y * y);
    const ey = Math.asin(m13 < -1 ? -1 : m13 > 1 ? 1 : m13);
    // Selected consts rather than a `let` assigned on two paths, so each stays a plain double.
    const regular = Math.abs(m13) < 0.9999999;
    const ex = regular ? Math.atan2(-m23, m33) : Math.atan2(m32, m22);
    const ez = regular ? Math.atan2(-m12, m11) : 0;
    // The other triple of the same rotation is (ex + PI, PI - ey, ez + PI); take the one nearer the current channels,
    // each angle wrapped to the 2 PI turn nearest its channel.
    // (Written out rather than through a helper: a double passed to a call V8 does not inline is boxed.)
    const x0 = v[i], y0 = v[i + 1], z0 = v[i + 2];
    const ax1 = ex - TAU * Math.round((ex - x0) / TAU), ay1 = ey - TAU * Math.round((ey - y0) / TAU), az1 = ez - TAU * Math.round((ez - z0) / TAU);
    const ex2 = ex + Math.PI, ey2 = Math.PI - ey, ez2 = ez + Math.PI;
    const ax2 = ex2 - TAU * Math.round((ex2 - x0) / TAU), ay2 = ey2 - TAU * Math.round((ey2 - y0) / TAU), az2 = ez2 - TAU * Math.round((ez2 - z0) / TAU);
    const d1 = (ax1 - x0) * (ax1 - x0) + (ay1 - y0) * (ay1 - y0) + (az1 - z0) * (az1 - z0);
    const d2 = (ax2 - x0) * (ax2 - x0) + (ay2 - y0) * (ay2 - y0) + (az2 - z0) * (az2 - z0);
    if (d1 <= d2) { v[i] = ax1; v[i + 1] = ay1; v[i + 2] = az1; }
    else { v[i] = ax2; v[i + 1] = ay2; v[i + 2] = az2; }
  }
}
const TAU = Math.PI * 2;
