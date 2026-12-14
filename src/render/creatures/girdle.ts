// Shoulder girdle rhythm (plan C2 section 1.4): the virtual clavicle and the scapula follow the humerus.
// Pure and allocation-free: no three.js, all state in one Float32Array, all scratch preallocated. Numbers never cross
// a call as arguments or return values inside the hot path (V8 boxes doubles across calls it does not inline; see
// the note above SN in rig.ts), so every helper reads and writes typed arrays at integer offsets.
//
// What it does, per arm, from the pose buffer alone (before FK):
//   h      unit humerus direction in the chest frame. IK arm: the IK target minus the glenohumeral joint, turned into
//          the chest frame by the conjugate of the hips, spine and chest rotations. FK arm: the bind humerus direction
//          turned by the clavicle and upper-arm rotations.
//   elev   acos(-h.y): 0 hanging, PI/2 horizontal, PI overhead.   fwd = h.z.
//   load   contact * ground through a critically damped spring (half-life 0.08 s) so contact steps do not pop.
//   swing  the sagittal excursion: sine of the angle from the arm's slow mean sagittal direction (half-life 0.8 s,
//          longer than a stride) to h, positive forward. The cross product of the two (-h.y, h.z) vectors, so it has
//          no branch cut overhead and fades to 0 when the arm points sideways.
// and adds scapular upward rotation (2:1 after a 30 degree setting phase), protraction and retraction, elevation,
// tilt and winging to the clavicle and scapula channels, with a first-order counter-rotation on FK upper arms so the
// hand does not swing with the girdle. Signs are pinned by tests/render-girdle.test.ts (gate GK-1).
import { B, OFFSET, PI } from './rig';

/** Offsets into GirdleState.s. Each spring is a pair (x at the offset, v at offset + 1). */
export const G = {
  loadL: 0, loadR: 2,          // shoulder load springs (this module)
  drop: 4, pitch: 6,           // two-girdle root drop and chest pitch (contact.ts twoGirdle)
  planeH: 8, planePitch: 10, planeRoll: 12, // support plane height, pitch, roll (contact.ts supportPlane)
  planeInit: 14,               // 1 once the support plane springs hold a value (0 snaps on the next sample)
  girdleInit: 15,              // 1 once the two-girdle springs hold a value
  meanL: 16, meanR: 18,        // slow mean sagittal humerus direction (-h.y, h.z) per arm (this module)
  meanInit: 20,                // 1 once the means hold a value (0 snaps them to the arm on the next frame)
} as const;
export const GIRDLE_FLOATS = 21;

export interface GirdleState { readonly s: Float32Array }
export function createGirdle(): GirdleState { return { s: new Float32Array(GIRDLE_FLOATS) }; }
/** Back to rest: no load, no drop, no pitch, support plane and stride means uninitialized (snap on their next sample). Call on cuts. */
export function resetGirdle(st: GirdleState): void { st.s.fill(0); }

const K_LOAD_HL = 0.08, K_SETTING = 0.52, K_SWING_HL = 0.8, K_PROT_R = 0.5, K_PROT_S = 0.3;
/** Half-life of the load spring (s). */
export const LOAD_HALF_LIFE = K_LOAD_HL;
/** Scapulothoracic setting phase: no upward rotation until the humerus is 30 degrees from hanging. */
export const SETTING_PHASE = K_SETTING;
/** Half-life of the per-arm mean sagittal direction (s): several strides, so the mean is the posture, not the swing. */
export const SWING_HALF_LIFE = K_SWING_HL;
/** Share of the section 1.4 reach term in protraction (the rest of the range is left to the swing). */
export const PROT_REACH = K_PROT_R;
/** Protraction per unit of sagittal swing (rad). */
export const PROT_SWING = K_PROT_S;
/** Indices of the outputs written by rhythmAngles. */
export const RHYTHM = { up: 0, prot: 1, shrug: 2, tilt: 3, wing: 4 } as const;
/** Inputs read by rhythmAngles. */
export const RHYTHM_IN = { elev: 0, fwd: 1, load: 2, swing: 3 } as const;

