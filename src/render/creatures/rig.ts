// Procedural chimpanzee skeleton: named joints, per-individual morphology,
// forward kinematics with analytic two-bone IK, and skin-matrix packing.
// Bind pose is a bipedal A-pose of an adult male in metres, +Z forward, +Y up,
// +X = the animal's left. Every bind frame is world-aligned, so the inverse
// bind matrix is a pure translation and pose rotations are local Euler XYZ:
// +X flexes a downward limb backward and leans the spine/head forward.
import type { Chimp } from '../../types';
import { hyp3 } from '../fastmath';

export const BONES = [
  'hips', 'spine', 'chest', 'neck', 'head', 'jaw', 'lipU', 'lipL', 'brow', 'earL', 'earR',
  'clavL', 'uarmL', 'farmL', 'handL', 'fingL',
  'clavR', 'uarmR', 'farmR', 'handR', 'fingR',
  'thighL', 'shinL', 'footL', 'toeL',
  'thighR', 'shinR', 'footR', 'toeR',
  'fingL2', 'fingR2',
  // Skeleton v2 (append-only: every index above is the v1 index). The shoulder blades hang off the clavicles at the
  // acromioclavicular pivot and carry nothing; the arm chain still runs clavicle to upper arm.
  'scapL', 'scapR',
] as const;
export type BoneName = typeof BONES[number];
export const BONE_COUNT = BONES.length;
export const B = Object.fromEntries(BONES.map((name, i) => [name, i])) as Record<BoneName, number>;

const PARENT_NAMES: Record<BoneName, BoneName | null> = {
  hips: null, spine: 'hips', chest: 'spine', neck: 'chest', head: 'neck', jaw: 'head', lipU: 'head', lipL: 'jaw', brow: 'head', earL: 'head', earR: 'head',
  clavL: 'chest', uarmL: 'clavL', farmL: 'uarmL', handL: 'farmL', fingL: 'handL',
  clavR: 'chest', uarmR: 'clavR', farmR: 'uarmR', handR: 'farmR', fingR: 'handR',
  thighL: 'hips', shinL: 'thighL', footL: 'shinL', toeL: 'footL',
  thighR: 'hips', shinR: 'thighR', footR: 'shinR', toeR: 'footR',
  fingL2: 'fingL', fingR2: 'fingR',
  scapL: 'clavL', scapR: 'clavR',
};
export const PARENT = Int8Array.from(BONES.map(name => PARENT_NAMES[name] === null ? -1 : B[PARENT_NAMES[name]!]));

// Joint positions (adult male, ~1.25 m standing). Arm span ≈ 1.5× standing
// height and intermembral index ≈ 106, as in Pan troglodytes.
const JOINTS: Record<BoneName, [number, number, number]> = {
  hips: [0, 0.62, -0.02], spine: [0, 0.73, -0.02], chest: [0, 0.86, -0.02], neck: [0, 1.035, -0.015], head: [0, 1.105, 0.012],
  jaw: [0, 1.128, 0.05], lipU: [0, 1.108, 0.138], lipL: [0, 1.083, 0.132], brow: [0, 1.182, 0.1],
  earL: [0.066, 1.152, 0.028], earR: [-0.066, 1.152, 0.028],
  clavL: [0.025, 1.015, 0.005], uarmL: [0.182, 0.998, -0.02], farmL: [0.222, 0.722, -0.035], handL: [0.24, 0.453, -0.022], fingL: [0.244, 0.355, -0.022],
  clavR: [-0.025, 1.015, 0.005], uarmR: [-0.182, 0.998, -0.02], farmR: [-0.222, 0.722, -0.035], handR: [-0.24, 0.453, -0.022], fingR: [-0.244, 0.355, -0.022],
  thighL: [0.085, 0.598, -0.02], shinL: [0.094, 0.334, 0.0], footL: [0.094, 0.085, -0.022], toeL: [0.094, 0.028, 0.13],
  thighR: [-0.085, 0.598, -0.02], shinR: [-0.094, 0.334, 0.0], footR: [-0.094, 0.085, -0.022], toeR: [-0.094, 0.028, 0.13],
  fingL2: [0.244, 0.308, -0.024], fingR2: [-0.244, 0.308, -0.024],
  scapL: [0.150, 1.020, -0.045], scapR: [-0.150, 1.020, -0.045],
};
// Arms are abducted in the bind pose so the polygonized arm never fuses with the flank (which
// would web the armpit when the arm moves). ARM_ABDUCT is undone in FK so a zero pose hangs vertically.
export const ARM_ABDUCT = 0.2;
const SHOULDER_L = JOINTS.uarmL;
/** Rotate an arm point (left side, bind) outward about the shoulder; mirrored for x < 0. */
export function abductArm(p: [number, number, number]): [number, number, number] {
  const side = p[0] < 0 ? -1 : 1;
  const sx = SHOULDER_L[0] * side, sy = SHOULDER_L[1];
  const dx = p[0] - sx, dy = p[1] - sy, a = ARM_ABDUCT * side;
  return [sx + dx * Math.cos(a) - dy * Math.sin(a), sy + dx * Math.sin(a) + dy * Math.cos(a), p[2]];
}
for (const n of ['farmL', 'handL', 'fingL', 'fingL2', 'farmR', 'handR', 'fingR', 'fingR2'] as BoneName[]) JOINTS[n] = abductArm(JOINTS[n]);
const ARM_FIX_L = new Float32Array([0, 0, Math.sin(-ARM_ABDUCT / 2), Math.cos(-ARM_ABDUCT / 2)]);
const ARM_FIX_R = new Float32Array([0, 0, Math.sin(ARM_ABDUCT / 2), Math.cos(ARM_ABDUCT / 2)]);
export const BIND = new Float32Array(BONE_COUNT * 3);
export const OFFSET = new Float32Array(BONE_COUNT * 3);
for (let i = 0; i < BONE_COUNT; i++) {
  const j = JOINTS[BONES[i]];
  BIND.set(j, i * 3);
  const p = PARENT[i];
  for (let k = 0; k < 3; k++) OFFSET[i * 3 + k] = j[k] - (p >= 0 ? BIND[p * 3 + k] : 0);
}
export function joint(name: BoneName): [number, number, number] { return JOINTS[name]; }
/**
 * Where the shoulder blade's skin weights sit, in bind space on the left side (mirrored in x for the right): an
 * ellipsoid with centre `c` and radii `r`, turned by `rotY` then `rotZ`. With rho the scaled distance from the centre,
 * m = 1 - smoothstep(0.55, 1, rho) and the blade takes peak * m of the chest, clavicle and spine weights there, in
 * proportion. Read by the body builder and the asset factory; no mesh is weighted to the blades until both do.
 */
export const SCAP_MASK = { c: [0.100, 0.935, -0.072], r: [0.072, 0.112, 0.045], rotY: -0.42, rotZ: 0.12, peak: 0.70 } as const;

// ---------------------------------------------------------------------------
// Pose buffer layout (unit adult-male space; FK scales by morph.size)
// ---------------------------------------------------------------------------
export const PI = {
  root: BONE_COUNT * 3,        // hips joint position in body space (xyz)
  ground: BONE_COUNT * 3 + 3,  // 1 = drop lowest probe onto the ground plane
  mouth: BONE_COUNT * 3 + 4,   // jaw opening 0..1
  funnel: BONE_COUNT * 3 + 5,  // lips pushed forward (hoo / pant-hoot / pout)
  grin: BONE_COUNT * 3 + 6,    // lips retracted, teeth bared (fear grin / scream)
  bristle: BONE_COUNT * 3 + 7, // piloerection 0..1
  eyes: BONE_COUNT * 3 + 8,    // eyelids closed 0..1
  look: BONE_COUNT * 3 + 9,    // weight of head look-at toward the interaction target
  ik: BONE_COUNT * 3 + 10,     // 4 limbs × (tx, ty, tz, weight, endLock)
  contact: BONE_COUNT * 3 + 30, // 4 limbs: 1 while the hand or foot is planted (stance), for world-space contact locks
  brow: BONE_COUNT * 3 + 34,    // brow −1 lowered (tension, threat stare) .. 1 raised (fear, play, alarm)
  upperTeethCover: BONE_COUNT * 3 + 36,
  press: BONE_COUNT * 3 + 35,   // lips compressed (tension) 0..1, or lip-smacking when pulsed
} as const;
export const POSE_SIZE = PI.upperTeethCover + 1;
export const LIMB = { armL: 0, armR: 1, legL: 2, legR: 3 } as const;
// flex: +1 when a positive local-X rotation moves the distal bone away from the pole (legs), -1 for arms.
export interface LimbDef { upper: number; lower: number; end: number; pole: [number, number, number]; flex: number; }
export const LIMBS: LimbDef[] = [
  { upper: B.uarmL, lower: B.farmL, end: B.handL, pole: [0.35, -0.1, -1], flex: -1 },
  { upper: B.uarmR, lower: B.farmR, end: B.handR, pole: [-0.35, -0.1, -1], flex: -1 },
  { upper: B.thighL, lower: B.shinL, end: B.footL, pole: [0.3, 0, 1], flex: 1 },
  { upper: B.thighR, lower: B.shinR, end: B.footR, pole: [-0.3, 0, 1], flex: 1 },
];
const LIMB_OF_UPPER = new Int8Array(BONE_COUNT).fill(-1);
LIMBS.forEach((limb, i) => { LIMB_OF_UPPER[limb.upper] = i; });

// Body-space bend directions, mirrored about X for the right limbs. Clips without
// these use the parent-relative poles in LIMBS, including on a trunk or branch.
type Pole = readonly [number, number, number];
/** `elbowR`: the right elbow's own direction (its x is mirrored like the left's), for arms that do different things. */
interface LimbPoles { readonly elbow: Pole; readonly knee: Pole; readonly elbowR?: Pole }
export interface Pose { v: Float32Array; poles: LimbPoles | null; propR: number; propL: number; propMouth: number; }
export function createPose(): Pose { return { v: new Float32Array(POSE_SIZE), poles: null, propR: 0, propL: 0, propMouth: 0 }; }