const HALF_PI = Math.PI / 2;
// Bind humerus of the left arm, upper-arm joint to forearm joint with the bind abduction undone (the FK applies
// ARM_FIX, so a zero upper-arm rotation hangs along this direction): (0.040, -0.276, -0.015) / 0.2793.
const HUM_LEN = Math.sqrt(0.040 * 0.040 + 0.276 * 0.276 + 0.015 * 0.015);
const HUM_X = 0.040 / HUM_LEN, HUM_Y = -0.276 / HUM_LEN, HUM_Z = -0.015 / HUM_LEN;

const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const LN2x2 = 2 * Math.LN2;

/** Inputs of springAt, in order: goal, half-life (s), dt (s). */
export const SPRING_IN = { goal: 0, halfLife: 1, dt: 2 } as const;
/**
 * Critically damped spring on s[i] (x) and s[i + 1] (v) toward k[0] with half-life k[1] over k[2] seconds; exact for
 * any dt (the solution of secondary.ts springStep). The numbers come in an array so none crosses the call (shared with
 * contact.ts).
 */
export function springAt(s: Float32Array, i: number, k: Float64Array): void {
  const goal = k[0], dt = k[2];
  const y = LN2x2 / (k[1] + 1e-5);
  const j0 = s[i] - goal, j1 = s[i + 1] + j0 * y;
  const e = Math.exp(-y * dt);
  s[i] = e * (j0 + j1 * dt) + goal;
  s[i + 1] = e * (s[i + 1] - j1 * y * dt);
}

// Scratch: quaternions and vectors as doubles. Q layout: [0..3] trunk, [4..7] work A, [8..11] work B, [12..15] work C,
// [16..18] vector in, [19..21] vector out, [22..24] glenohumeral joint.
const S = new Float64Array(32);
const ANG = new Float64Array(5);
const SPK = new Float64Array(3);
const AIN = new Float64Array(4);

/** S[o..o+3] = quaternion of the local Euler XYZ angles v[vi..vi+2] (the rig's eulerToQuat). */
function eulerS(o: number, v: Float32Array, vi: number) {
  const x = v[vi], y = v[vi + 1], z = v[vi + 2];
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  S[o] = s1 * c2 * c3 + c1 * s2 * s3;
  S[o + 1] = c1 * s2 * c3 - s1 * c2 * s3;
  S[o + 2] = c1 * c2 * s3 + s1 * s2 * c3;
  S[o + 3] = c1 * c2 * c3 - s1 * s2 * s3;
}
/** S[o] = S[a] * S[b]; o may alias a or b. */
function mulS(o: number, a: number, b: number) {
  const ax = S[a], ay = S[a + 1], az = S[a + 2], aw = S[a + 3];
  const bx = S[b], by = S[b + 1], bz = S[b + 2], bw = S[b + 3];
  S[o] = ax * bw + aw * bx + ay * bz - az * by;
  S[o + 1] = ay * bw + aw * by + az * bx - ax * bz;
  S[o + 2] = az * bw + aw * bz + ax * by - ay * bx;
  S[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
}
/** S[19..21] = rotate S[16..18] by S[q..q+3] (conjugated when inv = 1). */
function rotS(q: number, inv: number) {
  const x = S[16], y = S[17], z = S[18];
  const qx = inv ? -S[q] : S[q], qy = inv ? -S[q + 1] : S[q + 1], qz = inv ? -S[q + 2] : S[q + 2], qw = S[q + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  S[19] = x + qw * tx + qy * tz - qz * ty;
  S[20] = y + qw * ty + qz * tx - qx * tz;
  S[21] = z + qw * tz + qx * ty - qy * tx;
}
/** S[22..24] += rotate OFFSET of bone by S[q..q+3]. */
function addOffsetS(bone: number, q: number) {
  S[16] = OFFSET[bone * 3]; S[17] = OFFSET[bone * 3 + 1]; S[18] = OFFSET[bone * 3 + 2];
  rotS(q, 0);
  S[22] += S[19]; S[23] += S[20]; S[24] += S[21];
}

/**
 * The five girdle angles (radians) from the inputs in inp (RHYTHM_IN: elev, fwd, load, swing), written to out (RHYTHM).
 * The section 1.4 equations, except protraction: PROT_REACH of the section 1.4 reach term (a static forward reach still
 * protracts) plus PROT_SWING times the sagittal swing about the stride mean, within the same -0.14 to 0.24 range. On
 * the knuckle walk the trunk pitch keeps the humerus forward in the chest frame all stride, where the reach term sits
 * at its flat top; the swing term is what moves the shoulder fore and aft (gate GK-2).
 */
export function rhythmAngles(inp: Float64Array, out: Float64Array): void {
  const elev = inp[0], fwd = inp[1], load = inp[2], swing = inp[3];
  const e = Math.sin(elev < HALF_PI ? elev : HALF_PI);
  const reach = 0.24 * (fwd > 0 ? fwd : 0) * e - 0.14 * (fwd < 0 ? -fwd : 0) * e;
  const pRaw = K_PROT_R * reach + K_PROT_S * swing;
  const prot = pRaw < -0.14 ? -0.14 : pRaw > 0.24 ? 0.24 : pRaw;
  const upRaw = 0.33 * (elev > K_SETTING ? elev - K_SETTING : 0);
  out[0] = upRaw < 0 ? 0 : upRaw > 0.70 ? 0.70 : upRaw;
  out[1] = prot;
  const shRaw = 0.10 * load + 0.18 * (elev > 1.05 ? elev - 1.05 : 0);
  out[2] = shRaw < 0 ? 0 : shRaw > 0.30 ? 0.30 : shRaw;
  const tRaw = -0.12 * (elev > 1.2 ? elev - 1.2 : 0) + 0.06 * load;
  out[3] = tRaw < -0.17 ? -0.17 : tRaw > 0.06 ? 0.06 : tRaw;
  out[4] = 0.35 * prot;
}

/**
 * Adds girdle angles (RHYTHM layout) to the pose channels of one side (side +1 left, -1 right): the clavicle carries
 * protraction (Y) and elevation (Z), the scapula tilt (X), winging (Y) and upward rotation (Z). An FK arm (fkArm = 1)
 * also gets the first-order counter-rotation of its upper arm so the hand does not swing with the girdle.
 */
export function writeRhythm(v: Float32Array, side: number, ang: Float64Array, fkArm: number): void {
  const left = side > 0;
  const clav = (left ? B.clavL : B.clavR) * 3, scap = (left ? B.scapL : B.scapR) * 3, uarm = (left ? B.uarmL : B.uarmR) * 3;
  const up = ang[0], prot = ang[1], shrug = ang[2], tilt = ang[3], wing = ang[4];
  v[clav + 1] += -side * prot; v[clav + 2] += side * shrug;
  v[scap] += tilt; v[scap + 1] += -side * wing; v[scap + 2] += side * up;
  if (fkArm) { v[uarm + 1] -= -side * prot; v[uarm + 2] -= side * shrug; }
}

/** Humerus direction of arm l (0 left, 1 right) in the chest frame (unit space), written to S[19..21]. */
function humerus(v: Float32Array, l: number) {
  const side = l ? -1 : 1, io = PI.ik + l * 5;
  const clav = l ? B.clavR : B.clavL, uarm = l ? B.uarmR : B.uarmL;
  if (v[io + 3] > 0.5) {
    // IK arm: glenohumeral joint from the pose's own trunk chain (equals the bind joint for a bind-height root),
    // then the target direction turned into the chest frame by the conjugate of the trunk rotation.
    eulerS(4, v, B.hips * 3);
    S[22] = v[PI.root]; S[23] = v[PI.root + 1]; S[24] = v[PI.root + 2];
    addOffsetS(B.spine, 4);
    eulerS(8, v, B.spine * 3); mulS(4, 4, 8);
    addOffsetS(B.chest, 4);
    eulerS(8, v, B.chest * 3); mulS(0, 4, 8);           // S[0..3] = trunk rotation (hips * spine * chest)
    addOffsetS(clav, 0);
    eulerS(8, v, clav * 3); mulS(12, 0, 8);
    addOffsetS(uarm, 12);
    let dx = v[io] - S[22], dy = v[io + 1] - S[23], dz = v[io + 2] - S[24];
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d < 1e-6) { S[19] = 0; S[20] = -1; S[21] = 0; return; }
    dx /= d; dy /= d; dz /= d;
    S[16] = dx; S[17] = dy; S[18] = dz;
    rotS(0, 1);
    return;
  }
  // FK arm: the bind humerus turned by the clavicle and upper-arm rotations (both relative to the chest).
  eulerS(4, v, clav * 3); eulerS(8, v, uarm * 3); mulS(4, 4, 8);
  S[16] = side * HUM_X; S[17] = HUM_Y; S[18] = HUM_Z;
  rotS(4, 0);
}

/**
 * Adds the shoulder rhythm to the pose channels of clavL/R and scapL/R (and counter-rotates FK-driven upper arms).
 * contactL and contactR are the arms' stance flags (0 or 1), ground the pose's ground flag (PI.ground), dt seconds.
 * Run on the freshly evaluated pose of the frame (it adds to the channels, it does not set them).
 */
export function shoulderRhythm(v: Float32Array, st: GirdleState, contactL: number, contactR: number, ground: number, dt: number): void {
  SH_ARGS[0] = contactL; SH_ARGS[1] = contactR; SH_ARGS[2] = ground; SH_ARGS[3] = dt;
  shoulderRhythmAt(v, st, SH_ARGS);
}
const SH_ARGS = new Float64Array(4);
/** Allocation-free shoulderRhythm reading [contactL, contactR, ground, dt] from args[0..3] (GP-1). */
export function shoulderRhythmAt(v: Float32Array, st: GirdleState, args: Float64Array): void {
  const s = st.s, ground = args[2], dt = args[3];
  const hasSplit = args.length >= 6;
  const f0 = hasSplit ? args[4] : -1, f1 = hasSplit ? args[5] : -1;
  SPK[1] = K_LOAD_HL;
  if (f0 > 0 && f0 < 1) {
    SPK[0] = (1 - args[0]) * ground; SPK[2] = dt * f0; springAt(s, 0, SPK);
    SPK[0] = args[0] * ground; SPK[2] = dt * (1 - f0); springAt(s, 0, SPK);
  } else {
    SPK[0] = args[0] * ground; SPK[2] = dt; springAt(s, 0, SPK);
  }
  if (f1 > 0 && f1 < 1) {
    SPK[0] = (1 - args[1]) * ground; SPK[2] = dt * f1; springAt(s, 2, SPK);
    SPK[0] = args[1] * ground; SPK[2] = dt * (1 - f1); springAt(s, 2, SPK);
  } else {
    SPK[0] = args[1] * ground; SPK[2] = dt; springAt(s, 2, SPK);
  }
  const keep = s[20], a = keep * (1 - Math.exp(-dt * Math.LN2 / K_SWING_HL)) + (1 - keep);
  for (let l = 0; l < 2; l++) {
    humerus(v, l);
    const m = l ? 18 : 16;
    s[m] += (-S[20] - s[m]) * a; s[m + 1] += (S[21] - s[m + 1]) * a;
    const ny = -S[20];
    AIN[0] = Math.acos(ny < -1 ? -1 : ny > 1 ? 1 : ny);
    AIN[1] = S[21];
    const lv = s[l ? 2 : 0];
    AIN[2] = lv < 0 ? 0 : lv > 1 ? 1 : lv;
    AIN[3] = s[m] * S[21] + s[m + 1] * S[20];
    rhythmAngles(AIN, ANG);
    writeRhythm(v, l ? -1 : 1, ANG, v[PI.ik + l * 5 + 3] > 0.5 ? 0 : 1);
  }
  s[20] = 1;
}

/**
 * Reads the humerus inputs of arm l without advancing the state (tests): elev, fwd and load into out[0..2], angles into
 * out[3..7], swing about the stored mean into out[8] (0 while the means are uninitialized).
 */
export function probeRhythm(v: Float32Array, st: GirdleState, l: number, out: Float64Array): void {
  const s = st.s, m = l ? G.meanR : G.meanL;
  humerus(v, l);
  out[0] = Math.acos(clamp(-S[20], -1, 1)); out[1] = S[21]; out[2] = clamp(s[l ? G.loadR : G.loadL], 0, 1);
  out[8] = s[G.meanInit] * (s[m] * S[21] + s[m + 1] * S[20]);
  AIN[0] = out[0]; AIN[1] = out[1]; AIN[2] = out[2]; AIN[3] = out[8];
  rhythmAngles(AIN, ANG);
  for (let k = 0; k < 5; k++) out[3 + k] = ANG[k];
}