/** Blend b into a (a = lerp(a, b, t)); IK targets blend weighted by their IK weights. */
export function blendPose(out: Pose, a: Pose, b: Pose, t: number) {
  const av = a.v, bv = b.v, ov = out.v, s = 1 - t;
  for (let i = 0; i < PI.ik; i++) ov[i] = av[i] * s + bv[i] * t;
  for (let l = 0; l < 4; l++) {
    const o = PI.ik + l * 5;
    const wa = av[o + 3] * s, wb = bv[o + 3] * t, w = wa + wb;
    if (w > 1e-5) for (let k = 0; k < 3; k++) ov[o + k] = (av[o + k] * wa + bv[o + k] * wb) / w;
    else for (let k = 0; k < 3; k++) ov[o + k] = av[o + k];
    ov[o + 3] = w;
    ov[o + 4] = av[o + 4] * s + bv[o + 4] * t;
  }
  for (let i = PI.contact; i < POSE_SIZE; i++) ov[i] = av[i] * s + bv[i] * t;
  const dom = t < 0.5 ? a : b;
  out.poles = dom.poles;
  out.propR = dom.propR; out.propL = dom.propL; out.propMouth = dom.propMouth;
}
export function copyPose(out: Pose, a: Pose) { out.v.set(a.v); out.poles = a.poles; out.propR = a.propR; out.propL = a.propL; out.propMouth = a.propMouth; }

// ---------------------------------------------------------------------------
// Morphology: body size and per-bone geometry scale from age, sex and seeds
// ---------------------------------------------------------------------------
/** World-units multiplier on real anatomy so animals stay readable from the RTS camera. */
export const RENDER_SCALE = 1.5;
export interface Morph {
  size: number;           // linear size including RENDER_SCALE
  relSize: number;        // size relative to an adult male, 0.34 (newborn) .. ~1.03
  scale: Float32Array;    // per-bone geometry scale xyz (bone-local)
  len: Float32Array;      // per-bone multiplier on child offsets
  headScale: number;
}
export function createMorph(): Morph { return { size: 1, relSize: 1, scale: new Float32Array(BONE_COUNT * 3).fill(1), len: new Float32Array(BONE_COUNT).fill(1), headScale: 1 }; }

// Body mass in kg against age (years): Kibale/Gombe-like growth, males ~45 kg,
// females ~36 kg (mass ratio ~1.25 ⇒ ~8% larger linear size in males).
const MASS_AGE = [0, 1, 2, 4, 6, 8, 10, 12, 14, 16];
const MASS_M = [1.8, 4.5, 7.5, 11.5, 16, 22, 29, 36, 42, 45];
const MASS_F = [1.8, 4.3, 7.2, 11, 15, 20.5, 26.5, 32, 35, 36];
export function bodyMass(age: number, sex: 'male' | 'female') {
  const table = sex === 'male' ? MASS_M : MASS_F;
  if (age >= 16) return table[table.length - 1];
  let i = 0;
  while (i < MASS_AGE.length - 2 && age > MASS_AGE[i + 1]) i++;
  const t = Math.max(0, Math.min(1, (age - MASS_AGE[i]) / (MASS_AGE[i + 1] - MASS_AGE[i])));
  return table[i] + (table[i + 1] - table[i]) * t;
}

function setScale(m: Morph, bone: number, x: number, y = x, z = x) { m.scale[bone * 3] = x; m.scale[bone * 3 + 1] = y; m.scale[bone * 3 + 2] = z; }
const smooth = (a: number, b: number, x: number) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

const limbBones = [
  { clav: B.clavL, uarm: B.uarmL, farm: B.farmL, hand: B.handL, thigh: B.thighL, shin: B.shinL },
  { clav: B.clavR, uarm: B.uarmR, farm: B.farmR, hand: B.handR, thigh: B.thighR, shin: B.shinR },
];

export function computeMorph(chimp: Chimp, out: Morph) {
  const a = chimp.appearance;
  const age = Math.max(0, chimp.age ?? 20);
  const male = chimp.sex === 'male';
  const rel = Math.cbrt(bodyMass(age, male ? 'male' : 'female') / 45);
  const build = ((a?.build ?? 0.5) - 0.5) * 2; // -1..1
  out.relSize = rel * (1 + build * 0.025);
  out.size = out.relSize * RENDER_SCALE;
  out.scale.fill(1); out.len.fill(1);
  const adult = smooth(8, 15, age);
  const elder = smooth(33, 45, age);
  // Juveniles have large heads, short muzzles, small brows; adults are prognathic.
  const head = Math.min(1.75, Math.pow(rel, -0.5));
  out.headScale = head;
  out.len[B.neck] = 0.8 + 0.2 * adult;
  out.len[B.head] = head;
  setScale(out, B.head, head * 1.0, head * (1.02 - 0.02 * adult), head);
  const muzzle = head * (0.72 + 0.28 * adult) * (male ? 1.03 : 0.98);
  setScale(out, B.jaw, head * (0.95 + 0.05 * adult), head, muzzle);
  setScale(out, B.lipU, head, head, muzzle);
  setScale(out, B.lipL, head, head, muzzle);
  const brow = head * (0.55 + 0.45 * adult) * (0.82 + 0.36 * (a?.brow ?? 0.5)) * (male ? 1.08 : 0.94);
  setScale(out, B.brow, head * (0.9 + 0.1 * adult), brow, brow);
  const ears = head * (0.82 + 0.42 * (a?.ears ?? 0.5)) * (1.12 - 0.12 * adult);
  setScale(out, B.earL, ears); setScale(out, B.earR, ears);
  // Males: heavier shoulders and forearms; build seed widens both sexes.
  const girth = 1 + build * 0.06 + (male ? 0.03 : -0.03) * adult - elder * 0.04;
  const shoulder = 1 + (male ? 0.04 : -0.02) * adult + build * 0.04;
  setScale(out, B.hips, girth * (male ? 0.97 : 1.03), 1, girth);
  setScale(out, B.spine, girth * (1 + 0.05 * (1 - adult)), 1, girth * (1 + 0.08 * (1 - adult)));
  setScale(out, B.chest, girth * shoulder, 1, girth);
  // The blades lie on the ribcage and take its proportions.
  setScale(out, B.scapL, girth * shoulder, 1, girth); setScale(out, B.scapR, girth * shoulder, 1, girth);
  out.len[B.clavL] = out.len[B.clavR] = shoulder;
  const limb = 1 + build * 0.05 + (male ? 0.05 : -0.02) * adult - elder * 0.05;
  const young = 1 - adult;
  const armLen = 1.06 - young * 0.06; // adults: long arms (arm span ≈ 1.5× standing height)
  for (const bones of limbBones) {
    setScale(out, bones.clav, shoulder * limb, 1, shoulder * limb);
    setScale(out, bones.uarm, limb * 1.02, armLen, limb * 1.02);
    setScale(out, bones.farm, limb, armLen, limb);
    setScale(out, bones.hand, 1 + young * 0.06, 1, 1 + young * 0.06);
    setScale(out, bones.thigh, limb * 0.98, 1 - young * 0.08, limb * 0.98);
    setScale(out, bones.shin, limb * 0.98, 1 - young * 0.08, limb * 0.98);
    out.len[bones.uarm] = armLen;
    out.len[bones.farm] = armLen;
    out.len[bones.thigh] = 1 - young * 0.08;
    out.len[bones.shin] = 1 - young * 0.08;
  }
  // Hips carry the swelling region; nothing to scale for it here (shader inflates).
}

// ---------------------------------------------------------------------------
// Quaternion helpers on flat arrays (allocation-free)
// ---------------------------------------------------------------------------
function eulerToQuat(out: Float32Array, o: number, x: number, y: number, z: number) {
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  out[o] = s1 * c2 * c3 + c1 * s2 * s3;
  out[o + 1] = c1 * s2 * c3 - s1 * c2 * s3;
  out[o + 2] = c1 * c2 * s3 + s1 * s2 * c3;
  out[o + 3] = c1 * c2 * c3 - s1 * s2 * s3;
}
function qmul(out: Float32Array, o: number, a: Float32Array, ao: number, b: Float32Array, bo: number) {
  const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3];
  const bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3];
  out[o] = ax * bw + aw * bx + ay * bz - az * by;
  out[o + 1] = ay * bw + aw * by + az * bx - ax * bz;
  out[o + 2] = az * bw + aw * bz + ax * by - ay * bx;
  out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
}
/** v' = q v q* written to out[oo..]. */
function qrot(out: Float32Array, oo: number, q: Float32Array, qo: number, x: number, y: number, z: number) {
  const qx = q[qo], qy = q[qo + 1], qz = q[qo + 2], qw = q[qo + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out[oo] = x + qw * tx + qy * tz - qz * ty;
  out[oo + 1] = y + qw * ty + qz * tx - qx * tz;
  out[oo + 2] = z + qw * tz + qx * ty - qy * tx;
}
function qconjMul(out: Float32Array, o: number, a: Float32Array, ao: number, b: Float32Array, bo: number) {
  // out = conj(a) * b
  T4[0] = -a[ao]; T4[1] = -a[ao + 1]; T4[2] = -a[ao + 2]; T4[3] = a[ao + 3];
  qmul(out, o, T4, 0, b, bo);
}
/** Quaternion rotating unit vector a onto unit vector b. */
function qFromTo(out: Float32Array, o: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number) {
  const d = ax * bx + ay * by + az * bz;
  if (d < -0.999999) { // opposite: rotate π about any perpendicular axis
    let px = 0, py = -az, pz = ay;
    if (Math.abs(ax) < 0.9 && px * px + py * py + pz * pz < 1e-6) { px = -az; py = 0; pz = ax; }
    const l = hyp3(px, py, pz) || 1;
    out[o] = px / l; out[o + 1] = py / l; out[o + 2] = pz / l; out[o + 3] = 0;
    return;
  }
  const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
  const w = 1 + d;
  const l = Math.sqrt(cx * cx + cy * cy + cz * cz + w * w);
  out[o] = cx / l; out[o + 1] = cy / l; out[o + 2] = cz / l; out[o + 3] = w / l;
}
const T4 = new Float32Array(4);
const TQ = new Float32Array(16);
const TV = new Float32Array(12);
// Inside the solver a number never crosses a call as an argument or a return value: V8 boxes a double it passes to,
// or gets back from, a function it has not inlined, and these calls run for every limb of every animal every frame
// (hundreds of kilobytes a frame before this). SN carries them instead: [0..8] a vector, two vectors or a basis
// (columns X, Y, Z); [9] a blend weight; [10] the head-aim weight. The helpers below are the quaternion helpers
// above with their numbers read from an array; each does the same arithmetic in the same order as its original.
const SN = new Float64Array(11);
/** eulerToQuat with the angles read from v[vi..]. */
function eulerAt(out: Float32Array, o: number, v: Float32Array, vi: number) {
  const x = v[vi], y = v[vi + 1], z = v[vi + 2];
  const c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
  const s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
  out[o] = s1 * c2 * c3 + c1 * s2 * s3;
  out[o + 1] = c1 * s2 * c3 - s1 * c2 * s3;
  out[o + 2] = c1 * c2 * s3 + s1 * s2 * c3;
  out[o + 3] = c1 * c2 * c3 - s1 * s2 * s3;
}
/** qrot with the vector read from SN[0..2]. */
function rotN(out: Float32Array, oo: number, q: Float32Array, qo: number) {
  const x = SN[0], y = SN[1], z = SN[2], qx = q[qo], qy = q[qo + 1], qz = q[qo + 2], qw = q[qo + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out[oo] = x + qw * tx + qy * tz - qz * ty;
  out[oo + 1] = y + qw * ty + qz * tx - qx * tz;
  out[oo + 2] = z + qw * tz + qx * ty - qy * tx;
}
/** qFromTo from the unit vector in SN[0..2] onto the one in SN[3..5]. */
function fromToN(out: Float32Array, o: number) {
  const ax = SN[0], ay = SN[1], az = SN[2], bx = SN[3], by = SN[4], bz = SN[5];
  const d = ax * bx + ay * by + az * bz;
  if (d < -0.999999) {
    let px = 0, py = -az, pz = ay;
    if (Math.abs(ax) < 0.9 && px * px + py * py + pz * pz < 1e-6) { px = -az; py = 0; pz = ax; }
    const l = Math.sqrt(px * px + py * py + pz * pz) || 1;
    out[o] = px / l; out[o + 1] = py / l; out[o + 2] = pz / l; out[o + 3] = 0;
    return;
  }
  const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
  const w = 1 + d;
  const l = Math.sqrt(cx * cx + cy * cy + cz * cz + w * w);
  out[o] = cx / l; out[o + 1] = cy / l; out[o + 2] = cz / l; out[o + 3] = w / l;
}
/** Quaternion from the orthonormal basis in SN[0..8], given as columns (x, y, z axes). */
function basisN(out: Float32Array, o: number) {
  const m00 = SN[0], m10 = SN[1], m20 = SN[2], m01 = SN[3], m11 = SN[4], m21 = SN[5], m02 = SN[6], m12 = SN[7], m22 = SN[8];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    out[o + 3] = 0.25 / s; out[o] = (m21 - m12) * s; out[o + 1] = (m02 - m20) * s; out[o + 2] = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    out[o + 3] = (m21 - m12) / s; out[o] = 0.25 * s; out[o + 1] = (m01 + m10) / s; out[o + 2] = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    out[o + 3] = (m02 - m20) / s; out[o] = (m01 + m10) / s; out[o + 1] = 0.25 * s; out[o + 2] = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    out[o + 3] = (m10 - m01) / s; out[o] = (m02 + m20) / s; out[o + 1] = (m12 + m21) / s; out[o + 2] = 0.25 * s;
  }
}
/** q = slerp(q, b, SN[9]). Normalized lerp is enough at these angles and far cheaper. */
function slerpN(q: Float32Array, o: number, b: Float32Array, bo: number) {
  const t = SN[9], dot = q[o] * b[bo] + q[o + 1] * b[bo + 1] + q[o + 2] * b[bo + 2] + q[o + 3] * b[bo + 3];
  const sign = dot < 0 ? -1 : 1;
  const s = 1 - t;
  let len = 0;
  for (let k = 0; k < 4; k++) { q[o + k] = q[o + k] * s + b[bo + k] * t * sign; len += q[o + k] * q[o + k]; }
  len = 1 / Math.sqrt(len || 1);
  for (let k = 0; k < 4; k++) q[o + k] *= len;
}

// ---------------------------------------------------------------------------
// Forward kinematics (body space) with IK overrides
// ---------------------------------------------------------------------------
export interface FKState {
  localQ: Float32Array; // 4 per bone
  q: Float32Array;      // body-space rotation, 4 per bone
  p: Float32Array;      // body-space joint position, 3 per bone
  /** How often this skeleton was solved: [0] whole (solveFK), [1] limbs only (solveLimbs), [2] trunk only (solveTrunk). */
  solves: Uint32Array;
}
export function createFK(): FKState { return { localQ: new Float32Array(BONE_COUNT * 4), q: new Float32Array(BONE_COUNT * 4), p: new Float32Array(BONE_COUNT * 3), solves: new Uint32Array(3) }; }

/**
 * Keep the bend plane continuous through calls and changes of support. Ordinary IK stays stateless.
 * `limbs` has a bit per limb whose bend plane was rate-limited in its latest solve; `limited` is whether any bit is set.
 */
export interface BendHint { axes: Float32Array; dt: number; limited: boolean; limbs: number; }
export function createBendHint(): BendHint { return { axes: new Float32Array(12), dt: 0, limited: false, limbs: 0 }; }
/** Capture once per pose evaluation, before any repeated contact solves overwrite the skeleton. */
export function beginBendHint(h: BendHint, fk: FKState, dt: number): void {
  h.dt = Math.max(0, dt); h.limited = false; h.limbs = 0;
  const p = fk.p;
  for (let i = 0; i < LIMBS.length; i++) {
    const l = LIMBS[i], u = l.upper * 3, k = l.lower * 3, e = l.end * 3, o = i * 3;
    const ax = p[k] - p[u], ay = p[k + 1] - p[u + 1], az = p[k + 2] - p[u + 2];
    const bx = p[e] - p[u], by = p[e + 1] - p[u + 1], bz = p[e + 2] - p[u + 2];
    const x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx;
    const n = hyp3(x, y, z);
    h.axes[o] = n > 1e-6 ? x / n : 0; h.axes[o + 1] = n > 1e-6 ? y / n : 0; h.axes[o + 2] = n > 1e-6 ? z / n : 0;
  }
}

/**
 * Evaluate the pose in body space (origin on the ground under the animal, +Z
 * forward). IK targets are in unit space and scaled by morph.size.
 */
export function solveFK(pose: Pose, m: Morph, fk: FKState, look: Float32Array | null = null, bend?: BendHint, lag?: Float32Array) {
  if (bend) { bend.limited = false; bend.limbs = 0; }
  const v = pose.v, lq = fk.localQ, q = fk.q, p = fk.p, size = m.size;
  fk.solves[0]++;
  for (let i = 0; i < BONE_COUNT; i++) eulerAt(lq, i * 4, v, i * 3);
  qmul(lq, B.uarmL * 4, lq, B.uarmL * 4, ARM_FIX_L, 0);
  qmul(lq, B.uarmR * 4, lq, B.uarmR * 4, ARM_FIX_R, 0);
  const lookW = look ? Math.min(1, v[PI.look]) : 0;
  for (let i = 0; i < BONE_COUNT; i++) {
    const par = PARENT[i];
    if (i === B.neck && lookW > 0.01) { SN[10] = lookW; aimHead(fk, m, look!); }
    if (i === B.neck && lag) {
      const n = B.neck * 4, h = B.head * 4;
      qmul(TQ, 0, lq, n, lq, h);
      residual(lag, 0.25);
      qmul(lq, n, TQ, 4, lq, n);
      residual(lag, 1);
      qmul(TQ, 8, TQ, 4, TQ, 0);
      qconjMul(lq, h, lq, n, TQ, 8);
    }
    if (par < 0) {
      p[0] = v[PI.root] * size; p[1] = v[PI.root + 1] * size; p[2] = v[PI.root + 2] * size;
      for (let j = 0; j < 4; j++) q[j] = lq[j];
      continue;
    }
    const limb = LIMB_OF_UPPER[i];
    if (limb >= 0) reach(pose, m, fk, limb, bend);
    link(v, m, fk, i);
  }
}

/** One link of the chain: bone i's joint position and body-space rotation, from its parent's and its own local rotation. */
function link(v: Float32Array, m: Morph, fk: FKState, i: number) {
  const q = fk.q, p = fk.p, par = PARENT[i], size = m.size;
  const ls = m.len[par] * size;
  let oz = OFFSET[i * 3 + 2] * ls;
  if (i === B.lipU || i === B.lipL) oz += v[PI.funnel] * 0.014 * size * m.headScale;
  SN[0] = OFFSET[i * 3] * ls; SN[1] = OFFSET[i * 3 + 1] * ls; SN[2] = oz;
  rotN(TV, 0, q, par * 4);
  p[i * 3] = p[par * 3] + TV[0]; p[i * 3 + 1] = p[par * 3 + 1] + TV[1]; p[i * 3 + 2] = p[par * 3 + 2] + TV[2];
  qmul(q, i * 4, q, par * 4, fk.localQ, i * 4);
}
/** A limb's two-bone IK, when its pose weight asks for it. Runs before the limb's own links, from its solved parent. */
function reach(pose: Pose, m: Morph, fk: FKState, limb: number, bend: BendHint | undefined) {
  if (pose.v[PI.ik + limb * 5 + 3] > 0.001) solveLimb(pose, m, fk, limb, bend);
}

// Every bone of each limb, root to tip: the limb's IK chain, then its digits.
const LIMB_CHAIN = [
  Int8Array.of(B.uarmL, B.farmL, B.handL, B.fingL, B.fingL2), Int8Array.of(B.uarmR, B.farmR, B.handR, B.fingR, B.fingR2),
  Int8Array.of(B.thighL, B.shinL, B.footL, B.toeL), Int8Array.of(B.thighR, B.shinR, B.footR, B.toeR),
];
/**
 * Solve again only the limbs in `mask` (bit per LIMB), from the pose and their already solved parents: local rotations
 * from the pose, the IK and its end lock, then the limb's links down to its digits. For those bones the result is bit
 * for bit what solveFK gives, and it leaves every other bone alone, so it replaces a whole solve whenever only the
 * masked limbs' pose channels changed since the last one. Anything a caller wrote straight into the skeleton of a
 * masked limb (a grasp) is replaced, as a whole solve would.
 */
export function solveLimbs(pose: Pose, m: Morph, fk: FKState, mask: number, bend?: BendHint) {
  const v = pose.v, lq = fk.localQ;
  fk.solves[1]++;
  for (let limb = 0; limb < 4; limb++) {
    if (!(mask & (1 << limb))) continue;
    const chain = LIMB_CHAIN[limb];
    for (let k = 0; k < chain.length; k++) { const b = chain[k]; eulerAt(lq, b * 4, v, b * 3); }
    if (limb === LIMB.armL) qmul(lq, B.uarmL * 4, lq, B.uarmL * 4, ARM_FIX_L, 0);
    else if (limb === LIMB.armR) qmul(lq, B.uarmR * 4, lq, B.uarmR * 4, ARM_FIX_R, 0);
    if (bend) bend.limbs &= ~(1 << limb);
    reach(pose, m, fk, limb, bend);
    for (let k = 0; k < chain.length; k++) link(v, m, fk, chain[k]);
  }
  if (bend) bend.limited = bend.limbs !== 0;
}

/** What moveLimb is asked for: where the wrist or ankle goes in body space, and how far the elbow or knee turns about the line to it (rad). */
export const MOVE = new Float64Array(4);
/**
 * Moves the end of a solved limb to MOVE[0..2] and turns its bend about that line by MOVE[3], keeping the side it bends
 * to and the way the hand or foot points. It starts from the skeleton, not the pose, so a limb set by IK and one set by
 * angles alone move alike; the pose keeps its own values.
 */
export function moveLimb(pose: Pose, m: Morph, fk: FKState, limb: number) {
  const { q, p, localQ: lq } = fk, def = LIMBS[limb], u = def.upper, l = def.lower, e = def.end, par = PARENT[u];
  const rx = p[u * 3], ry = p[u * 3 + 1], rz = p[u * 3 + 2];
  let ux = p[l * 3] - rx, uy = p[l * 3 + 1] - ry, uz = p[l * 3 + 2] - rz, wx = p[e * 3] - p[l * 3], wy = p[e * 3 + 1] - p[l * 3 + 1], wz = p[e * 3 + 2] - p[l * 3 + 2];
  const L1 = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1e-6, L2 = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1e-6;
  let cx = ux + wx, cy = uy + wy, cz = uz + wz;
  const c = Math.sqrt(cx * cx + cy * cy + cz * cz) || 1e-6;
  cx /= c; cy /= c; cz /= c; ux /= L1; uy /= L1; uz /= L1; wx /= L2; wy /= L2; wz /= L2;
  // In the plane of the bend, square to the line from root to end, toward the elbow or knee.
  const along = ux * cx + uy * cy + uz * cz;
  let tx = ux - cx * along, ty = uy - cy * along, tz = uz - cz * along;
  const t = Math.sqrt(tx * tx + ty * ty + tz * tz);
  if (t < 1e-4) return;   // (a straight limb has no bend to turn)
  tx /= t; ty /= t; tz /= t;
  let dx = MOVE[0] - rx, dy = MOVE[1] - ry, dz = MOVE[2] - rz;
  const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6, d = Math.max(Math.abs(L1 - L2) + 1e-3, Math.min((L1 + L2) * 0.998, dl));
  dx /= dl; dy /= dl; dz /= dl;
  const cosA = Math.max(-1, Math.min(1, (L1 * L1 + d * d - L2 * L2) / (2 * L1 * d))), sinA = Math.sqrt(1 - cosA * cosA);
  const vx = cx * cosA + tx * sinA, vy = cy * cosA + ty * sinA, vz = cz * cosA + tz * sinA;
  // The line to the new place, then the turn about it, into T16[0..3].
  SN[0] = cx; SN[1] = cy; SN[2] = cz; SN[3] = dx; SN[4] = dy; SN[5] = dz;
  fromToN(TQ, 0);
  const half = MOVE[3] * 0.5, sh = Math.sin(half);
  TQ[4] = dx * sh; TQ[5] = dy * sh; TQ[6] = dz * sh; TQ[7] = Math.cos(half);
  qmul(T16, 0, TQ, 4, TQ, 0);
  SN[0] = ux; SN[1] = uy; SN[2] = uz; SN[3] = vx; SN[4] = vy; SN[5] = vz;
  fromToN(TQ, 0); qmul(TQ, 4, T16, 0, TQ, 0); qmul(T16, 4, TQ, 4, q, u * 4);
  SN[0] = wx; SN[1] = wy; SN[2] = wz; SN[3] = (cx * d - vx * L1) / L2; SN[4] = (cy * d - vy * L1) / L2; SN[5] = (cz * d - vz * L1) / L2;
  fromToN(TQ, 0); qmul(TQ, 4, T16, 0, TQ, 0); qmul(T16, 8, TQ, 4, q, l * 4);
  for (let k = 0; k < 4; k++) T16[12 + k] = q[e * 4 + k];
  qconjMul(lq, u * 4, q, par * 4, T16, 4);
  qconjMul(lq, l * 4, T16, 4, T16, 8);
  qconjMul(lq, e * 4, T16, 8, T16, 12);
  const chain = LIMB_CHAIN[limb];
  for (let k = 0; k < chain.length; k++) link(pose.v, m, fk, chain[k]);
}

// The trunk and both girdles, parents first.
const TRUNK = Int8Array.of(B.spine, B.chest, B.clavL, B.clavR, B.scapL, B.scapR);
const GIRDLE = Int8Array.of(B.uarmL, B.uarmR, B.thighL, B.thighR);
/**
 * Solve only the trunk: hips, spine, chest, clavicles and shoulder blades, and where the shoulder and hip joints
 * then sit (the positions of the upper arms and thighs; their rotations are a limb's business). Bit for bit what
 * solveFK gives for those values, with no head aim and no IK. For passes that need the girdles before the limbs.
 */
export function solveTrunk(pose: Pose, m: Morph, fk: FKState) {
  const v = pose.v, lq = fk.localQ, q = fk.q, p = fk.p, size = m.size;
  fk.solves[2]++;
  eulerAt(lq, 0, v, 0);
  p[0] = v[PI.root] * size; p[1] = v[PI.root + 1] * size; p[2] = v[PI.root + 2] * size;
  for (let j = 0; j < 4; j++) q[j] = lq[j];
  for (let k = 0; k < TRUNK.length; k++) {
    const b = TRUNK[k];
    eulerAt(lq, b * 4, v, b * 3);
    link(v, m, fk, b);
  }
  for (let k = 0; k < GIRDLE.length; k++) {
    const b = GIRDLE[k], par = PARENT[b], ls = m.len[par] * size;
    SN[0] = OFFSET[b * 3] * ls; SN[1] = OFFSET[b * 3 + 1] * ls; SN[2] = OFFSET[b * 3 + 2] * ls;
    rotN(TV, 0, q, par * 4);
    p[b * 3] = p[par * 3] + TV[0]; p[b * 3 + 1] = p[par * 3 + 1] + TV[1]; p[b * 3 + 2] = p[par * 3 + 2] + TV[2];
  }
}

function residual(v: Float32Array, f: number) {
  const r = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]), half = r * f * 0.5;
  const k = r < 1e-6 ? f * 0.5 : Math.sin(half) / r;
  TQ[4] = v[0] * k; TQ[5] = v[1] * k; TQ[6] = v[2] * k; TQ[7] = Math.cos(half);
}

/** The aim rotation in TQ[8..11] scaled to the fraction in SN[9], written to TQ[12..15]. */
function partialAim() {
  const t = SN[9], x = TQ[8] * t, y = TQ[9] * t, z = TQ[10] * t, w = 1 - t + TQ[11] * t;
  const l = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
  TQ[12] = x / l; TQ[13] = y / l; TQ[14] = z / l; TQ[15] = w / l;
}

/** Turn neck (40%) and head (60%) so the face points at a body-space target, limited to ~65°. The weight is in SN[10]. */
function aimHead(fk: FKState, m: Morph, look: Float32Array) {
  const weight = SN[10];
  const { q, p, localQ: lq } = fk;
  const chest = B.chest, neck = B.neck, head = B.head;
  const ls = m.len[chest] * m.size;
  SN[0] = OFFSET[neck * 3] * ls; SN[1] = OFFSET[neck * 3 + 1] * ls; SN[2] = OFFSET[neck * 3 + 2] * ls;
  rotN(TV, 0, q, chest * 4);
  const nx = p[chest * 3] + TV[0], ny = p[chest * 3 + 1] + TV[1], nz = p[chest * 3 + 2] + TV[2];
  qmul(TQ, 0, q, chest * 4, lq, neck * 4);     // neck world
  qmul(TQ, 4, TQ, 0, lq, head * 4);            // head world
  SN[0] = 0; SN[1] = 0; SN[2] = 1;
  rotN(TV, 3, TQ, 4);                           // current face direction
  let dx = look[0] - nx, dy = look[1] - (ny + 0.08 * m.size), dz = look[2] - nz;
  const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (dl < 1e-3) return;
  dx /= dl; dy /= dl; dz /= dl;
  // Limit the correction angle, then scale by weight.
  const dot = Math.max(-1, Math.min(1, TV[3] * dx + TV[4] * dy + TV[5] * dz));
  const ang = Math.acos(dot);
  const maxA = 1.15;
  const k = ang > 1e-4 ? Math.min(ang, maxA) / ang * weight : 0;
  if (k <= 0) return;
  SN[0] = TV[3]; SN[1] = TV[4]; SN[2] = TV[5]; SN[3] = dx; SN[4] = dy; SN[5] = dz;
  fromToN(TQ, 8);
  SN[9] = 0.4 * k; partialAim();
  // new neck world = d40 * neckWorld; new head world = d100 * headWorld
  qmul(T16, 0, TQ, 12, TQ, 0);
  SN[9] = k; partialAim();
  qmul(T16, 4, TQ, 12, TQ, 4);
  qconjMul(lq, neck * 4, q, chest * 4, T16, 0);
  qconjMul(lq, head * 4, T16, 0, T16, 4);
}
const T16 = new Float32Array(16);

/** Two-bone IK of limb `limbIndex` toward its pose target (unit space, scaled by the body's size), by its pose weight and end lock. */
function solveLimb(pose: Pose, m: Morph, fk: FKState, limbIndex: number, bend: BendHint | undefined) {
  const { q, p, localQ: lq } = fk;
  const limb = LIMBS[limbIndex], u = limb.upper, l = limb.lower, e = limb.end, par = PARENT[u];
  const size = m.size, v = pose.v, io = PI.ik + limbIndex * 5;
  const tx = v[io] * size, ty = v[io + 1] * size, tz = v[io + 2] * size, weight = Math.min(1, v[io + 3]), lock = v[io + 4];
  // Root joint of the chain.
  const ls = m.len[par] * size;
  SN[0] = OFFSET[u * 3] * ls; SN[1] = OFFSET[u * 3 + 1] * ls; SN[2] = OFFSET[u * 3 + 2] * ls;
  rotN(TV, 0, q, par * 4);
  const rx = p[par * 3] + TV[0], ry = p[par * 3 + 1] + TV[1], rz = p[par * 3 + 2] + TV[2];
  const l1x = OFFSET[l * 3], l1y = OFFSET[l * 3 + 1], l1z = OFFSET[l * 3 + 2];
  const l2x = OFFSET[e * 3], l2y = OFFSET[e * 3 + 1], l2z = OFFSET[e * 3 + 2];
  const L1 = Math.sqrt(l1x * l1x + l1y * l1y + l1z * l1z) * m.len[u] * size;
  const L2 = Math.sqrt(l2x * l2x + l2y * l2y + l2z * l2z) * m.len[l] * size;
  let dx = tx - rx, dy = ty - ry, dz = tz - rz;
  let d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-4;
  const dClamped = Math.max(Math.abs(L1 - L2) + 1e-3, Math.min(L1 + L2 - 1e-3, d));
  dx /= d; dy /= d; dz /= d; d = dClamped;
  // Flex axis h = pole × dir: rotating about h moves the distal bone away from the pole.
  if (pose.poles) {
    const pole = limbIndex > 1 ? pose.poles.knee : limbIndex === 1 && pose.poles.elbowR || pose.poles.elbow;
    TV[9] = limbIndex % 2 ? -pole[0] : pole[0]; TV[10] = pole[1]; TV[11] = pole[2];
  } else {
    SN[0] = limb.pole[0]; SN[1] = limb.pole[1]; SN[2] = limb.pole[2];
    rotN(TV, 9, q, par * 4);
  }
  const px = TV[9], py = TV[10], pz = TV[11];
  let hx = py * dz - pz * dy, hy = pz * dx - px * dz, hz = px * dy - py * dx;
  let hl = Math.sqrt(hx * hx + hy * hy + hz * hz);
  const poleSingular = hl < 1e-4;
  if (poleSingular) { hx = 1; hy = 0; hz = 0; hl = 1; }
  hx /= hl; hy /= hl; hz /= hl;
  if (bend) {
    const o = limbIndex * 3, ax = bend.axes[o], ay = bend.axes[o + 1], az = bend.axes[o + 2];
    const dot = ax * dx + ay * dy + az * dz;
    let bx = ax - dx * dot, by = ay - dy * dot, bz = az - dz * dot;
    const n = Math.sqrt(bx * bx + by * by + bz * bz);
    if (n > 1e-5) {
      bx /= n; by /= n; bz /= n;
      const cross = dx * (by * hz - bz * hy) + dy * (bz * hx - bx * hz) + dz * (bx * hy - by * hx);
      // Limit the bend plane to 4 rad/s through posture changes.
      const angle = Math.atan2(cross, bx * hx + by * hy + bz * hz), max = 4 * bend.dt;
      if (poleSingular) {
        hx = bx; hy = by; hz = bz; bend.limited = true; bend.limbs |= 1 << limbIndex;
      } else if (Math.abs(angle) > max + 1e-6) {
        const turn = Math.sign(angle) * max, c = Math.cos(turn), s = Math.sin(turn);
        hx = bx * c + (dy * bz - dz * by) * s;
        hy = by * c + (dz * bx - dx * bz) * s;
        hz = bz * c + (dx * by - dy * bx) * s;
        bend.limited = true; bend.limbs |= 1 << limbIndex;
      }
    }
  }
  // Angle at the root between chain direction and the upper bone (law of cosines).
  const cosA = Math.max(-1, Math.min(1, (L1 * L1 + d * d - L2 * L2) / (2 * L1 * d)));
  const alpha = Math.acos(cosA);
  // Unit vector toward the pole, perpendicular to dir: t = dir × h.
  const cx = dy * hz - dz * hy, cy = dz * hx - dx * hz, cz = dx * hy - dy * hx;
  const ca = Math.cos(alpha), sa = Math.sin(alpha);
  const ux = dx * ca + cx * sa, uy = dy * ca + cy * sa, uz = dz * ca + cz * sa;
  // Knee/elbow position and the lower bone direction.
  const kx = rx + ux * L1, ky = ry + uy * L1, kz = rz + uz * L1;
  let wx = tx - kx, wy = ty - ky, wz = tz - kz;
  // If the target was out of reach, aim the lower bone along the clamped direction.
  const wl = Math.sqrt(wx * wx + wy * wy + wz * wz) || 1;
  wx /= wl; wy /= wl; wz /= wl;
  // Upper bone world rotation: basis with local X = h, local -bindDir = -u.
  const b1 = Math.sqrt(l1x * l1x + l1y * l1y + l1z * l1z);
  const ex = l1x / b1, ey = l1y / b1, ez = l1z / b1; // bind direction of upper bone
  // Frame A (bind): X=(1,0,0), Y'=-e (up the bone), Z = X × Y'. Frame B (target): X=h, Y'=-u, Z = h × (-u).
  // Build quaternions from both bases and compose B * A^-1.
  let ax = 1, ay = 0, az = 0;
  const ay_x = -ex, ay_y = -ey, ay_z = -ez;
  // orthogonalize X against Y'
  let dp = ax * ay_x + ay * ay_y + az * ay_z;
  ax -= ay_x * dp; ay -= ay_y * dp; az -= ay_z * dp;
  let al = Math.sqrt(ax * ax + ay * ay + az * az); ax /= al; ay /= al; az /= al;
  const azx = ay * ay_z - az * ay_y, azy = az * ay_x - ax * ay_z, azz = ax * ay_y - ay * ay_x;
  SN[0] = ax; SN[1] = ay; SN[2] = az; SN[3] = ay_x; SN[4] = ay_y; SN[5] = ay_z; SN[6] = azx; SN[7] = azy; SN[8] = azz;
  basisN(TQ, 0);
  let bx = hx * limb.flex, by = hy * limb.flex, bz = hz * limb.flex;
  const by_x = -ux, by_y = -uy, by_z = -uz;
  dp = bx * by_x + by * by_y + bz * by_z;
  bx -= by_x * dp; by -= by_y * dp; bz -= by_z * dp;
  al = Math.sqrt(bx * bx + by * by + bz * bz) || 1; bx /= al; by /= al; bz /= al;
  const bzx = by * by_z - bz * by_y, bzy = bz * by_x - bx * by_z, bzz = bx * by_y - by * by_x;
  SN[0] = bx; SN[1] = by; SN[2] = bz; SN[3] = by_x; SN[4] = by_y; SN[5] = by_z; SN[6] = bzx; SN[7] = bzy; SN[8] = bzz;
  basisN(TQ, 4);
  // world = B * conj(A)
  T4[0] = -TQ[0]; T4[1] = -TQ[1]; T4[2] = -TQ[2]; T4[3] = TQ[3];
  qmul(TQ, 8, TQ, 4, T4, 0); // upper world rotation
  // local upper = conj(parentWorld) * upperWorld
  qconjMul(TQ, 12, q, par * 4, TQ, 8);
  SN[9] = weight;
  slerpN(lq, u * 4, TQ, 12);
  // Lower bone: rotate its current world direction onto w.
  const b2 = Math.sqrt(l2x * l2x + l2y * l2y + l2z * l2z);
  SN[0] = l2x / b2; SN[1] = l2y / b2; SN[2] = l2z / b2;
  rotN(TV, 3, TQ, 8); // lower bind dir rotated by upper world (local rot = identity)
  SN[0] = TV[3]; SN[1] = TV[4]; SN[2] = TV[5]; SN[3] = wx; SN[4] = wy; SN[5] = wz;
  fromToN(TQ, 4);
  // lower world = fromTo * upperWorld ; local lower = conj(upperWorld) * lowerWorld
  qmul(TQ, 0, TQ, 4, TQ, 8);
  qconjMul(TQ, 4, TQ, 8, TQ, 0);
  SN[9] = weight;
  slerpN(lq, l * 4, TQ, 4);
  if (lock > 0.001) {
    // End bone keeps its pose Euler as a body-space orientation (e.g. flat foot, vertical knuckle hand).
    // Needs the blended lower world: recompute from the (possibly partial) locals.
    qmul(TQ, 8, q, par * 4, lq, u * 4);
    qmul(TQ, 12, TQ, 8, lq, l * 4);
    eulerAt(TQ, 0, v, e * 3);
    if (e === B.handL) qmul(TQ, 0, TQ, 0, ARM_FIX_L, 0); else if (e === B.handR) qmul(TQ, 0, TQ, 0, ARM_FIX_R, 0);
    qconjMul(TQ, 4, TQ, 12, TQ, 0);
    SN[9] = Math.min(1, lock);
    slerpN(lq, e * 4, TQ, 4);
  }
}

// ---------------------------------------------------------------------------
// Ground probes: points that may touch the ground in any posture
// ---------------------------------------------------------------------------
// [bone, local offset xyz (bind-relative, unit adult), radius]
const PROBES: [number, number, number, number, number][] = [
  [B.hips, 0, -0.07, -0.06, 0.05], [B.hips, 0, 0, 0, 0.11], [B.spine, 0, 0.05, 0, 0.12], [B.chest, 0, 0.1, 0, 0.13], [B.chest, 0, 0.16, -0.02, 0.13],
  [B.head, 0, 0.07, 0.03, 0.075],
  [B.fingL2, 0, 0, 0, 0.016], [B.fingR2, 0, 0, 0, 0.016], [B.fingL2, 0, -0.035, 0, 0.012], [B.fingR2, 0, -0.035, 0, 0.012], [B.handL, 0, -0.05, 0, 0.03], [B.handR, 0, -0.05, 0, 0.03],
  [B.farmL, 0, 0, 0, 0.045], [B.farmR, 0, 0, 0, 0.045], [B.uarmL, 0, 0, 0, 0.06], [B.uarmR, 0, 0, 0, 0.06],
  [B.footL, 0, -0.035, -0.045, 0.022], [B.footR, 0, -0.035, -0.045, 0.022], [B.toeL, 0, -0.01, 0.06, 0.012], [B.toeR, 0, -0.01, 0.06, 0.012],
  [B.shinL, 0, 0, 0.01, 0.05], [B.shinR, 0, 0, 0.01, 0.05],
];
/** Lowest point of the posed body above the body-space ground plane (negative = below). */
export function lowestPoint(fk: FKState, m: Morph): number {
  lowestPointTo(fk, m, AT, 0);
  return AT[0];
}
/** lowestPoint written to out[o]: the form for per-frame callers (a returned number is boxed unless the call is inlined). */
export function lowestPointTo(fk: FKState, m: Morph, out: Float64Array, o: number): void {
  let min = Infinity;
  for (let i = 0; i < PROBES.length; i++) {
    const pr = PROBES[i], bone = pr[0], x = pr[1], y = pr[2], z = pr[3], r = pr[4]; // indexed: no iterator per probe
    const sx = m.scale[bone * 3] * m.size, sy = m.scale[bone * 3 + 1] * m.size, sz = m.scale[bone * 3 + 2] * m.size;
    SN[0] = x * sx; SN[1] = y * sy; SN[2] = z * sz;
    rotN(TV, 6, fk.q, bone * 4);
    const yy = fk.p[bone * 3 + 1] + TV[7] - r * Math.max(sx, sz);
    if (yy < min) min = yy;
  }
  out[o] = min;
}

/** Body-space world position of a point given in a bone's local (bind-aligned) frame, unit scale. */
export function bonePoint(fk: FKState, m: Morph, bone: number, x: number, y: number, z: number, out: Float32Array, o = 0) {
  const s = m.size;
  SN[0] = x * s * m.scale[bone * 3]; SN[1] = y * s * m.scale[bone * 3 + 1]; SN[2] = z * s * m.scale[bone * 3 + 2];
  rotN(out, o, fk.q, bone * 4);
  out[o] += fk.p[bone * 3]; out[o + 1] += fk.p[bone * 3 + 1]; out[o + 2] += fk.p[bone * 3 + 2];
}

// ---------------------------------------------------------------------------
// Skin matrices: world = body transform ∘ FK, packed as 4 RGBA texels per bone
// ---------------------------------------------------------------------------
// One row of the bone texture per animal, four floats to a texel. This is the row ABI: the layout below is the only
// place a texel index is written. Shaders and the layer import ROW and never repeat a number.
/** Version of the row layout. 2: 33 bones, 14 parameter texels, 7 expression texels, 7 reserved for the environment. */
export const ROW_ABI = 2;
/** First parameter texel: the bone matrices fill the texels before it, four per bone. */
export const PARAM_TEXEL = BONE_COUNT * 4;
/**
 * Texel of each block in a row. P0..P7 are what the creature layer has always written (creatures.ts writeParams) and
 * material.ts reads: P0 fur colour and graying; P1 skin colour, mottle and grin; P2 coat (−1 sleek .. 1 on end),
 * swelling or tail tuft, beard, bald; P3 dim, mouth, eyes closed, fade; P4 iris yaw and pitch, brow, lip press; P5 hand
 * and foot pigment, the young iris, the upper lid's droop, upper teeth cover; P6 belly, flank, breath, groomer slot + 1
 * (0 if none); P7 the world-space comb stroke scaled by contact pressure and the supporting palm's pressure, only read
 * while linked. P8..P13 are new in ABI 2 and 0 until their writers land: P8 body-space acceleration and infant rock,
 * P9 local wind and speed slip, P10 wet, mud, dust and (w) old wounds (face.ts woundsOf), P11..P13 the animal's own face
 * (face.ts FACE), the last two written by a front end that draws the coat. A shader term that reads one of them must be exactly neutral at 0. F0..F6 hold the FACS_COUNT
 * expression weights, four to a texel. ENV0..ENV6 belong to the environment and are kept at 0 here.
 */
export const ROW = {
  P0: PARAM_TEXEL, P1: PARAM_TEXEL + 1, P2: PARAM_TEXEL + 2, P3: PARAM_TEXEL + 3, P4: PARAM_TEXEL + 4, P5: PARAM_TEXEL + 5, P6: PARAM_TEXEL + 6, P7: PARAM_TEXEL + 7,
  P8: PARAM_TEXEL + 8, P9: PARAM_TEXEL + 9, P10: PARAM_TEXEL + 10, P11: PARAM_TEXEL + 11, P12: PARAM_TEXEL + 12, P13: PARAM_TEXEL + 13,
  F0: PARAM_TEXEL + 14,
  ENV0: PARAM_TEXEL + 21,
} as const;
/** Expression weights in a row: 26 channels and 2 reserved, in F0..F6. */
export const FACS_COUNT = 28;
/** The expression channels in row order. This order is shared with the asset files, whose `facs` list must equal it. */
export const FACS_NAMES = [
  'AU01_02_browRaise', 'AU06_cheekRaise_L', 'AU06_cheekRaise_R', 'AU09_noseWrinkle', 'AU10_upperLipRaise_L', 'AU10_upperLipRaise_R',
  'AU12_cornerPull_L', 'AU12_cornerPull_R', 'AU16_lowerLipDepress_L', 'AU16_lowerLipDepress_R', 'AU17_chinRaise', 'AU22_lipFunnel',
  'AU24_lipPress', 'AU25_lipsPart', 'AU27_mouthStretch', 'AU28_lipSuck', 'AU160_lowerLipRelax', 'LID_blink_L', 'LID_blink_R',
  'LID_sleepDroop_L', 'LID_sleepDroop_R', 'AU19_tongueProtrude', 'AU26_jawDrop', 'jawLateral', 'earFlick_L', 'earFlick_R',
  'reserved', 'reserved',
] as const;
/** Texels per animal. */
export const ROW_TEXELS = ROW.ENV0 + 7;

// The body frame's origin and ground lift (x, y, z, lift) for the entry points below that take loose numbers.
const AT = new Float64Array(4);
/**
 * Write skin matrices for one animal into a float RGBA row.
 * bodyQ/bodyP: body frame in world; lift: vertical offset in body space (ground snap).
 */
export function writeSkin(fk: FKState, m: Morph, bodyQ: Float32Array, bx: number, by: number, bz: number, lift: number, row: Float32Array, rowOffset: number, pose: Pose) {
  AT[0] = bx; AT[1] = by; AT[2] = bz; AT[3] = lift;
  writeSkinAt(fk, m, bodyQ, AT, row, rowOffset, pose);
}
/**
 * writeSkin with the body's origin and lift read from `at` (x, y, z, lift). The form for per-frame callers: only
 * arrays and integers cross the call, where four loose numbers would each be boxed on the way in.
 */
export function writeSkinAt(fk: FKState, m: Morph, bodyQ: Float32Array, at: Float64Array, row: Float32Array, rowOffset: number, pose: Pose) {
  const size = m.size, bx = at[0], by = at[1], bz = at[2], lift = at[3];
  const v = pose.v;
  for (let i = 0; i < BONE_COUNT; i++) {
    qmul(TQ, 0, bodyQ, 0, fk.q, i * 4);
    const qx = TQ[0], qy = TQ[1], qz = TQ[2], qw = TQ[3];
    SN[0] = fk.p[i * 3]; SN[1] = fk.p[i * 3 + 1] + lift; SN[2] = fk.p[i * 3 + 2];
    rotN(TV, 0, bodyQ, 0);
    const px = TV[0] + bx, py = TV[1] + by, pz = TV[2] + bz;
    let sx = m.scale[i * 3] * size, sy = m.scale[i * 3 + 1] * size, sz = m.scale[i * 3 + 2] * size;
    if (i === B.lipU || i === B.lipL) {
      const f = v[PI.funnel], g = v[PI.grin];
      sx *= 1 - f * 0.22 + g * 0.16; sz *= 1 + f * 0.25;
    }
    const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
    const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2, wx = qw * x2, wy = qw * y2, wz = qw * z2;
    // Rotation columns scaled by bone-local scale.
    const c0x = (1 - (yy + zz)) * sx, c0y = (xy + wz) * sx, c0z = (xz - wy) * sx;
    const c1x = (xy - wz) * sy, c1y = (1 - (xx + zz)) * sy, c1z = (yz + wx) * sy;
    const c2x = (xz + wy) * sz, c2y = (yz - wx) * sz, c2z = (1 - (xx + yy)) * sz;
    const bxj = BIND[i * 3], byj = BIND[i * 3 + 1], bzj = BIND[i * 3 + 2];
    const o = rowOffset + i * 16;
    row[o] = c0x; row[o + 1] = c0y; row[o + 2] = c0z; row[o + 3] = 0;
    row[o + 4] = c1x; row[o + 5] = c1y; row[o + 6] = c1z; row[o + 7] = 0;
    row[o + 8] = c2x; row[o + 9] = c2y; row[o + 10] = c2z; row[o + 11] = 0;
    row[o + 12] = px - (c0x * bxj + c1x * byj + c2x * bzj);
    row[o + 13] = py - (c0y * bxj + c1y * byj + c2y * bzj);
    row[o + 14] = pz - (c0z * bxj + c1z * byj + c2z * bzj);
    row[o + 15] = 1;
  }
}

/** World position + rotation of a bone after writeSkin-style body transform (for props, carry, labels). */
export function boneWorld(fk: FKState, bodyQ: Float32Array, bx: number, by: number, bz: number, lift: number, bone: number, outP: Float32Array, outQ: Float32Array) {
  AT[0] = bx; AT[1] = by; AT[2] = bz; AT[3] = lift;
  boneWorldAt(fk, bodyQ, AT, bone, outP, outQ);
}
/** boneWorld with the body's origin and lift read from `at` (x, y, z, lift): the form for per-frame callers, as writeSkinAt. */
export function boneWorldAt(fk: FKState, bodyQ: Float32Array, at: Float64Array, bone: number, outP: Float32Array, outQ: Float32Array) {
  SN[0] = fk.p[bone * 3]; SN[1] = fk.p[bone * 3 + 1] + at[3]; SN[2] = fk.p[bone * 3 + 2];
  rotN(outP, 0, bodyQ, 0);
  outP[0] += at[0]; outP[1] += at[1]; outP[2] += at[2];
  qmul(outQ, 0, bodyQ, 0, fk.q, bone * 4);
}

export const quat = { fromEuler: eulerToQuat, mul: qmul, rot: qrot, conjMul: qconjMul, fromTo: qFromTo };

// ---------------------------------------------------------------------------
// Grasp: a planted hand or foot turned onto a branch and its digits wrapped round it (Stage AAA G-grasp)
// ---------------------------------------------------------------------------
/** Largest curl of each digit joint (rad): proximal finger, distal finger, toes. A look, not a measured range. */
export const GRASP_MAX = { fing: 1.4, fing2: 1.6, toe: 1.25 } as const;
/** Supports thinner than this (in body sizes) turn the wrist or ankle fully along them; from GRASP_THICK up only the palm or sole faces the bark. */
export const GRASP_THIN = 0.05, GRASP_THICK = 0.2;
/** Largest tip of the palm or sole toward the bark about the knuckle or toe line (rad). A look, not a measured range. */
export const GRASP_PITCH = { hand: 0.6, foot: 0.45 } as const;
/** Slots of a graspSupport input: support axis (unit) xyz, a point on its axis xyz, bark radius, weight, largest wrist turn. */
export const GRASP_IN = { ax: 0, ay: 1, az: 2, cx: 3, cy: 4, cz: 5, radius: 6, weight: 7, maxTurn: 8, /** 1: the hand or foot is laid on the bark, opening what the clip closes further. */ lay: 9, size: 10 } as const;
/** How far a wrist or ankle, a knuckle and a toe bend back to lie on a trunk (rad). A look, not a measured range. */
export const GRASP_OPEN = { end: 0.7, digit: 0.5 } as const;
const GQ = new Float32Array(12), GV = new Float32Array(12);
// Numbers cross the hot calls below in typed scratch, not as arguments or return values: V8 boxes a double passed to
// or returned from a call it does not inline, which would allocate on every planted limb every frame.
// WA: wrap inputs (joint xyz, straight direction xyz, length, axis point xyz, unit axis xyz, radius, limit), result in 15,
// and for a hand or foot laid on a trunk how far the joint may bend back (16, zero otherwise) and the way it curls (17..19).
const WA = new Float64Array(20);
// GS: the digit curl's target angle and weight. GD: a vector (0..2) or a basis, columns X, Y, Z (0..8), for the helpers below.
const GS = new Float64Array(2), GD = new Float64Array(9);

/** qrot with the vector read from v[vo..]: only arrays and integer offsets cross the call. */
function rotA(out: Float32Array, oo: number, q: Float32Array, qo: number, v: Float64Array, vo: number) {
  const x = v[vo], y = v[vo + 1], z = v[vo + 2], qx = q[qo], qy = q[qo + 1], qz = q[qo + 2], qw = q[qo + 3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out[oo] = x + qw * tx + qy * tz - qz * ty;
  out[oo + 1] = y + qw * ty + qz * tx - qx * tz;
  out[oo + 2] = z + qw * tz + qx * ty - qy * tx;
}
/** basisN on the GD basis. */
function basisA(out: Float32Array, o: number) {
  const m00 = GD[0], m10 = GD[1], m20 = GD[2], m01 = GD[3], m11 = GD[4], m21 = GD[5], m02 = GD[6], m12 = GD[7], m22 = GD[8];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    out[o + 3] = 0.25 / s; out[o] = (m21 - m12) * s; out[o + 1] = (m02 - m20) * s; out[o + 2] = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    out[o + 3] = (m21 - m12) / s; out[o] = 0.25 * s; out[o + 1] = (m01 + m10) / s; out[o + 2] = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    out[o + 3] = (m02 - m20) / s; out[o] = (m01 + m10) / s; out[o + 1] = 0.25 * s; out[o + 2] = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    out[o + 3] = (m10 - m01) / s; out[o] = (m02 + m20) / s; out[o + 1] = (m12 + m21) / s; out[o + 2] = 0.25 * s;
  }
}
/** Normalized lerp of q toward b by the weight in t[to]. */
function nlerpA(q: Float32Array, o: number, b: Float32Array, bo: number, t: Float64Array, to: number) {
  const k = t[to], sign = q[o] * b[bo] + q[o + 1] * b[bo + 1] + q[o + 2] * b[bo + 2] + q[o + 3] * b[bo + 3] < 0 ? -k : k, s = 1 - k;
  const x = q[o] * s + b[bo] * sign, y = q[o + 1] * s + b[bo + 1] * sign, z = q[o + 2] * s + b[bo + 2] * sign, w = q[o + 3] * s + b[bo + 3] * sign;
  const len = 1 / Math.sqrt(x * x + y * y + z * z + w * w || 1);
  q[o] = x * len; q[o + 1] = y * len; q[o + 2] = z * len; q[o + 3] = w * len;
}

/** wrapAngle on the WA scratch: writes the joint rotation to WA[15]. */
function wrapScratch(): void {
  const ax = WA[10], ay = WA[11], az = WA[12], r = WA[13], max = WA[14];
  let px = WA[0] - WA[7], py = WA[1] - WA[8], pz = WA[2] - WA[9];
  const pu = px * ax + py * ay + pz * az;
  px -= ax * pu; py -= ay * pu; pz -= az * pu;
  const hx = WA[3], hy = WA[4], hz = WA[5], len = WA[6];
  const hu = hx * ax + hy * ay + hz * az;
  let qx = hx - ax * hu, qy = hy - ay * hu, qz = hz - az * hu;
  const ql = Math.sqrt(qx * qx + qy * qy + qz * qz);
  WA[15] = 0;
  if (ql < 0.3 || !(len > 0)) return;
  qx /= ql; qy /= ql; qz /= ql;
  const l = len * ql;
  // The in-plane direction the curl turns toward: across the axis, on the side of the support's centre.
  let sx = ay * qz - az * qy, sy = az * qx - ax * qz, sz = ax * qy - ay * qx;
  if (sx * px + sy * py + sz * pz > 0) { sx = -sx; sy = -sy; sz = -sz; }
  const A = px * qx + py * qy + pz * qz, Bv = px * sx + py * sy + pz * sz, M = Math.sqrt(A * A + Bv * Bv);
  if (M < 1e-9) return;
  // The segment's end lies inside the cylinder while K·d <= want (|K + l d| <= r); curling lowers K·d from A.
  const want = (r * r - (px * px + py * py + pz * pz) - l * l) / (2 * l);
  if (A <= want) return;
  // K·d(θ) = M cos(θ − φ): the first θ > 0 where it falls to `want`. Out of reach, the segment turns as far as points
  // it nearest the bark (θ = φ + π) and no further: a hand held off a trunk does not clench into a fist.
  const phi = Math.atan2(Bv, A), TAU = 2 * Math.PI;
  if (want <= -M) { let t = (phi + Math.PI) % TAU; if (t < 0) t += TAU; WA[15] = Math.min(max, t); return; }
  const spread = Math.acos(want / M);
  let t1 = (phi - spread) % TAU, t2 = (phi + spread) % TAU;
  if (t1 < 0) t1 += TAU;
  if (t2 < 0) t2 += TAU;
  WA[15] = Math.min(max, t1, t2);
}
const LAY_STEP = 0.07;
/**
 * The turn that lays a segment on the bark, into WA[15]: from its straight direction toward the palm or sole (at most
 * WA[14]) when its end is off the bark, back out of it (at most WA[16]) when it is inside. wrapScratch turns it in the
 * plane across the support; a climber's fingers and toes point up the trunk, so here it turns about its own joint.
 */
function layScratch(): void {
  const ax = WA[10], ay = WA[11], az = WA[12], l = WA[6], r2 = WA[13] * WA[13];
  let kx = WA[0] - WA[7], ky = WA[1] - WA[8], kz = WA[2] - WA[9], hx = WA[3], hy = WA[4], hz = WA[5], cx = WA[17], cy = WA[18], cz = WA[19];
  let u = kx * ax + ky * ay + kz * az; kx -= ax * u; ky -= ay * u; kz -= az * u;
  u = hx * ax + hy * ay + hz * az; hx = (hx - ax * u) * l; hy = (hy - ay * u) * l; hz = (hz - az * u) * l;
  u = cx * ax + cy * ay + cz * az; cx = (cx - ax * u) * l; cy = (cy - ay * u) * l; cz = (cz - az * u) * l;
  let x = kx + hx, y = ky + hy, z = kz + hz, was = x * x + y * y + z * z - r2;
  const side = was > 0 ? 1 : -1, limit = side > 0 ? WA[14] : WA[16];
  let best = Math.abs(was), at = 0;
  for (let t = LAY_STEP; t < limit + LAY_STEP; t += LAY_STEP) {
    const a = Math.min(t, limit), c = Math.cos(a), n = side * Math.sin(a);
    x = kx + hx * c + cx * n; y = ky + hy * c + cy * n; z = kz + hz * c + cz * n;
    const now = x * x + y * y + z * z - r2;
    if (now * side <= 0) { at = a - LAY_STEP * now / (now - was); break; }
    // (Out of reach it turns as far as brings it nearest, and no further.)
    if (Math.abs(now) < best) { best = Math.abs(now); at = a; }
    was = now;
  }
  WA[15] = side * Math.max(0, at);
}
/** The way a segment curls about its joint's +X, from its straight direction in GD[0..2] (bone space, frame q[qo..]), into WA[17..19]. */
function curlWay(q: Float32Array, qo: number): void {
  const y = GD[1], z = GD[2];
  GD[0] = 0; GD[1] = -z; GD[2] = y;
  rotA(GV, 0, q, qo, GD, 0);
  WA[17] = GV[0]; WA[18] = GV[1]; WA[19] = GV[2];
}

/** Wrap inputs from a joint position at p[po..] and the straight direction in GV[6..8]; the length is already in WA[6]. */
function wrapFrom(p: Float32Array, po: number) {
  WA[0] = p[po]; WA[1] = p[po + 1]; WA[2] = p[po + 2]; WA[3] = GV[6]; WA[4] = GV[7]; WA[5] = GV[8];
}

/**
 * Joint rotation (rad, about the digit's local +X, which curls toward the palm or sole) that brings the end of a segment
 * of length `len` from joint `k` onto a cylinder of radius `r` about the line (c, unit axis a), starting from the
 * segment's straight direction h (unit). Measured in the plane across the axis. 0 when the straight segment already
 * reaches into the cylinder; out of reach, the turn that brings its end nearest the bark. At most `max`. Pure.
 */
export function wrapAngle(kx: number, ky: number, kz: number, hx: number, hy: number, hz: number, len: number,
  cx: number, cy: number, cz: number, ax: number, ay: number, az: number, r: number, max: number): number {
  WA[0] = kx; WA[1] = ky; WA[2] = kz; WA[3] = hx; WA[4] = hy; WA[5] = hz; WA[6] = len;
  WA[7] = cx; WA[8] = cy; WA[9] = cz; WA[10] = ax; WA[11] = ay; WA[12] = az; WA[13] = r; WA[14] = max;
  wrapScratch();
  return WA[15];
}

/** Recompute one bone's body-space rotation and position from its parent and its local rotation (FK for one link). */
function relink(fk: FKState, m: Morph, bone: number) {
  const par = PARENT[bone], ls = m.len[par] * m.size, q = fk.q, p = fk.p;
  GD[0] = OFFSET[bone * 3] * ls; GD[1] = OFFSET[bone * 3 + 1] * ls; GD[2] = OFFSET[bone * 3 + 2] * ls;
  rotA(GV, 0, q, par * 4, GD, 0);
  p[bone * 3] = p[par * 3] + GV[0]; p[bone * 3 + 1] = p[par * 3 + 1] + GV[1]; p[bone * 3 + 2] = p[par * 3 + 2] + GV[2];
  qmul(q, bone * 4, q, par * 4, fk.localQ, bone * 4);
}

/** The fingers' second joint and their tips, as setFingers left them (body space). */
export const FINGERS = new Float64Array(6);
/** Sets a hand's fingers to `k` of the bend in `bend` (two rotations, knuckle then middle joint): 1 as they were, 0 straight, below 0 bent back. */
export function setFingers(fk: FKState, m: Morph, side: 0 | 1, bend: Float32Array, k: Float64Array, ko: number): void {
  const { q, p, localQ: lq } = fk;
  for (let n = 0; n < 2; n++) {
    const bone = side ? n ? B.fingR2 : B.fingR : n ? B.fingL2 : B.fingL, o = bone * 4, i = n * 4;
    const x = bend[i], y = bend[i + 1], z = bend[i + 2], sin = Math.sqrt(x * x + y * y + z * z);
    const half = Math.atan2(sin, bend[i + 3]) * k[ko], f = sin > 1e-6 ? Math.sin(half) / sin : k[ko];
    lq[o] = x * f; lq[o + 1] = y * f; lq[o + 2] = z * f; lq[o + 3] = Math.cos(half);
    relink(fk, m, bone);
  }
  const f2 = side ? B.fingR2 : B.fingL2, x = OFFSET[f2 * 3], y = OFFSET[f2 * 3 + 1], z = OFFSET[f2 * 3 + 2], l = 0.04 * m.size / Math.sqrt(x * x + y * y + z * z);
  GD[0] = x * l; GD[1] = y * l; GD[2] = z * l;
  rotA(GV, 0, q, f2 * 4, GD, 0);
  for (let i = 0; i < 3; i++) { FINGERS[i] = p[f2 * 3 + i]; FINGERS[3 + i] = p[f2 * 3 + i] + GV[i]; }
}

/** Curl one digit bone toward GS[0] about its local +X by weight GS[1], keeping any larger curl the pose already has unless the hand is laid on. */
function curlDigit(fk: FKState, m: Morph, bone: number) {
  const lq = fk.localQ, o = bone * 4;
  // The pose's own curl about X (grip, relaxed hands): never straighten a digit the clip already closes further.
  const target = WA[16] > 0 ? GS[0] : Math.max(GS[0], 2 * Math.atan2(lq[o], lq[o + 3]));
  GQ[8] = Math.sin(target / 2); GQ[9] = 0; GQ[10] = 0; GQ[11] = Math.cos(target / 2);
  nlerpA(lq, o, GQ, 8, GS, 1);
  relink(fk, m, bone);
}

/**
 * Turn a planted hand or foot onto its support and wrap its digits round it, after IK has placed the wrist or ankle.
 * `g` from slot `o` holds the support (GRASP_IN): in body space (the FK frame, metres), the line through a point (cx, cy,
 * cz) along the unit axis (ax, ay, az) with bark radius `radius`, then the grasp's weight and the largest turn of the
 * wrist or ankle (rad). On a thin support (GRASP_THIN body sizes and under) the knuckle or toe line lies along the axis
 * and the palm or sole faces its centre; on a trunk-thick one (GRASP_THICK and over) only the palm or sole turns to
 * face it. The turn is limited so a clip's wrist never snaps, then the palm or sole tips toward the bark about its
 * knuckle or toe line (GRASP_PITCH) and the fingers (two segments) or toes close until they meet it. Only rotations
 * change: the wrist and ankle stay where IK put them, so reach, seat height and the limb's contact lock are untouched.
 * With `lay` the digits take the bark's shape whatever the clip has them do: a climber's closed grip opens on a trunk its
 * hand cannot go round, where the fist went 5 to 9 cm into the wood.
 * Returns false (and changes nothing) when the end bone is not at the support's surface. Allocation-free.
 */
export function graspSupport(fk: FKState, m: Morph, limb: number, g: Float64Array, o = 0): boolean {
  const ax = g[o], ay = g[o + 1], az = g[o + 2], cx = g[o + 3], cy = g[o + 4], cz = g[o + 5];
  const radius = g[o + 6], weight = g[o + 7], maxTurn = g[o + 8];
  if (!(weight > 0.001) || !(radius > 0)) return false;
  const def = LIMBS[limb], e = def.end, par = def.lower, hand = limb < 2, s = m.size, q = fk.q, p = fk.p;
  const ex = p[e * 3], ey = p[e * 3 + 1], ez = p[e * 3 + 2];
  let nx = cx - ex, ny = cy - ey, nz = cz - ez;
  const nu = nx * ax + ny * ay + nz * az;
  nx -= ax * nu; ny -= ay * nu; nz -= az * nu;
  const dist = Math.sqrt(nx * nx + ny * ny + nz * nz);
  // The wrist or ankle sits a hand's thickness off the bark (creatures.ts pads 0.05 to 0.06 body sizes).
  if (!(dist > 1e-6) || dist < radius - 0.02 * s || dist > radius + 0.16 * s) return false;
  nx /= dist; ny /= dist; nz /= dist;
  // Current knuckle/toe line (local +X) and how far along the axis it should turn for this thickness.
  qrot(GV, 3, q, e * 4, 1, 0, 0);
  const t = Math.max(0, Math.min(1, (radius / s - GRASP_THIN) / (GRASP_THICK - GRASP_THIN)));
  const thin = 1 - t * t * (3 - 2 * t);
  const sign = GV[3] * ax + GV[4] * ay + GV[5] * az < 0 ? -1 : 1;
  let xx = GV[3] * (1 - thin) + ax * sign * thin, xy = GV[4] * (1 - thin) + ay * sign * thin, xz = GV[5] * (1 - thin) + az * sign * thin;
  const xd = xx * nx + xy * ny + xz * nz;
  xx -= nx * xd; xy -= ny * xd; xz -= nz * xd;
  const xl = Math.sqrt(xx * xx + xy * xy + xz * xz);
  if (xl < 1e-4) return false;
  xx /= xl; xy /= xl; xz /= xl;
  // Palm (local −Z) or sole (local −Y) toward the centre: the target basis, columns X, Y, Z.
  GD[0] = xx; GD[1] = xy; GD[2] = xz;
  if (hand) {
    const zx = -nx, zy = -ny, zz = -nz;
    GD[3] = zy * xz - zz * xy; GD[4] = zz * xx - zx * xz; GD[5] = zx * xy - zy * xx; GD[6] = zx; GD[7] = zy; GD[8] = zz;
  } else {
    const yx = -nx, yy = -ny, yz = -nz;
    GD[3] = yx; GD[4] = yy; GD[5] = yz; GD[6] = xy * yz - xz * yy; GD[7] = xz * yx - xx * yz; GD[8] = xx * yy - xy * yx;
  }
  basisA(GQ, 0);
  // Limit the turn: blend toward the target by weight, and no further than maxTurn.
  const eo = e * 4;
  const dot = Math.min(1, Math.abs(q[eo] * GQ[0] + q[eo + 1] * GQ[1] + q[eo + 2] * GQ[2] + q[eo + 3] * GQ[3]));
  const angle = 2 * Math.acos(dot);
  GS[1] = weight * (angle > maxTurn ? maxTurn / angle : 1);
  GQ[4] = q[eo]; GQ[5] = q[eo + 1]; GQ[6] = q[eo + 2]; GQ[7] = q[eo + 3];
  nlerpA(GQ, 4, GQ, 0, GS, 1);
  // Then the palm or sole tips toward the bark about its knuckle or toe line, so the knuckles or the ball of the foot
  // come down onto a thin branch instead of the rigid palm sticking out past it (at most GRASP_PITCH).
  WA[7] = cx; WA[8] = cy; WA[9] = cz; WA[10] = ax; WA[11] = ay; WA[12] = az;
  const f1 = limb === LIMB.armL ? B.fingL : limb === LIMB.armR ? B.fingR : limb === LIMB.legL ? B.toeL : B.toeR;
  const cl = Math.sqrt(OFFSET[f1 * 3] * OFFSET[f1 * 3] + OFFSET[f1 * 3 + 1] * OFFSET[f1 * 3 + 1] + OFFSET[f1 * 3 + 2] * OFFSET[f1 * 3 + 2]);
  GD[0] = OFFSET[f1 * 3] / cl; GD[1] = OFFSET[f1 * 3 + 1] / cl; GD[2] = OFFSET[f1 * 3 + 2] / cl;
  rotA(GV, 9, GQ, 4, GD, 0);
  WA[0] = ex; WA[1] = ey; WA[2] = ez; WA[3] = GV[9]; WA[4] = GV[10]; WA[5] = GV[11]; WA[6] = cl * m.len[e] * s;
  WA[13] = radius + (hand ? 0.03 : 0.035) * s; WA[14] = hand ? GRASP_PITCH.hand : GRASP_PITCH.foot;
  const lay = g[o + 9] > 0;
  WA[16] = lay ? GRASP_OPEN.end : 0;
  if (lay) { curlWay(GQ, 4); layScratch(); } else wrapScratch();
  const pitch = weight * WA[15];
  GQ[8] = Math.sin(pitch / 2); GQ[9] = 0; GQ[10] = 0; GQ[11] = Math.cos(pitch / 2);
  qmul(GQ, 4, GQ, 4, GQ, 8);
  // NaN or ±Infinity anywhere leaves x − x non-zero. (Not Number.isFinite: Chrome boxed its double argument here.)
  const qsum = GQ[4] + GQ[5] + GQ[6] + GQ[7];
  if (!(qsum - qsum === 0)) return false;
  qconjMul(fk.localQ, eo, q, par * 4, GQ, 4);
  q[eo] = GQ[4]; q[eo + 1] = GQ[5]; q[eo + 2] = GQ[6]; q[eo + 3] = GQ[7];
  // Digits close onto the bark: the digit's axis runs about one digit radius off it.
  WA[13] = radius + 0.011 * s;
  GS[1] = weight;
  if (lay) WA[16] = GRASP_OPEN.digit;
  relink(fk, m, f1);
  if (hand) {
    const f2 = limb === LIMB.armL ? B.fingL2 : B.fingR2;
    // Straight continuation of the palm through the knuckle, the proximal segment's length, then the fingertip's.
    const l1 = Math.sqrt(OFFSET[f2 * 3] * OFFSET[f2 * 3] + OFFSET[f2 * 3 + 1] * OFFSET[f2 * 3 + 1] + OFFSET[f2 * 3 + 2] * OFFSET[f2 * 3 + 2]);
    GD[0] = OFFSET[f2 * 3] / l1; GD[1] = OFFSET[f2 * 3 + 1] / l1; GD[2] = OFFSET[f2 * 3 + 2] / l1;
    rotA(GV, 6, q, eo, GD, 0);
    WA[6] = l1 * m.len[f1] * s; wrapFrom(p, f1 * 3);
    WA[14] = GRASP_MAX.fing;
    if (lay) { curlWay(q, eo); layScratch(); } else wrapScratch();
    GS[0] = WA[15];
    curlDigit(fk, m, f1);
    relink(fk, m, f2);
    GD[0] = OFFSET[f2 * 3] / l1; GD[1] = OFFSET[f2 * 3 + 1] / l1; GD[2] = OFFSET[f2 * 3 + 2] / l1;
    rotA(GV, 6, q, f1 * 4, GD, 0);
    WA[6] = 0.04 * s; wrapFrom(p, f2 * 3);
    WA[14] = GRASP_MAX.fing2;
    if (lay) { curlWay(q, f1 * 4); layScratch(); } else wrapScratch();
    GS[0] = WA[15];
    curlDigit(fk, m, f2);
  } else {
    // The toes run forward and a little down from their joint (body.ts toe cones), about 5 cm at adult size.
    GD[0] = 0; GD[1] = -0.2; GD[2] = 0.98;
    rotA(GV, 6, q, eo, GD, 0);
    WA[6] = 0.05 * s; wrapFrom(p, f1 * 3);
    WA[14] = GRASP_MAX.toe;
    if (lay) { curlWay(q, eo); layScratch(); } else wrapScratch();
    GS[0] = WA[15];
    curlDigit(fk, m, f1);
  }
  return true;
}
