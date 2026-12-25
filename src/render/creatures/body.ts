// Procedural chimpanzee body mesh. The bind-pose body is a signed distance
// field made of anatomical primitives (skull, prognathic muzzle, brow torus,
// cup ears, funnel ribcage, long arms, curled fingers, prehensile feet),
// smooth-unioned and polygonized once with surface nets. Skin weights and
// surface regions (bare skin, eyes, lips, swelling, tuft, graying, balding,
// mouth seam) come from each primitive's proximity, so joints bend smoothly and
// one shared mesh serves every individual; per-individual differences come from
// bone scales and shader parameters.
import * as THREE from 'three';
import { FINGER_X, TOE_X, digitGeometry, hangArm } from './limbs';
import { B, BONE_COUNT, PARENT, abductArm, joint, type BoneName } from './rig';

type V3 = [number, number, number];
interface Prim {
  kind: 0 | 1 | 2 | 3;      // 0 ellipsoid, 1 round cone, 2 brow shelf, 3 tube (round cones along a polyline, hard-joined)
  sub: boolean;             // smooth subtraction
  bone: number;
  a: V3; b: V3; r: V3; ra: number; rb: number;
  rot: Float32Array | null; // world→local 3×3 (row-major) for ellipsoids
  k: number;                // blend radius
  skin: number; eye: number; lip: number;
  shag: number;             // fur clump amplitude (m)
  sigma: number;            // skin-weight falloff (m)
  min: V3; max: V3;         // AABB including blend margin
  pts?: Float32Array;       // kind 3: x, y, z, radius per node
}
interface Mask { name: MaskName; c: V3; r: V3; f: number; }
type MaskName = 'face' | 'bald' | 'beard' | 'gray' | 'tuft' | 'swell' | 'back' | 'mouth' | 'palm';

/**
 * Bind-space landmarks the material paints from (material.ts) and the tests check (tests/render-body.test.ts). Left
 * side; the right is the mirror image in x.
 */
/** Eyeball: centre and radius of the primitive below (the coarser levels thicken it sideways; the paint does not). */
export const EYE = { c: [0.0265, 1.1575, 0.1115] as V3, r: 0.0124 };
/** Ear plate: centre, radii (thickness, height, depth) and its turn about Y; `concha` is the painted hollow on its outer face (plate-local offset and radii; stylization, no measurement). */
export const EAR = { c: [0.082, 1.146, 0.03] as V3, r: [0.0095, 0.034, 0.028] as V3, rotY: -0.72, concha: { c: [-0.002, 0.0012] as [number, number], r: [0.021, 0.016] as [number, number] } };
/**
 * Sexual swelling and the infant's white tail tuft, as region masks on the pelvis. The swelling is anogenital skin and
 * the tuft is on the rump (docs/research.md, "Addendum: W3 body defects", shefferly2005 [L]), so both sit low on the
 * back of the pelvis: with the hips pitched 1.1 rad in the knuckle-walking stance (poses.ts quadStance) the swelling
 * faces backward about level with the hip joint and the tuft lies above it at the tail-bone. Where exactly, and how
 * large, is a stylization, not a measurement: the swelling's mask keeps its width and about its volume (an ellipsoid
 * of 384 cc against 366 cc; its other two radii were evened out for the slanted surface it now lies on) and the
 * tuft's radii are unchanged.
 */
export const SWELL = { c: [0, 0.53, -0.085] as V3, r: [0.052, 0.042, 0.042] as V3 };
export const TUFT = { c: [0, 0.572, -0.122] as V3, r: [0.028, 0.035, 0.03] as V3 };

const mirrorBone = (bone: BoneName): number => {
  if (bone.endsWith('L')) return B[(bone.slice(0, -1) + 'R') as BoneName];
  if (bone.endsWith('L2')) return B[(bone.slice(0, -2) + 'R2') as BoneName];
  return B[bone];
};

interface PrimOpts { k?: number; skin?: number; eye?: number; lip?: number; shag?: number; sigma?: number; rotY?: number; rotX?: number; rotZ?: number; sub?: boolean; }
function rotMatrix(rx: number, ry: number, rz: number): Float32Array {
  const m = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(rx, ry, rz, 'XYZ'));
  const e = m.elements; // column-major; world→local = transpose
  return Float32Array.from([e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10]]);
}

/** Mesh spacing (m) at and under which a level is the hero portrait level (creatures.ts LOD_RES[3] is 9 mm). */
export const HERO_SPACING = 0.0101;
/**
 * Stage AAA (L), hero level only: rounder brow edges and a softer join to the forehead, a smoother cheek-to-jaw line and
 * chin, and a raised rim (helix) along the back and top of the solid ear plate. A stylization; the coarser levels and
 * every landmark (EYE, EAR) are unchanged.
 */
export const HERO_FACE = { browRound: 0.0085, browBlend: 0.016, jawBlend: 0.026, cheekBlend: 0.028, lipBlend: 0.011,
  /** Helix: the rim's centre line in the plate's own frame (fraction of its height and depth radii, outward offset in
   * m), its tube radius (m) at the top and at the lobe, and the arc it covers (rad from the top, positive toward the back). */
  helix: { at: 0.8, out: 0.0032, r0: 0.0056, r1: 0.0046, from: -0.55, to: 2.5, segments: 5 } } as const;

function buildPrims(lo: boolean, hero = false, sculpt = false, portrait = false, vault = portrait, limbs = false): { prims: Prim[]; masks: Mask[] } {
  const prims: Prim[] = [];
  const masks: Mask[] = [];
  const thin = lo ? 1.45 : 1; // thicken fine features at coarse resolution so they survive
  function add(p: Prim, mirror: boolean, boneName: BoneName) {
    prims.push(p);
    if (mirror) {
      const m: Prim = { ...p, a: [-p.a[0], p.a[1], p.a[2]], b: [-p.b[0], p.b[1], p.b[2]], bone: mirrorBone(boneName), min: [0, 0, 0], max: [0, 0, 0] };
      if (p.rot) {
        // Mirror across X: M' = S M S with S = diag(-1,1,1).
        const r = p.rot;
        m.rot = Float32Array.from([r[0], -r[1], -r[2], -r[3], r[4], r[5], -r[6], r[7], r[8]]);
      }
      if (p.pts) { m.pts = p.pts.slice(); for (let i = 0; i < m.pts.length; i += 4) m.pts[i] = -m.pts[i]; }
      prims.push(m);
    }
  }
  const ARM = new Set<BoneName>(['farmL', 'handL', 'fingL', 'fingL2']);
  const armify = (bone: BoneName, p: V3): V3 => (ARM.has(bone) || (bone === 'uarmL' && p[1] < 0.9) ? abductArm(p) : p);
  function ell(bone: BoneName, c: V3, r: V3, o: PrimOpts = {}, mirror = false) {
    c = armify(bone, c);
    const rot = o.rotX || o.rotY || o.rotZ ? rotMatrix(o.rotX ?? 0, o.rotY ?? 0, o.rotZ ?? 0) : null;
    add({ kind: 0, sub: !!o.sub, bone: B[bone], a: c, b: c, r, ra: 0, rb: 0, rot, k: o.k ?? 0.03, skin: o.skin ?? 0, eye: o.eye ?? 0, lip: o.lip ?? 0, shag: o.shag ?? 0, sigma: o.sigma ?? 0.016, min: [0, 0, 0], max: [0, 0, 0] }, mirror, bone);
  }
  function cone(bone: BoneName, a: V3, b: V3, ra: number, rb: number, o: PrimOpts = {}, mirror = false) {
    a = armify(bone, a); b = armify(bone, b);
    add({ kind: 1, sub: !!o.sub, bone: B[bone], a, b, r: [0, 0, 0], ra, rb, rot: null, k: o.k ?? 0.03, skin: o.skin ?? 0, eye: o.eye ?? 0, lip: o.lip ?? 0, shag: o.shag ?? 0, sigma: o.sigma ?? 0.016, min: [0, 0, 0], max: [0, 0, 0] }, mirror, bone);
  }
  /** A tube through nodes (radius per node): its segments join with a hard minimum, so the chain has no smooth-union
   * beads at the joints; the tube as a whole blends into the body with k. */
  function tube(bone: BoneName, nodes: V3[], radii: number[], o: PrimOpts = {}, mirror = false) {
    const pts = new Float32Array(nodes.length * 4);
    nodes.forEach((n, i) => { const q = armify(bone, n); pts.set([q[0], q[1], q[2], radii[i]], i * 4); });
    add({ kind: 3, sub: !!o.sub, bone: B[bone], a: [pts[0], pts[1], pts[2]], b: [pts[0], pts[1], pts[2]], r: [0, 0, 0], ra: 0, rb: 0, rot: null, k: o.k ?? 0.03, skin: o.skin ?? 0, eye: o.eye ?? 0, lip: o.lip ?? 0, shag: o.shag ?? 0, sigma: o.sigma ?? 0.016, min: [0, 0, 0], max: [0, 0, 0], pts }, mirror, bone);
  }
  const J = joint;
  // --- Torso: lean, funnel-shaped ribcage, sloping trapezius, no waist.
  ell('hips', [0, 0.625, -0.035], [0.12, 0.102, 0.1], { k: 0.05, shag: 0.007, sigma: 0.03 });
  ell('hips', [0.054, 0.594, -0.074], [0.066, 0.07, 0.056], { k: 0.04, shag: 0.006 }, true);
  ell('spine', [0, 0.745, 0.008], [0.127, 0.108, 0.114], { k: 0.06, shag: 0.007, sigma: 0.024 });
  ell('chest', [0, 0.865, 0.006], [0.13, 0.112, 0.11], { k: 0.06, shag: 0.008, sigma: 0.024 });
  ell('chest', [0, 0.948, 0.012], [0.124, 0.08, 0.097], { k: 0.05, shag: 0.007, sigma: 0.03 });
  ell('chest', [0, 0.93, -0.046], [0.114, 0.1, 0.076], { k: 0.05, shag: 0.009, sigma: 0.03 });
  ell('chest', [0, 0.996, -0.034], [0.134, 0.056, 0.068], { k: 0.05, shag: 0.009, sigma: 0.03 });
  ell('clavL', [0.142, 0.99, -0.022], [0.058, 0.05, 0.058], { k: 0.04, shag: 0.01 }, true);
  // --- Neck and head. Short neck, head carried forward, low vault, no crest.
  cone('neck', [0, 1.02, -0.035], [0, 1.108, -0.004], 0.076, 0.06, { k: 0.05, shag: 0.008, sigma: 0.025 });
  if (vault) {
    // A long low vault that slopes back from the brow, and flat cheeks: their fullness is fur.
    ell('head', [0, 1.1655, 0.001], [0.066, 0.0575, 0.081], { k: 0.03, shag: 0.004, sigma: 0.02 });
    ell('head', [0, 1.144, 0.062], [0.055, 0.050, 0.049], { k: 0.025, sigma: 0.015 });
    ell('head', [0.042, 1.134, 0.063], [0.0245, 0.027, 0.031], { k: 0.02, skin: 0.35, sigma: 0.012 }, true);
  } else {
    ell('head', [0, 1.172, 0.004], [0.066, 0.064, 0.078], { k: 0.03, shag: 0.004, sigma: 0.02 });
    ell('head', [0, 1.146, 0.064], [0.056, 0.054, 0.048], { k: 0.025, sigma: 0.015 });
    ell('head', [0.044, 1.128, 0.07], [0.027, 0.03, 0.032], { k: 0.02, skin: 0.35, sigma: 0.012 }, true);
  }
  if (portrait) addPortrait(prims, ell, cone, tube);
  else {
  // One bilateral shelf. A smooth union of mirrored halves would fill the notch at x = 0.
  const brow: V3 = [0, vault ? 1.178 : 1.185, 0.105];
  // (ra carries the shelf's edge rounding: the hero level rounds it more, HERO_FACE.)
  add({ kind: 2, sub: false, bone: B.brow, a: brow, b: brow, r: [0.053, 0.013 * thin, 0.019 * thin],
    ra: hero ? (sculpt ? HERO_SCULPT.browRound : HERO_FACE.browRound) : 0, rb: 0, rot: null, k: hero ? (sculpt ? HERO_SCULPT.browBlend : HERO_FACE.browBlend) : 0.012, skin: 1, eye: 0, lip: 0, shag: 0, sigma: 0.008,
    min: [0, 0, 0], max: [0, 0, 0] }, false, 'brow');
  ell('head', [0.027, 1.158, 0.126], [0.0175, 0.013, 0.014], { sub: true, k: 0.006, sigma: 0.01 }, true);
  ell('head', EYE.c, [EYE.r * thin, EYE.r * thin, EYE.r], { k: 0.003, eye: 1, skin: 1, sigma: 0.004 }, true);
  // Narrow nose bridge dropping to a small, flat nose.
  ell('head', [0, 1.148, 0.118], [0.014, 0.022, 0.014], { k: 0.012, skin: 1, sigma: 0.01 });
  ell('head', [0, 1.131, 0.136], [0.019, 0.0095, 0.0105], { k: 0.01, skin: 1, sigma: 0.008 });
  // Prognathic muzzle: broad, flat-fronted, with a long mobile upper lip.
  ell('lipU', [0, 1.11, 0.116], [0.046, 0.034, 0.032], { k: 0.02, skin: 1, lip: 0.1, sigma: 0.01 });
  ell('lipU', [0, 1.1, 0.137], [0.044, 0.019, 0.015], { k: 0.012, skin: 1, lip: 0.9, sigma: 0.007 });
  ell('lipL', [0, 1.0845, 0.133], [0.037, 0.011, 0.016], { k: hero ? HERO_FACE.lipBlend : 0.008, skin: 1, lip: 1, sigma: 0.006 });
  ell('jaw', [0, 1.081, 0.104], [0.042, 0.026, 0.045], { k: hero ? HERO_FACE.jawBlend : 0.02, skin: 0.8, sigma: 0.01 });
  cone('jaw', [0.047, 1.122, 0.046], [0.033, 1.084, 0.098], 0.02, 0.016, { k: hero ? HERO_FACE.cheekBlend : 0.02, skin: 0.3, sigma: 0.012 }, true);
  // Mouth line groove so the lips read even when closed.
  // (The sculpted hero resolves the true groove, which at 3.2 mm drew a slot: it cuts a parting line instead, HERO_SCULPT.lipSeam.)
  if (!sculpt) cone('lipU', [-0.034, 1.0905, 0.151], [0.034, 1.0905, 0.151], 0.0032, 0.0032, { sub: true, k: 0.004, sigma: 0.004 });
  // Large, protruding cup ears at eye level — the quickest cue that this is not a gorilla. The plate is solid: a
  // concha cut into it left a wall thinner than the mesh spacing, which surface nets drew as a hole through the ear
  // (W3). The hollow is painted in the material instead (EAR below; a stylization).
  ell('earL', EAR.c, [EAR.r[0] * thin, EAR.r[1], EAR.r[2]], { k: 0.01, skin: 1, rotY: EAR.rotY, sigma: 0.006 }, true);
  if (hero) {
    // The helix: a tube along the plate's rim from just in front of its top, over it and down its back to the lobe,
    // standing proud of the outer face. Only added material, so the plate stays solid (no wall can thin to a hole).
    const hx = HERO_FACE.helix, ax = [Math.cos(EAR.rotY), 0, -Math.sin(EAR.rotY)], az = [Math.sin(EAR.rotY), 0, Math.cos(EAR.rotY)];
    const rim = (t: number): V3 => {
      const phi = hx.from + (hx.to - hx.from) * t, u = Math.cos(phi) * EAR.r[1] * hx.at, w = -Math.sin(phi) * EAR.r[2] * hx.at;
      return [EAR.c[0] + ax[0] * hx.out + az[0] * w, EAR.c[1] + u, EAR.c[2] + ax[2] * hx.out + az[2] * w];
    };
    if (sculpt) {
      // The sculpted hero: one hard-joined tube over twice the nodes (the smooth union of the cones put beads on the rim).
      const n = hx.segments * 3, nodes: V3[] = [], radii: number[] = [];
      for (let i = 0; i <= n; i++) { nodes.push(rim(i / n)); radii.push(hx.r0 + (hx.r1 - hx.r0) * (i / n)); }
      tube('earL', nodes, radii, { k: 0.004, skin: 1, sigma: 0.005 }, true);
    } else for (let i = 0; i < hx.segments; i++) {
      const t0 = i / hx.segments, t1 = (i + 1) / hx.segments;
      cone('earL', rim(t0), rim(t1), hx.r0 + (hx.r1 - hx.r0) * t0, hx.r0 + (hx.r1 - hx.r0) * t1, { k: 0.004, skin: 1, sigma: 0.005 }, true);
    }
  }
  }
  // --- Arms: long, with powerful forearms.
  ell('uarmL', [0.184, 0.966, -0.022], [0.066, 0.074, 0.068], { k: 0.035, shag: 0.012 }, true);
  cone('uarmL', [0.186, 0.968, -0.024], [0.222, 0.732, -0.035], 0.058, 0.045, { k: 0.03, shag: 0.011 }, true);
  ell('uarmL', [0.2, 0.86, -0.018], [0.052, 0.085, 0.055], { k: 0.03, shag: 0.01 }, true);
  cone('farmL', [0.222, 0.722, -0.035], [0.238, 0.476, -0.024], 0.049, 0.033, { k: 0.03, shag: 0.009 }, true);
  ell('farmL', [0.226, 0.655, -0.028], [0.05, 0.08, 0.049], { k: 0.03, shag: 0.008 }, true);
  if (limbs) addLimbs(cone, ell);
  else {
  // Hands: hairy back, bare palm (palm faces -Z in bind), short thumb.
  ell('handL', [0.242, 0.406, -0.015], [0.033, 0.056, 0.014], { k: 0.012, skin: 0.35, sigma: 0.01 }, true);
  ell('handL', [0.242, 0.406, -0.029], [0.032, 0.055, 0.013], { k: 0.012, skin: 1, sigma: 0.01 }, true);
  cone('handL', [0.216, 0.432, -0.03], [0.207, 0.386, -0.037], 0.011 * thin, 0.009 * thin, { k: 0.01, skin: 1, sigma: 0.008 }, true);
  // Fingers: proximal and middle/distal segments so hands can knuckle-walk, grasp and beg.
  const fingerX = [-0.022, -0.0075, 0.0075, 0.022];
  const fingerTip = [0.272, 0.262, 0.265, 0.276];
  for (let f = 0; f < 4; f++) {
    const x = 0.244 + fingerX[f];
    const mid = 0.308 + (fingerTip[f] - 0.265) * 0.5;
    cone('fingL', [x, 0.36, -0.022], [x, mid, -0.024], 0.0108 * thin, 0.0096 * thin, { k: lo ? 0.012 : 0.006, skin: 0.7, sigma: 0.006 }, true);
    cone('fingL2', [x, mid, -0.024], [x, fingerTip[f], -0.026], 0.0094 * thin, 0.0082 * thin, { k: lo ? 0.012 : 0.006, skin: 1, sigma: 0.006 }, true);
  }
  }
  // --- Legs: short, with prehensile feet and an opposable hallux.
  cone('thighL', [0.087, 0.585, -0.026], [0.094, 0.345, -0.004], 0.077, 0.053, { k: 0.04, shag: 0.009 }, true);
  ell('thighL', [0.091, 0.49, -0.004], [0.066, 0.105, 0.068], { k: 0.035, shag: 0.009 }, true);
  cone('shinL', [0.094, 0.33, 0], [0.094, 0.1, -0.02], 0.05, 0.032, { k: 0.03, shag: 0.006 }, true);
  ell('shinL', [0.094, 0.25, -0.022], [0.047, 0.08, 0.048], { k: 0.03, shag: 0.006 }, true);
  if (!limbs) {
  ell('footL', [0.094, 0.045, -0.046], [0.03, 0.035, 0.034], { k: 0.02, skin: 0.4 }, true);
  ell('footL', [0.094, 0.04, 0.04], [0.033, 0.025, 0.075], { k: 0.02, skin: 0.6, sigma: 0.012 }, true);
  cone('footL', [0.07, 0.036, 0.06], [0.058, 0.026, 0.106], 0.0145 * thin, 0.012 * thin, { k: 0.012, skin: 1, sigma: 0.008 }, true);
  const toeX = [0.083, 0.094, 0.105, 0.115];
  for (let t = 0; t < 4; t++) cone('toeL', [toeX[t], 0.03, 0.112], [toeX[t], 0.02, 0.158 - t * 0.006], 0.0098 * thin, 0.0078 * thin, { k: lo ? 0.012 : 0.006, skin: 1, sigma: 0.007 }, true);
  }

  if (sculpt) addSculpt(prims, ell, cone, tube);

  // Region masks (do not change the shape).
  masks.push({ name: 'face', c: [0, 1.138, 0.1], r: [0.056, 0.062, 0.058], f: 0.008 });
  masks.push({ name: 'bald', c: [0, 1.212, 0.05], r: [0.057, 0.043, 0.06], f: 0.014 });
  masks.push({ name: 'beard', c: [0, 1.07, 0.1], r: [0.045, 0.024, 0.045], f: 0.01 });
  masks.push({ name: 'gray', c: [0, 0.66, -0.1], r: [0.09, 0.08, 0.05], f: 0.04 });
  masks.push({ name: 'gray', c: [0.09, 0.47, -0.035], r: [0.07, 0.13, 0.07], f: 0.03 });
  masks.push({ name: 'gray', c: [-0.09, 0.47, -0.035], r: [0.07, 0.13, 0.07], f: 0.03 });
  masks.push({ name: 'tuft', c: TUFT.c, r: TUFT.r, f: 0.008 });
  masks.push({ name: 'swell', c: SWELL.c, r: SWELL.r, f: 0.01 });
  masks.push({ name: 'back', c: [0, 0.92, -0.07], r: [0.24, 0.22, 0.13], f: 0.05 });
  masks.push({ name: 'mouth', c: [0, 1.091, 0.142], r: [0.046, 0.02, 0.028], f: 0.006 });
  for (const p of prims) bound(p);
  return { prims, masks };
}

/**
 * The palm and the foot of the close-up body, without their digits (limbs.ts): a ridge for each bone of the hand under
 * thin skin at the back, flesh at the ball of the thumb and along the little finger's side, and a knuckle at each root.
 */
function addLimbs(cone: Cone, ell: Ell) {
  FINGER_X.forEach((x, i) => {
    const wrist = 0.2435 + (x - 0.244) * 0.60, head = [0.0088, 0.0094, 0.0092, 0.0080][i], root = [0.359, 0.354, 0.356, 0.364][i];
    cone('handL', [wrist, 0.440, -0.0195], [x, root + 0.002, -0.0215], 0.0125, head, { k: 0.010, skin: 0.35, sigma: 0.01 }, true);
    cone('handL', [wrist, 0.434, -0.0300], [x, root + 0.007, -0.0290], 0.0105, 0.0082, { k: 0.010, skin: 1, sigma: 0.01 }, true);
    ell('handL', [x, root, -0.0170], [0.0082, 0.0100, 0.0092], { k: 0.004, skin: 0.6, sigma: 0.008 }, true);
  });
  cone('handL', [0.2285, 0.434, -0.0320], [0.2145, 0.402, -0.0368], 0.0130, 0.0108, { k: 0.010, skin: 1, sigma: 0.008 }, true);
  cone('handL', [0.2600, 0.432, -0.0330], [0.2660, 0.386, -0.0315], 0.0112, 0.0088, { k: 0.010, skin: 1, sigma: 0.008 }, true);
  // The foot: heel, the long bones fanning out to the toes, the outer edge it stands on, and the ball of the great toe.
  ell('footL', [0.094, 0.0405, -0.047], [0.0265, 0.0305, 0.0340], { k: 0.02, skin: 0.4 }, true);
  cone('footL', [0.094, 0.078, -0.020], [0.094, 0.050, 0.040], 0.030, 0.0205, { k: 0.02, skin: 0.4, sigma: 0.012 }, true);
  TOE_X.forEach((x, i) => {
    cone('footL', [0.095 + (x - 0.0995) * 0.55, 0.043, 0.005], [x, 0.0298, [0.115, 0.117, 0.114, 0.107][i]], 0.0200, [0.0090, 0.0092, 0.0088, 0.0082][i], { k: 0.010, skin: 0.6, sigma: 0.012 }, true);
  });
  cone('footL', [0.101, 0.0275, -0.034], [0.1130, 0.0240, 0.088], 0.0165, 0.0120, { k: 0.016, skin: 1, sigma: 0.012 }, true);
  ell('footL', [0.0985, 0.0245, 0.097], [0.0265, 0.0130, 0.0170], { k: 0.012, skin: 1, sigma: 0.012 }, true);
  cone('footL', [0.0850, 0.0400, 0.004], [0.0690, 0.0325, 0.062], 0.0210, 0.0135, { k: 0.014, skin: 0.8, sigma: 0.012 }, true);
}

/**
 * The close-up head (level 3 of a front end that draws the coat): what the 9 mm field leaves out, meshed at
 * PORTRAIT_LEVELS. Its proportions are the frontal ones measured on 99 photographs of wild and captive chimpanzees
 * (means, against the width across the cheek bones): the muzzle from under the nose to the chin is 0.53 of the face,
 * the upper lip 0.31, the mouth 0.60 wide, the ears 1.8 across, an eye opening 0.42 of the distance between the eyes.
 * Depths are read off profiles by eye. The landmarks (EYE, EAR, the lip line at y 1.0905) and the bones are unchanged.
 */
/** The part of the bind box the close-up head is meshed in; the rest of level 3 is the level 0 body. */
export const PORTRAIT_BOX = { min: [-0.125, 1.036, -0.024] as V3, max: [0.125, 1.222, 0.18] as V3 };
function addPortrait(prims: Prim[], ell: Ell, cone: Cone, tube: Tube) {
  const across = (nodes: [number, number, number, number][]) => {
    const full = [...nodes.slice(1).reverse().map(([x, y, z, q]) => [-x, y, z, q] as const), ...nodes];
    return { points: full.map(([x, y, z]) => [x, y, z] as V3), radii: full.map(n => n[3]) };
  };
  const front = (x: number, y: number, what: string) => { for (const p of prims) bound(p); return surfaceHit(prims, [x, y, 0.24], [0, 0, -1], what)[2]; };
  // The brow: two arches close over the eyes, meeting in a dip, that overhang them and sweep down to the temples.
  { const bar = across([[0, 1.1705, 0.1155, 0.0072], [0.012, 1.1738, 0.1180, 0.0076], [0.026, 1.1762, 0.1165, 0.0080], [0.040, 1.1722, 0.1035, 0.0078], [0.051, 1.1610, 0.0830, 0.0062]]);
    tube('brow', bar.points, bar.radii, { k: 0.021, skin: 1, sigma: 0.007 }); }
  cone('head', [0.044, 1.143, 0.088], [0.0635, 1.147, 0.050], 0.0105, 0.0065, { k: 0.016, skin: 0.2, sigma: 0.01 }, true);
  // Sockets, then the eyeballs in them.
  ell('head', [0.0268, 1.1570, 0.1330], [0.0185, 0.0105, 0.0165], { sub: true, k: 0.011, sigma: 0.01 }, true);
  // (The flesh of the lids stands round the ball, so only its front shows.)
  ell('head', [0.0272, 1.1580, 0.1070], [0.0205, 0.0150, 0.0118], { k: 0.007, skin: 1, sigma: 0.006, rotY: 0.25 }, true);
  ell('head', EYE.c, [EYE.r, EYE.r, EYE.r], { k: 0.0022, eye: 1, skin: 1, sigma: 0.004 }, true);
  ell('head', [0.0415, 1.1575, 0.1010], [0.0070, 0.0085, 0.0070], { k: 0.012, skin: 1, sigma: 0.006 }, true);
  // Muzzle: rounded from side to side, long above the mouth, falling away to a small chin.
  ell('lipU', [0, 1.1140, 0.1080], [0.0360, 0.0290, 0.0430], { k: 0.021, skin: 1, lip: 0.05, sigma: 0.01 });
  ell('lipU', [0, 1.1030, 0.1310], [0.0390, 0.0170, 0.0305], { k: 0.014, skin: 1, lip: 0.15, sigma: 0.007 });
  ell('jaw', [0, 1.0745, 0.1030], [0.0370, 0.0245, 0.0460], { k: 0.020, skin: 0.9, sigma: 0.01 });
  cone('jaw', [0.046, 1.120, 0.040], [0.029, 1.086, 0.092], 0.0185, 0.0130, { k: 0.024, skin: 0.3, sigma: 0.012 }, true);
  // The lips roll to a margin either side of the line the mouth opens at.
  { const u = across([[0, 1.0968, 0.1580, 0.0056], [0.014, 1.0964, 0.1545, 0.0056], [0.028, 1.0948, 0.1410, 0.0050], [0.0372, 1.0922, 0.1215, 0.0036]]);
    tube('lipU', u.points, u.radii, { k: 0.009, skin: 1, lip: 0.9, sigma: 0.006 }); }
  { const l = across([[0, 1.0844, 0.1520, 0.0054], [0.014, 1.0846, 0.1488, 0.0054], [0.027, 1.0856, 0.1360, 0.0048], [0.0366, 1.0874, 0.1190, 0.0034]]);
    tube('lipL', l.points, l.radii, { k: 0.009, skin: 1, lip: 1, sigma: 0.006 }); }
  // Nose: a low narrow bridge, a small flat tip and wide wings.
  ell('head', [0, 1.1530, 0.1120], [0.0080, 0.0190, 0.0105], { k: 0.012, skin: 1, sigma: 0.01 });
  ell('head', [0, 1.1390, 0.1360], [0.0095, 0.0062, 0.0100], { k: 0.008, skin: 1, sigma: 0.008, rotX: 0.5 });
  ell('head', [0.0118, 1.1335, 0.1365], [0.0070, 0.0078, 0.0088], { k: 0.0045, skin: 1, sigma: 0.006 }, true);
  { const [x, y] = PORTRAIT_NOSTRIL, z = front(x, y, 'nostril'); ell('head', [x, y, z + 0.0002], [0.0040, 0.0058, 0.0090], { sub: true, k: 0.0020, rotZ: 0.42, sigma: 0.004 }, true); }
  // The fold from the wing of the nose round the muzzle.
  { const path: [number, number][] = [[0.0185, 1.1385], [0.0245, 1.1310], [0.0315, 1.1200], [0.0375, 1.1075]];
    tube('head', path.map(([x, y], i) => [x, y, front(x, y, 'fold') + 0.0075 - 0.0016 * Math.sin(Math.PI * (0.10 + 0.8 * i / 3))] as V3), path.map(() => 0.0075), { sub: true, k: 0.009, sigma: 0.006 }, true); }
  { const xs = Array.from({ length: 15 }, (_, i) => -0.0345 + 0.069 * i / 14);
    tube('lipU', xs.map(x => [x, 1.0905, front(x, 1.0905, 'lip line') + 0.0002] as V3), xs.map(() => 0.0014), { sub: true, k: 0.0018, sigma: 0.004 }); }
  // Lids: the margins, and outside them the fold under the brow and the bag under the eye.
  const yaw = 0.12, ax: V3 = [Math.sin(yaw), 0, Math.cos(yaw)], ux: V3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
  for (const lid of PORTRAIT_LIDS) {
    const s = Array.from({ length: 15 }, (_, i) => i / 14);
    tube('head', s.map(t => {
      const th = lid.from + (lid.to - lid.from) * t, sp = Math.sin(lid.polar), cp = Math.cos(lid.polar), R = EYE.r + lid.off;
      return [0, 1, 2].map(k => EYE.c[k] + R * (cp * ax[k] + sp * (1.12 * Math.cos(th) * ux[k] + (k === 1 ? 0.92 * Math.sin(th) : 0)))) as V3;
    }), s.map(t => lid.r * (0.4 + 0.6 * Math.sin(Math.PI * t))), { k: lid.k, skin: 1, sigma: 0.004 }, true);
  }
  // The ear: a thin plate with a rolled rim, a deep hollow and the ridge between them.
  const eax: V3 = [Math.cos(EAR.rotY), 0, -Math.sin(EAR.rotY)], eaz: V3 = [Math.sin(EAR.rotY), 0, Math.cos(EAR.rotY)];
  const ear = (lx: number, ly: number, lz: number): V3 => [EAR.c[0] + eax[0] * lx + eaz[0] * lz, EAR.c[1] + ly, EAR.c[2] + eax[2] * lx + eaz[2] * lz];
  const [, high, deep] = EAR.r;
  ell('earL', EAR.c, [0.0066, high, deep], { k: 0.01, skin: 1, rotY: EAR.rotY, sigma: 0.006 }, true);
  const arc = (at: number, out: number, from: number, to: number, n: number) => Array.from({ length: n }, (_, i) => {
    const phi = from + (to - from) * i / (n - 1); return ear(out, Math.cos(phi) * high * at, -Math.sin(phi) * deep * at);
  });
  { const rim = arc(0.93, 0.0036, -0.85, 2.75, 17); tube('earL', rim, rim.map((_, i) => 0.0046 - 0.0010 * i / 16), { k: 0.0035, skin: 1, sigma: 0.005 }, true); }
  ell('earL', ear(0.0072, 0.0035, -0.0010), [0.0052, 0.0235, 0.0180], { sub: true, k: 0.004, rotY: EAR.rotY, sigma: 0.005 }, true);
  { const ridge = arc(0.55, 0.0030, -0.10, 2.10, 11); tube('earL', ridge, ridge.map((_, i) => 0.0026 * (0.7 + 0.3 * Math.sin(Math.PI * i / 10))), { k: 0.003, skin: 1, sigma: 0.005 }, true); }
  ell('earL', ear(0.0058, -0.0125, 0.0010), [0.0060, 0.0085, 0.0085], { sub: true, k: 0.004, rotY: EAR.rotY, sigma: 0.005 }, true);
  ell('earL', ear(0.0052, -0.0060, 0.0170), [0.0046, 0.0062, 0.0046], { k: 0.004, skin: 1, rotY: EAR.rotY, sigma: 0.005 }, true);
}
/** Where the nostrils open (left; the paint in webgpu/tsl-chimp.ts darkens the same place). */
export const PORTRAIT_NOSTRIL: readonly [number, number] = [0.0080, 1.1318];
/** Tubes round the eyeball: polar angle from the eye's axis, the azimuth they span from the outer corner, radius, stand-off. */
const PORTRAIT_LIDS = [
  { polar: 0.92, from: 0.14, to: Math.PI - 0.10, r: 0.0027, off: 0.0010, k: 0.0035 },
  { polar: 0.95, from: Math.PI + 0.16, to: 2 * Math.PI - 0.18, r: 0.0021, off: 0.0008, k: 0.0030 },
  { polar: 1.40, from: Math.PI + 0.50, to: 2 * Math.PI - 0.60, r: 0.0019, off: 0.0004, k: 0.0070 },
] as const;

type Ell = (bone: BoneName, c: V3, r: V3, o?: PrimOpts, mirror?: boolean) => void;
type Cone = (bone: BoneName, a: V3, b: V3, ra: number, rb: number, o?: PrimOpts, mirror?: boolean) => void;
type Tube = (bone: BoneName, nodes: V3[], radii: number[], o?: PrimOpts, mirror?: boolean) => void;
/**
 * Stage W6 (O), the sculpted hero asset only (scripts/build-hero-chimp-glb.ts; no runtime level adds these): close-up
 * anatomy the 9 mm field leaves out. All of it is a stylization drawn from the general anatomy of the chimpanzee head
 * and hand, not measured. Lengths in bind metres (an adult is drawn 1.5 times that); every landmark (EYE, EAR, SWELL,
 * TUFT) and the skeleton are unchanged, and nothing here moves with its own bone: lids, lips and ears deform with the
 * head, jaw and lip bones the procedural levels use, and blinks and a sleepy lid stay painted (material.ts).
 */
export const HERO_SCULPT = {
  /** Eye opening: the eye's outward turn (rad about Y) and the two lid margins as tubes round the eyeball: polar angle of
   * the margin from the eye's axis (rad), tube radius at the middle and at the corners, the azimuth they span (rad from
   * the lateral corner over the top, or under the bottom), and how far the tube's centre stands off the eyeball. */
  eyeYaw: 0.12,
  lidUpper: { polar: 1.08, r: 0.003, rCorner: 0.0012, from: 0.26, to: Math.PI - 0.22, off: 0.0012, nodes: 17, k: 0.0035 },
  lidLower: { polar: 1.14, r: 0.0022, rCorner: 0.001, from: Math.PI + 0.32, to: 2 * Math.PI - 0.26, off: 0.0009, nodes: 15, k: 0.003 },
  /** Brow shelf (body.ts kind 2): a rounder edge and a softer join than HERO_FACE, which the 9 mm grid smoothed anyway. */
  browRound: 0.0105, browBlend: 0.016,
  /** Closed-lip parting line along the seam the mouth opens at (y 1.0905, regC): half its width (x), the groove's
   * radius and depth below the lip surface (deeper at the middle than at the corners), its blend. */
  lipSeam: { x: 0.034, r: 0.0016, depth: 0.0014, cornerDepth: 0.0007, k: 0.002, nodes: 13 },
  /** Nose: alar wings beside each nostril (centre x, y; radii; how far they stand out) and the nostrils cut in front,
   * turned down and out (rad about Z). */
  ala: { c: [0.0132, 1.1296] as [number, number], r: [0.0062, 0.0052, 0.0048] as V3, proud: 0.0018 },
  nostril: { c: [0.0085, 1.1282] as [number, number], r: [0.0036, 0.0021, 0.0034] as V3, depth: 0.0026, rotZ: 0.5 },
  /** Philtrum: a shallow groove down the middle of the upper lip from under the nose (y from, to; radius; depth). */
  philtrum: { y: [1.117, 1.0995] as [number, number], r: 0.0042, depth: 0.0006, nodes: 6 },
  /** Cheek bone under and behind the eye toward the ear. */
  zygoma: { a: [0.045, 1.141, 0.086] as V3, b: [0.066, 1.146, 0.048] as V3, ra: 0.0072, rb: 0.0052 },
  /** Ear (plate frame of EAR): a shallow concha cut into the outer face (depth; radii), whose wall stays thicker than
   * twice the hero spacing so it can never tear through; an antihelix ridge round it (as HERO_FACE.helix); a tragus. */
  concha: { depth: 0.0026, r: [0.0034, 0.0165, 0.0125] as V3 },
  antihelix: { at: 0.58, out: 0.0071, r: 0.0021, from: -0.35, to: 1.75, segments: 4 },
  tragus: { y: -0.2, z: 0.6, out: 0.0066, r: [0.0032, 0.0042, 0.003] as V3 },
  /** Hands (unabducted bind coordinates): grooves between the fingers on the back and the palm, deeper toward the tips;
   * knuckles over the finger roots; the knuckle-walking pads over the middle joints; palm pads and a crease. */
  digitGroove: { r: 0.0028, depth: 0.0015, tipDepth: 0.0027, from: 0.352 },
  knuckle: { y: 0.357, r: [0.0068, 0.006, 0.0042] as V3, proud: 0.0011 },
  walkPad: { y: 0.309, r: [0.0058, 0.0068, 0.0042] as V3, proud: 0.0012 },
  palmPads: [{ c: [0.226, 0.414] as [number, number], r: [0.010, 0.016, 0.005] as V3 }, { c: [0.259, 0.404] as [number, number], r: [0.009, 0.02, 0.005] as V3 }, { c: [0.244, 0.373] as [number, number], r: [0.024, 0.0065, 0.005] as V3 }],
  palmProud: 0.0013,
  palmCrease: { a: [0.222, 0.392] as [number, number], b: [0.266, 0.387] as [number, number], r: 0.0014, depth: 0.0007 },
  /** Feet: grooves between the toes on top and underneath (toe gaps of material.ts's painted grooves). */
  toeGroove: { x: [0.0885, 0.0995, 0.11], z0: 0.118, z1: [0.15, 0.144, 0.138], r: 0.0026, depth: 0.0013 },
} as const;

/** First crossing into the field along the ray o + t d (t in metres), refined by bisection; throws when there is none. */
function surfaceHit(prims: Prim[], o: V3, d: V3, what: string, max = 0.16): V3 {
  const at = (t: number): V3 => [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
  let t0 = 0, f0 = sdf(prims, ...at(0));
  if (f0 <= 0) throw new Error(`HERO_SCULPT ${what}: ray starts inside the body at ${at(0).map(v => v.toFixed(4))}`);
  for (let t = 0.0004; t <= max; t += 0.0004) {
    const f = sdf(prims, ...at(t));
    if (f <= 0) {
      let lo = t0, hi = t;
      for (let i = 0; i < 30; i++) { const m = (lo + hi) / 2; if (sdf(prims, ...at(m)) > 0) lo = m; else hi = m; }
      return at((lo + hi) / 2);
    }
    t0 = t; f0 = f;
  }
  void f0;
  throw new Error(`HERO_SCULPT ${what}: no surface along the ray from ${o.map(v => v.toFixed(4))}`);
}

function addSculpt(prims: Prim[], ell: Ell, cone: Cone, tube: Tube) {
  const S = HERO_SCULPT;
  const hit = (o: V3, d: V3, what: string) => { for (const p of prims) bound(p); return surfaceHit(prims, o, d, what); };
  const front = (x: number, y: number, what: string) => hit([x, y, 0.24], [0, 0, -1], what)[2];
  // Hand rays run in the abducted bind pose (abduction turns about Z, so z is unchanged), positions are given unabducted.
  const handZ = (x: number, y: number, back: boolean, what: string) => { const o = abductArm([x, y, back ? 0.05 : -0.12]); return hit(o, [0, 0, back ? -1 : 1], what)[2]; };

  // --- Nose and upper lip. The wings first, then the nostrils cut in front of them.
  { const [x, y] = S.ala.c, z = front(x, y, 'ala'); ell('head', [x, y, z - S.ala.r[2] + S.ala.proud], S.ala.r, { k: 0.004, skin: 1, sigma: 0.006 }, true); }
  { const [x, y] = S.nostril.c, z = front(x, y, 'nostril'); ell('head', [x, y, z + S.nostril.r[2] - S.nostril.depth], S.nostril.r, { sub: true, k: 0.0014, rotZ: S.nostril.rotZ, sigma: 0.004 }, true); }
  { const P = S.philtrum, ys = Array.from({ length: P.nodes }, (_, i) => P.y[0] + (P.y[1] - P.y[0]) * i / (P.nodes - 1));
    // Shallow at both ends, so it fades into the nose and the lip instead of ending in a notch.
    const depth = (i: number) => P.depth * Math.sin(Math.PI * (0.15 + 0.7 * i / (P.nodes - 1)));
    tube('lipU', ys.map((y, i) => [0, y, front(0, y, 'philtrum') + P.r - depth(i)] as V3), ys.map(() => P.r), { sub: true, k: 0.002, sigma: 0.004 }); }
  { const L = S.lipSeam, xs = Array.from({ length: L.nodes }, (_, i) => -L.x + 2 * L.x * i / (L.nodes - 1));
    const depth = (x: number) => L.cornerDepth + (L.depth - L.cornerDepth) * Math.cos((Math.PI / 2) * x / L.x);
    tube('lipU', xs.map(x => [x, 1.0905, front(x, 1.0905, 'lip seam') + L.r - depth(x)] as V3), xs.map(() => L.r), { sub: true, k: L.k, sigma: 0.004 }); }
  cone('head', S.zygoma.a, S.zygoma.b, S.zygoma.ra, S.zygoma.rb, { k: 0.012, skin: 0.45, sigma: 0.01 }, true);

  // --- Lid margins framing the eyeball (outside the iris, so the painted eye keeps its disc).
  const yaw = S.eyeYaw, ax: V3 = [Math.sin(yaw), 0, Math.cos(yaw)], ux: V3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
  for (const lid of [S.lidUpper, S.lidLower]) {
    const point = (s: number): V3 => {
      const th = lid.from + (lid.to - lid.from) * s, sp = Math.sin(lid.polar), cp = Math.cos(lid.polar), R = EYE.r + lid.off;
      return [0, 1, 2].map(k => EYE.c[k] + R * (cp * ax[k] + sp * (Math.cos(th) * ux[k] + (k === 1 ? Math.sin(th) : 0)))) as V3;
    };
    const rad = (s: number) => lid.rCorner + (lid.r - lid.rCorner) * Math.sin(Math.PI * s);
    const s = Array.from({ length: lid.nodes }, (_, i) => i / (lid.nodes - 1));
    tube('head', s.map(point), s.map(rad), { k: lid.k, skin: 1, sigma: 0.004 }, true);
  }

  // --- Ear, in the plate's own frame (x out of the outer face, y up, z forward).
  const eax: V3 = [Math.cos(EAR.rotY), 0, -Math.sin(EAR.rotY)], eaz: V3 = [Math.sin(EAR.rotY), 0, Math.cos(EAR.rotY)];
  const ear = (lx: number, ly: number, lz: number): V3 => [EAR.c[0] + eax[0] * lx + eaz[0] * lz, EAR.c[1] + ly, EAR.c[2] + eax[2] * lx + eaz[2] * lz];
  { const r = S.concha.r; ell('earL', ear(EAR.r[0] + r[0] - S.concha.depth, EAR.concha.c[0], EAR.concha.c[1]), r, { sub: true, k: 0.003, rotY: EAR.rotY, sigma: 0.005 }, true); }
  { const hx = S.antihelix;
    const rim = (t: number): V3 => { const phi = hx.from + (hx.to - hx.from) * t; return ear(hx.out, Math.cos(phi) * EAR.r[1] * hx.at, -Math.sin(phi) * EAR.r[2] * hx.at); };
    const t = Array.from({ length: hx.segments * 3 + 1 }, (_, i) => i / (hx.segments * 3));
    tube('earL', t.map(rim), t.map(v => hx.r * (0.75 + 0.25 * Math.sin(Math.PI * v))), { k: 0.003, skin: 1, sigma: 0.005 }, true); }
  ell('earL', ear(S.tragus.out, S.tragus.y * EAR.r[1], S.tragus.z * EAR.r[2]), S.tragus.r, { k: 0.003, skin: 1, rotY: EAR.rotY, sigma: 0.005 }, true);

  // --- Hands. Finger centres and tips as buildPrims lays them out.
  const fingerX = [-0.022, -0.0075, 0.0075, 0.022].map(x => 0.244 + x), fingerTip = [0.272, 0.262, 0.265, 0.276];
  for (let f = 0; f < 4; f++) {
    const x = fingerX[f];
    ell('handL', [x, S.knuckle.y, handZ(x, S.knuckle.y, true, 'knuckle') - S.knuckle.r[2] + S.knuckle.proud], S.knuckle.r, { k: 0.006, skin: 0.5, sigma: 0.006 }, true);
    ell('fingL2', [x, S.walkPad.y, handZ(x, S.walkPad.y, true, 'walk pad') - S.walkPad.r[2] + S.walkPad.proud], S.walkPad.r, { k: 0.004, skin: 1, sigma: 0.006 }, true);
  }
  for (const pad of S.palmPads) { const [x, y] = pad.c; ell('handL', [x, y, handZ(x, y, false, 'palm pad') + pad.r[2] - S.palmProud], pad.r, { k: 0.004, skin: 1, sigma: 0.008 }, true); }
  for (let g = 0; g < 3; g++) {
    const x = (fingerX[g] + fingerX[g + 1]) / 2, end = Math.max(fingerTip[g], fingerTip[g + 1]) + 0.006, G = S.digitGroove;
    const ys: number[] = []; for (let y = G.from; y > end; y -= 0.012) ys.push(y); ys.push(end);
    for (const back of [true, false]) {
      const sign = back ? 1 : -1;
      const at = (i: number): V3 => { const s = i / (ys.length - 1), depth = G.depth + (G.tipDepth - G.depth) * s; return [x, ys[i], handZ(x, ys[i], back, 'finger groove') + sign * (G.r - depth)]; };
      tube('fingL', ys.map((_, i) => at(i)), ys.map(() => G.r), { sub: true, k: 0.0015, sigma: 0.004 }, true);
    }
  }
  { const c = S.palmCrease, za = handZ(c.a[0], c.a[1], false, 'crease'), zb = handZ(c.b[0], c.b[1], false, 'crease');
    cone('handL', [c.a[0], c.a[1], za - c.r + c.depth], [c.b[0], c.b[1], zb - c.r + c.depth], c.r, c.r, { sub: true, k: 0.0012, sigma: 0.004 }, true); }

  // --- Feet: toe grooves from above and below.
  { const T = S.toeGroove;
    T.x.forEach((x, g) => { for (const top of [true, false]) {
      const y = (z: number) => hit([x, top ? 0.12 : -0.05, z], [0, top ? -1 : 1, 0], 'toe groove')[1];
      const off = (top ? 1 : -1) * (T.r - T.depth), z1 = T.z1[g];
      cone('toeL', [x, y(T.z0) + off, T.z0], [x, y(z1) + off, z1], T.r, T.r, { sub: true, k: 0.0012, sigma: 0.004 }, true);
    } }); }
}

/** A primitive's box, including its blend margin (sdf skips it outside). */
function bound(p: Prim) {
  const m = p.k + 0.03;
  if (p.pts) {
    const q = p.pts;
    p.min = [Infinity, Infinity, Infinity]; p.max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < q.length; i += 4) for (let k = 0; k < 3; k++) { p.min[k] = Math.min(p.min[k], q[i + k] - q[i + 3] - m); p.max[k] = Math.max(p.max[k], q[i + k] + q[i + 3] + m); }
  } else if (p.kind !== 1) {
    const rr = Math.max(p.r[0], p.r[1], p.r[2]);
    p.min = [p.a[0] - rr - m, p.a[1] - rr - m, p.a[2] - rr - m];
    p.max = [p.a[0] + rr + m, p.a[1] + rr + m, p.a[2] + rr + m];
  } else {
    const rr = Math.max(p.ra, p.rb);
    p.min = [Math.min(p.a[0], p.b[0]) - rr - m, Math.min(p.a[1], p.b[1]) - rr - m, Math.min(p.a[2], p.b[2]) - rr - m];
    p.max = [Math.max(p.a[0], p.b[0]) + rr + m, Math.max(p.a[1], p.b[1]) + rr + m, Math.max(p.a[2], p.b[2]) + rr + m];
  }
}

function sdPrim(p: Prim, x: number, y: number, z: number): number {
  if (p.kind === 0) {
    let lx = x - p.a[0], ly = y - p.a[1], lz = z - p.a[2];
    if (p.rot) {
      const r = p.rot;
      const tx = r[0] * lx + r[1] * ly + r[2] * lz, ty = r[3] * lx + r[4] * ly + r[5] * lz, tz = r[6] * lx + r[7] * ly + r[8] * lz;
      lx = tx; ly = ty; lz = tz;
    }
    const k0 = Math.hypot(lx / p.r[0], ly / p.r[1], lz / p.r[2]);
    const k1 = Math.hypot(lx / (p.r[0] * p.r[0]), ly / (p.r[1] * p.r[1]), lz / (p.r[2] * p.r[2]));
    return k1 < 1e-9 ? -Math.min(p.r[0], p.r[1], p.r[2]) : k0 * (k0 - 1) / k1;
  }
  if (p.kind === 2) {
    // Rounded rectangular section sweeping back and thinning at the temples. Drop the
    // upper plane and recess its leading edge at the glabella, clear of the sockets.
    const ax = Math.abs(x), u = Math.min(1, ax / 0.018);
    const notch = 1 - u * u * (3 - 2 * u);
    const sweep = Math.max(0, Math.min(1, (ax - 0.026) / (p.r[0] - 0.026)));
    const taper = 1 - 0.27 * sweep;
    const round = (p.ra || 0.007) * taper;
    const dx = Math.max(0, ax - p.r[0]);
    const dy = Math.abs(y - p.a[1] + 0.003 * notch + 0.006 * sweep) - p.r[1] * taper + 0.002 * notch + round;
    const dz = Math.abs(z - p.a[2] + 0.008 * notch + 0.018 * sweep * sweep) - p.r[2] * taper + round;
    return Math.sqrt(dx * dx + Math.max(0, dy) ** 2 + Math.max(0, dz) ** 2)
      + Math.min(0, Math.max(ax - p.r[0], dy, dz)) - round;
  }
  if (p.kind === 3) {
    const q = p.pts!;
    let d = Infinity;
    for (let i = 0; i + 4 < q.length; i += 4) d = Math.min(d, roundCone(q[i], q[i + 1], q[i + 2], q[i + 4], q[i + 5], q[i + 6], q[i + 3], q[i + 7], x, y, z));
    return d;
  }
  return roundCone(p.a[0], p.a[1], p.a[2], p.b[0], p.b[1], p.b[2], p.ra, p.rb, x, y, z);
}
/** Round cone from a (radius ra) to b (radius rb), Quilez. */
function roundCone(ax: number, ay: number, az: number, bx: number, by: number, bz: number, ra: number, rb: number, x: number, y: number, z: number): number {
  const bax = bx - ax, bay = by - ay, baz = bz - az;
  const l2 = bax * bax + bay * bay + baz * baz;
  const rr = ra - rb, a2 = l2 - rr * rr, il2 = 1 / l2;
  const pax = x - ax, pay = y - ay, paz = z - az;
  const yy = pax * bax + pay * bay + paz * baz, zz = yy - l2;
  const xvx = pax * l2 - bax * yy, xvy = pay * l2 - bay * yy, xvz = paz * l2 - baz * yy;
  const x2 = xvx * xvx + xvy * xvy + xvz * xvz, y2 = yy * yy * l2, z2 = zz * zz * l2;
  const k = Math.sign(rr) * rr * rr * x2;
  if (Math.sign(zz) * a2 * z2 > k) return Math.sqrt(x2 + z2) * il2 - rb;
  if (Math.sign(yy) * a2 * y2 < k) return Math.sqrt(x2 + y2) * il2 - ra;
  return (Math.sqrt(x2 * a2 * il2) + yy * rr) * il2 - ra;
}
function smin(a: number, b: number, k: number) { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; }
function smax(a: number, b: number, k: number) { return -smin(-a, -b, k); }
const BIG = 0.2;
function inBox(p: Prim, x: number, y: number, z: number) { return x >= p.min[0] && x <= p.max[0] && y >= p.min[1] && y <= p.max[1] && z >= p.min[2] && z <= p.max[2]; }
function sdf(prims: Prim[], x: number, y: number, z: number) {
  let d = BIG;
  for (const p of prims) {
    if (!inBox(p, x, y, z)) continue;
    const di = sdPrim(p, x, y, z);
    d = p.sub ? smax(d, -di, p.k) : smin(d, di, p.k);
  }
  return d;
}
function maskValue(m: Mask, x: number, y: number, z: number) {
  const k0 = Math.hypot((x - m.c[0]) / m.r[0], (y - m.c[1]) / m.r[1], (z - m.c[2]) / m.r[2]);
  const d = (k0 - 1) * Math.min(m.r[0], m.r[1], m.r[2]);
  const t = Math.max(0, Math.min(1, 0.5 - d / (2 * m.f)));
  return t * t * (3 - 2 * t);
}

// Small deterministic value noise for fur clumping.
function hash3(x: number, y: number, z: number) {
  let h = (x * 374761393 + y * 668265263 + z * 1274126177) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function vnoise(x: number, y: number, z: number) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  return l(l(l(hash3(xi, yi, zi), hash3(xi + 1, yi, zi), u), l(hash3(xi, yi + 1, zi), hash3(xi + 1, yi + 1, zi), u), v),
    l(l(hash3(xi, yi, zi + 1), hash3(xi + 1, yi, zi + 1), u), l(hash3(xi, yi + 1, zi + 1), hash3(xi + 1, yi + 1, zi + 1), u), v), w);
}

export interface BodyStats { vertices: number; triangles: number; ms: number; }

/** The bind-pose body as a signed distance field: its primitives and region masks, for one kind of mesh level. */
export interface ChimpField { prims: Prim[]; masks: Mask[]; lo: boolean; hero: boolean }
/**
 * The field a level at grid spacing h is polygonized from. sculpt (hero level only) adds the close-up anatomy of
 * HERO_SCULPT; scripts/build-hero-chimp-glb.ts builds the sculpted hero asset from it, every runtime level leaves it out.
 */
export function chimpField(h: number, lo = false, sculpt = false, portrait = false, vault = portrait, limbs = false): ChimpField {
  const hero = !lo && h <= HERO_SPACING;
  const { prims, masks } = buildPrims(lo, hero, sculpt && hero, portrait, vault, limbs);
  return { prims, masks, lo, hero };
}
/** Signed distance (m, bind space) from a point to the body's surface; negative inside. */
export function fieldDistance(f: ChimpField, x: number, y: number, z: number): number { return sdf(f.prims, x, y, z); }

/**
 * Moves vertex v of pos onto the field's surface (Newton steps along the field gradient, each at most 0.6 h) and writes
 * the unit gradient, the surface normal, into nrm.
 */
export function projectVertex(prims: Prim[] | ChimpField, pos: Float32Array, nrm: Float32Array, v: number, h: number, iterations: number) {
  const list = Array.isArray(prims) ? prims : prims.prims;
  const e = h * 0.25;
  let x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
  let gx = 0, gy = 0, gz = 0;
  for (let it = 0; it < iterations; it++) {
    const d = sdf(list, x, y, z);
    gx = sdf(list, x + e, y, z) - sdf(list, x - e, y, z);
    gy = sdf(list, x, y + e, z) - sdf(list, x, y - e, z);
    gz = sdf(list, x, y, z + e) - sdf(list, x, y, z - e);
    const gl = Math.hypot(gx, gy, gz) || 1;
    gx /= gl; gy /= gl; gz /= gl;
    const step = Math.max(-h * 0.6, Math.min(h * 0.6, d));
    x -= gx * step; y -= gy * step; z -= gz * step;
  }
  pos[v * 3] = x; pos[v * 3 + 1] = y; pos[v * 3 + 2] = z;
  nrm[v * 3] = gx; nrm[v * 3 + 1] = gy; nrm[v * 3 + 2] = gz;
}

/** Polygonize the field at grid spacing h (surface nets), projected onto the surface; triangles wound outward. */
export function polygonize(field: ChimpField, h: number, box?: { min: V3; max: V3 }): { pos: Float32Array; nrm: Float32Array; index: number[] } {
  const { prims } = field;
  const min: V3 = box ? [...box.min] : [-0.45, -0.02, -0.2], max: V3 = box ? box.max : [0.45, 1.3, 0.24];
  // A coarse voxel spans the entire glabella. Center a cell on the midline
  // and sample just inside the upper and forward faces of the shelf so the
  // notch has its own vertex even on the shadow proxy. No added subdivisions.
  if (h >= 0.03) {
    const brow = prims.find(p => p.kind === 2)!;
    const align = (origin: number, point: number) => point - Math.ceil((point - origin) / h) * h;
    min[0] = align(min[0], 0.5 * h);
    min[1] = align(min[1], brow.a[1] + h / 3);
    min[2] = align(min[2], brow.a[2] + 0.03 - h / 3);
  }
  const nx = Math.ceil((max[0] - min[0]) / h) + 1, ny = Math.ceil((max[1] - min[1]) / h) + 1, nz = Math.ceil((max[2] - min[2]) / h) + 1;
  const grid = new Float32Array(nx * ny * nz).fill(BIG);
  const gi = (i: number, j: number, k: number) => i + nx * (j + ny * k);
  for (const p of prims) {
    const i0 = Math.max(0, Math.floor((p.min[0] - min[0]) / h)), i1 = Math.min(nx - 1, Math.ceil((p.max[0] - min[0]) / h));
    const j0 = Math.max(0, Math.floor((p.min[1] - min[1]) / h)), j1 = Math.min(ny - 1, Math.ceil((p.max[1] - min[1]) / h));
    const k0 = Math.max(0, Math.floor((p.min[2] - min[2]) / h)), k1 = Math.min(nz - 1, Math.ceil((p.max[2] - min[2]) / h));
    for (let k = k0; k <= k1; k++) {
      const z = min[2] + k * h;
      for (let j = j0; j <= j1; j++) {
        const y = min[1] + j * h;
        for (let i = i0; i <= i1; i++) {
          const x = min[0] + i * h;
          if (!inBox(p, x, y, z)) continue;
          const idx = gi(i, j, k);
          const di = sdPrim(p, x, y, z);
          grid[idx] = p.sub ? smax(grid[idx], -di, p.k) : smin(grid[idx], di, p.k);
        }
      }
    }
  }
  // Surface nets: one vertex per sign-changing cell, one quad per sign-changing edge.
  const cx = nx - 1, cy = ny - 1, cz = nz - 1;
  const cellVert = new Int32Array(cx * cy * cz).fill(-1);
  const verts: number[] = [];
  const corner = new Float32Array(8);
  const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  for (let k = 0; k < cz; k++) for (let j = 0; j < cy; j++) for (let i = 0; i < cx; i++) {
    let mask = 0;
    for (let c = 0; c < 8; c++) {
      const v = grid[gi(i + (c & 1), j + ((c >> 1) & 1), k + ((c >> 2) & 1))];
      corner[c] = v;
      if (v < 0) mask |= 1 << c;
    }
    if (mask === 0 || mask === 255) continue;
    let sx = 0, sy = 0, sz = 0, n = 0;
    for (const [a, b] of EDGES) {
      const va = corner[a], vb = corner[b];
      if ((va < 0) === (vb < 0)) continue;
      const t = va / (va - vb);
      sx += (a & 1) + (((b & 1) - (a & 1)) * t);
      sy += ((a >> 1) & 1) + ((((b >> 1) & 1) - ((a >> 1) & 1)) * t);
      sz += ((a >> 2) & 1) + ((((b >> 2) & 1) - ((a >> 2) & 1)) * t);
      n++;
    }
    cellVert[i + cx * (j + cy * k)] = verts.length / 3;
    verts.push(min[0] + (i + sx / n) * h, min[1] + (j + sy / n) * h, min[2] + (k + sz / n) * h);
  }
  // Each quad is wound from the grid edge it crosses: its four cells are listed anticlockwise about +x, -y and +z, so
  // the winding is reversed when the inside lies on the far end of the edge. (W3: triangles used to be wound by the
  // SDF normals of their corners, which point anywhere on a feature thinner than the grid, such as the ear plate on
  // the coarser levels; wrongly wound triangles are culled and the viewer sees through the body.)
  const quads: number[] = [];
  const cv = (i: number, j: number, k: number) => cellVert[i + cx * (j + cy * k)];
  for (let k = 1; k < cz; k++) for (let j = 1; j < cy; j++) for (let i = 0; i < cx; i++) {
    const a = grid[gi(i, j, k)], b = grid[gi(i + 1, j, k)];
    if ((a < 0) === (b < 0)) continue;
    if (a < 0) quads.push(cv(i, j - 1, k - 1), cv(i, j, k - 1), cv(i, j, k), cv(i, j - 1, k));
    else quads.push(cv(i, j - 1, k), cv(i, j, k), cv(i, j, k - 1), cv(i, j - 1, k - 1));
  }
  for (let k = 1; k < cz; k++) for (let j = 0; j < cy; j++) for (let i = 1; i < cx; i++) {
    const a = grid[gi(i, j, k)], b = grid[gi(i, j + 1, k)];
    if ((a < 0) === (b < 0)) continue;
    if (a >= 0) quads.push(cv(i - 1, j, k - 1), cv(i, j, k - 1), cv(i, j, k), cv(i - 1, j, k));
    else quads.push(cv(i - 1, j, k), cv(i, j, k), cv(i, j, k - 1), cv(i - 1, j, k - 1));
  }
  for (let k = 0; k < cz; k++) for (let j = 1; j < cy; j++) for (let i = 1; i < cx; i++) {
    const a = grid[gi(i, j, k)], b = grid[gi(i, j, k + 1)];
    if ((a < 0) === (b < 0)) continue;
    if (a < 0) quads.push(cv(i - 1, j - 1, k), cv(i, j - 1, k), cv(i, j, k), cv(i - 1, j, k));
    else quads.push(cv(i - 1, j, k), cv(i, j, k), cv(i, j - 1, k), cv(i - 1, j - 1, k));
  }
  const vcount = verts.length / 3;
  const pos = new Float32Array(verts);
  const nrm = new Float32Array(vcount * 3);
  // Project vertices onto the exact surface and take SDF-gradient normals.
  for (let v = 0; v < vcount; v++) projectVertex(prims, pos, nrm, v, h, 3);
  // Triangulate quads along the shorter diagonal, keeping the quad's winding.
  const index: number[] = [];
  const tri = (a: number, b: number, c: number) => { index.push(a, b, c); };
  const dist2 = (a: number, b: number) => (pos[a * 3] - pos[b * 3]) ** 2 + (pos[a * 3 + 1] - pos[b * 3 + 1]) ** 2 + (pos[a * 3 + 2] - pos[b * 3 + 2]) ** 2;
  for (let q = 0; q < quads.length; q += 4) {
    const a = quads[q], b = quads[q + 1], c = quads[q + 2], d = quads[q + 3];
    if (a < 0 || b < 0 || c < 0 || d < 0) continue;
    if (dist2(a, c) < dist2(b, d)) { tri(a, b, c); tri(a, c, d); } else { tri(a, b, d); tri(b, c, d); }
  }
  return { pos, nrm, index };
}

/**
 * Skin weights, surface regions, fur clumping, cavity occlusion and normals for a mesh of the field (pos is moved by
 * the clumping). The attribute set every body level and the sculpted hero asset share (material.ts reads it).
 * opts.skinNormals: the share of the field's own normal on bare skin (default: 0.3 everywhere, the procedural levels).
 */
export function shadeChimpMesh(field: ChimpField, pos: Float32Array, nrm: Float32Array, index: number[], opts: { skinNormals?: number } = {}): THREE.BufferGeometry {
  const { prims, masks, lo } = field;
  const vcount = pos.length / 3;
  // Skin weights, regions, fur clumping and cavity occlusion from primitive proximity.
  const skinIndex = new Float32Array(vcount * 4);
  const skinWeight = new Float32Array(vcount * 4);
  const regA = new Float32Array(vcount * 4); // skin, eye, lip, swell
  const regB = new Float32Array(vcount * 4); // tuft, gray, bald, ao
  const regC = new Float32Array(vcount * 4); // seam, back, beard, palm
  const boneW = new Float32Array(BONE_COUNT);
  const add = prims.filter(p => !p.sub);
  const dist = new Float32Array(add.length);
  const maskOf = (name: MaskName, x: number, y: number, z: number) => { let m = 0; for (const k of masks) if (k.name === name) m = Math.max(m, maskValue(k, x, y, z)); return m; };
  for (let v = 0; v < vcount; v++) {
    const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
    let dmin = Infinity;
    for (let i = 0; i < add.length; i++) { const d = sdPrim(add[i], x, y, z); dist[i] = d; if (d < dmin) dmin = d; }
    boneW.fill(0);
    let wsum = 0, skin = 0, eye = 0, lip = 0, shag = 0;
    // Only the nearest primitive's bone and its kinematic neighbours (parent, children) may pull this
    // vertex, so influence never jumps an anatomical gap (inner arm ↔ flank, thigh ↔ belly).
    let near = 0;
    for (let i = 1; i < add.length; i++) if (dist[i] < dist[near]) near = i;
    const nb = add[near].bone;
    for (let i = 0; i < add.length; i++) {
      const p = add[i];
      const over = dist[i] - dmin;
      if (over > p.sigma * 5) continue;
      if (p.bone !== nb && PARENT[p.bone] !== nb && PARENT[nb] !== p.bone) continue;
      const w = Math.exp(-over / p.sigma);
      boneW[p.bone] += w; wsum += w;
      skin += p.skin * w; eye += p.eye * w; lip += p.lip * w; shag += p.shag * w;
    }
    skin /= wsum; eye /= wsum; lip /= wsum; shag /= wsum;
    // Top four bones.
    for (let s = 0; s < 4; s++) {
      let best = -1, bw = 0;
      for (let b = 0; b < BONE_COUNT; b++) if (boneW[b] > bw) { bw = boneW[b]; best = b; }
      if (best < 0) { skinIndex[v * 4 + s] = 0; skinWeight[v * 4 + s] = 0; continue; }
      skinIndex[v * 4 + s] = best; skinWeight[v * 4 + s] = bw; boneW[best] = 0;
    }
    const ws = skinWeight[v * 4] + skinWeight[v * 4 + 1] + skinWeight[v * 4 + 2] + skinWeight[v * 4 + 3];
    for (let s = 0; s < 4; s++) skinWeight[v * 4 + s] /= ws;
    let jawW = 0;
    for (let s = 0; s < 4; s++) { const bi = skinIndex[v * 4 + s]; if (bi === B.jaw || bi === B.lipL) jawW += skinWeight[v * 4 + s]; }
    const face = maskOf('face', x, y, z);
    const skinM = Math.max(skin, face * (1 - eye));
    // regA.y (eye) is a weight-normalised mean over nearby primitives: 0.23 to 0.37 over the iris and never above
    // 0.46, at every mesh level. The material painted the eye through it, so two thirds of what was drawn there was
    // the face colour (W3); it now paints the eye from EYE in bind space and no longer reads this channel.
    regA[v * 4] = Math.min(1, skinM); regA[v * 4 + 1] = eye; regA[v * 4 + 2] = lip; regA[v * 4 + 3] = maskOf('swell', x, y, z);
    regB[v * 4] = maskOf('tuft', x, y, z);
    regB[v * 4 + 1] = Math.max(maskOf('gray', x, y, z), maskOf('beard', x, y, z) * 0.6);
    regB[v * 4 + 2] = maskOf('bald', x, y, z) * (1 - face);
    // Mouth seam from geometry (distance to the lip line), so the triangles that stretch open with the
    // jaw span seam vertices on both lips. Side sign (+upper/-lower) lets the shader place teeth rows.
    const mouthM = maskOf('mouth', x, y, z) * (z > 0.118 ? 1 : 0);
    const dLine = y - 1.0905;
    regC[v * 4] = mouthM * Math.max(0, 1 - Math.abs(dLine) / 0.0085);
    regC[v * 4 + 3] = Math.max(-1, Math.min(1, dLine / 0.004)) * 0.5 + 0.5;
    void jawW;
    regC[v * 4 + 1] = maskOf('back', x, y, z);
    regC[v * 4 + 2] = maskOf('beard', x, y, z);
    // Fur clumps: displace along the normal where furred (streaked along the hair flow, bind -Y).
    const fur = 1 - Math.min(1, skinM);
    if (shag > 0 && fur > 0.01) {
      const nzv = vnoise(x * 55, y * 16, z * 55) * 0.65 + vnoise(x * 120, y * 40, z * 120) * 0.35;
      const amp = shag * (lo ? 0.6 : 1) * fur;
      const disp = (nzv - 0.42) * amp * 1.6;
      pos[v * 3] += nrm[v * 3] * disp; pos[v * 3 + 1] += nrm[v * 3 + 1] * disp; pos[v * 3 + 2] += nrm[v * 3 + 2] * disp;
    }
  }
  // Cavity occlusion (armpits, between fingers, under the brow) from the SDF.
  for (let v = 0; v < vcount; v++) {
    const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
    const nx0 = nrm[v * 3], ny0 = nrm[v * 3 + 1], nz0 = nrm[v * 3 + 2];
    let occ = 0, sca = 1;
    for (let s = 1; s <= 5; s++) {
      const hh = 0.006 * s * s * 0.6 + 0.004;
      const d = sdf(prims, x + nx0 * hh, y + ny0 * hh, z + nz0 * hh);
      occ += Math.max(0, hh - d) * sca;
      sca *= 0.75;
    }
    regB[v * 4 + 3] = Math.max(0.25, Math.min(1, 1 - occ * 9));
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geometry.setAttribute('aSkinIndex', new THREE.BufferAttribute(skinIndex, 4));
  geometry.setAttribute('aSkinWeight', new THREE.BufferAttribute(skinWeight, 4));
  geometry.setAttribute('aRegA', new THREE.BufferAttribute(regA, 4));
  geometry.setAttribute('aRegB', new THREE.BufferAttribute(regB, 4));
  geometry.setAttribute('aRegC', new THREE.BufferAttribute(regC, 4));
  geometry.setIndex(vcount > 65535 ? new THREE.Uint32BufferAttribute(index, 1) : new THREE.Uint16BufferAttribute(index, 1));
  // Mesh normals after clumping so fur clumps shade; blend with SDF normals to keep it soft.
  geometry.computeVertexNormals();
  const mn = geometry.getAttribute('normal') as THREE.BufferAttribute;
  const skinN = opts.skinNormals;
  for (let v = 0; v < vcount; v++) {
    if (skinN === undefined) {
      const x = mn.getX(v) * 0.7 + nrm[v * 3] * 0.3, y = mn.getY(v) * 0.7 + nrm[v * 3 + 1] * 0.3, z = mn.getZ(v) * 0.7 + nrm[v * 3 + 2] * 0.3;
      const l = Math.hypot(x, y, z) || 1;
      mn.setXYZ(v, x / l, y / l, z / l);
    } else {
      // Sculpted hero: bare skin takes more of the field's smooth normal, so the face shades as one surface, not facets.
      const w = 0.3 + (skinN - 0.3) * regA[v * 4];
      const x = mn.getX(v) * (1 - w) + nrm[v * 3] * w, y = mn.getY(v) * (1 - w) + nrm[v * 3 + 1] * w, z = mn.getZ(v) * (1 - w) + nrm[v * 3 + 2] * w;
      const l = Math.hypot(x, y, z) || 1;
      mn.setXYZ(v, x / l, y / l, z / l);
    }
  }
  geometry.computeBoundingSphere();
  return geometry;
}

/** Polygonize the bind-pose chimpanzee at grid spacing h (metres). vault: with the skull of the portrait head, so that one coat fits both. */
export function buildChimpGeometry(h: number, lo = false, vault = false): { geometry: THREE.BufferGeometry; stats: BodyStats } {
  const t0 = performance.now();
  const field = chimpField(h, lo, false, false, vault);
  const { pos, nrm, index } = polygonize(field, h);
  const geometry = shadeChimpMesh(field, pos, nrm, index);
  return { geometry, stats: { vertices: pos.length / 3, triangles: index.length / 3, ms: performance.now() - t0 } };
}

/** Mesh spacing of each part of the two coated close-up levels (creatures.ts), the sides of a digit, and whether it has
 * rings for its creases. Fur hides the close-up trunk, so its triangles go to the face and hands. */
const PORTRAIT_LEVELS = {
  0: { trunk: 0.0125, head: 0.0068, palm: 0.0125, foot: 0.0150, sides: 7, fine: false },
  3: { trunk: 0.0152, head: 0.0036, palm: 0.0066, foot: 0.0084, sides: 10, fine: true },
} as const;
export type PortraitLevel = keyof typeof PORTRAIT_LEVELS;
/** The left hand and foot in the bind box, up to where the hair of the wrist and ankle covers the seam. */
const HAND_BOX = { min: [0.270, 0.345, -0.066] as V3, max: [0.405, 0.500, 0.020] as V3 }, FOOT_BOX = { min: [0.028, -0.010, -0.100] as V3, max: [0.150, 0.098, 0.138] as V3 };
const WRIST = 0.452, ANKLE = 0.076;
/** Below the wrist or the ankle by more than `margin`. */
const onLimb = (x: number, y: number, margin: number) => (Math.abs(x) > 0.2 ? hangArm(x, y)[1] < WRIST - margin && y < 0.6 : y < ANKLE - margin);

/**
 * Levels 0 and 3 for a front end that draws the coat: the level 0 body with its head, hands and feet cut away and finer
 * ones in their place. They overlap by about a body cell; hair lies over the seam at the crown, the cheeks, the throat,
 * the wrists and the ankles.
 */
export function buildPortraitGeometry(level: PortraitLevel): THREE.BufferGeometry {
  const { trunk: h, head: spacing, palm, foot, sides, fine } = PORTRAIT_LEVELS[level];
  // (The trunk has the same palms and feet, so where the two overlap they bend as one.)
  const rough = chimpField(h, false, false, false, true, true), body = polygonize(rough, h);
  const field = chimpField(spacing, false, false, true), head = polygonize(field, spacing, PORTRAIT_BOX);
  const { min, max } = PORTRAIT_BOX, margin = 0.9 * h;
  // The old head sinks under the new one where they meet, so it never shows through bare skin.
  const inside = (v: number) => [0, 1, 2].every(k => body.pos[v * 3 + k] > min[k] + margin && body.pos[v * 3 + k] < max[k] - margin)
    || (Math.abs(body.pos[v * 3]) > 0.064 && body.pos[v * 3 + 1] > 1.1 && body.pos[v * 3 + 2] > -0.02)   // the ears, whole
    || onLimb(body.pos[v * 3], body.pos[v * 3 + 1], margin);
  const kept: number[] = [];
  for (let t = 0; t < body.index.length; t += 3) {
    const [a, b, c] = body.index.slice(t, t + 3);
    if (!(inside(a) && inside(b) && inside(c))) kept.push(a, b, c);
  }
  const parts = [{ from: shadeChimpMesh(rough, body.pos, body.nrm, kept), index: kept }];
  parts.push({ from: shadeChimpMesh(field, head.pos, head.nrm, head.index, { skinNormals: 0.85 }), index: head.index });
  const palms = chimpField(palm, false, false, false, true, true);
  for (const [box, grid] of [[HAND_BOX, palm], [FOOT_BOX, foot]] as const) for (const side of [1, -1]) {
    const patch = polygonize(palms, grid, side > 0 ? box : { min: [-box.max[0], box.min[1], box.min[2]], max: [-box.min[0], box.max[1], box.max[2]] });
    const cut: number[] = [];
    for (let t = 0; t < patch.index.length; t += 3) {
      const corners = patch.index.slice(t, t + 3);
      if (corners.some(v => onLimb(patch.pos[v * 3], patch.pos[v * 3 + 1], -margin))) cut.push(...corners);
    }
    const from = shadeChimpMesh(palms, patch.pos, patch.nrm, cut, { skinNormals: 0.85 });
    // (Below 1: skin of a hand or foot, but of no digit. Its fingers need no gaps painted between them.)
    for (let v = 0; v < from.attributes.aRegA.count; v++) from.attributes.aRegA.setY(v, 0.9);
    parts.push({ from, index: cut });
  }
  const digits = digitGeometry(sides, fine);
  parts.push({ from: digits, index: [...digits.index!.array] });
  const geometry = join(parts);
  drawHairline(geometry);
  geometry.computeBoundingSphere();
  return geometry;
}

/** One mesh of several with the same attributes, less the vertices their triangles no longer use. */
function join(parts: { from: THREE.BufferGeometry; index: number[] }[]): THREE.BufferGeometry {
  const maps = parts.map(({ index }) => { const used = new Map<number, number>(); for (const v of index) if (!used.has(v)) used.set(v, used.size); return used; });
  const starts: number[] = []; let count = 0;
  for (const used of maps) { starts.push(count); count += used.size; }
  const geometry = new THREE.BufferGeometry();
  for (const [name, { itemSize: size }] of Object.entries(parts[0].from.attributes)) {
    const out = new Float32Array(count * size);
    parts.forEach(({ from }, i) => {
      const source = from.attributes[name].array as Float32Array;
      for (const [v, to] of maps[i]) for (let k = 0; k < size; k++) out[(starts[i] + to) * size + k] = source[v * size + k];
    });
    geometry.setAttribute(name, new THREE.BufferAttribute(out, size));
  }
  const index = parts.flatMap(({ index }, i) => index.map(v => starts[i] + maps[i].get(v)!));
  geometry.setIndex(count > 65535 ? new THREE.Uint32BufferAttribute(index, 1) : new THREE.Uint16BufferAttribute(index, 1));
  return geometry;
}

/** How far forward (bind z) the hair reaches on the side of the head, by height: from under the chin to over the brow. */
const HAIRLINE: readonly [number, number][] = [[1.040, 0.110], [1.060, 0.110], [1.078, 0.108], [1.095, 0.104], [1.108, 0.099], [1.125, 0.100], [1.145, 0.099], [1.157, 0.094], [1.167, 0.091], [1.176, 0.102], [1.184, 0.112], [1.194, 0.130]];
/**
 * Where the coat stops, read off the reference photographs: hair fills the temple to just behind the eye socket and the
 * cheek to the corner of the jaw, only the ears stand bare in it, and it runs down the backs of the hands to the
 * knuckles and over the feet to the toes. The primitives' own skin shares leave all of those half bare.
 */
function drawHairline(geometry: THREE.BufferGeometry) {
  const { position, normal, aSkinIndex, aSkinWeight, aRegA } = geometry.attributes, { smoothstep, lerp } = THREE.MathUtils;
  for (let v = 0; v < position.count; v++) {
    const x = position.getX(v), y = position.getY(v), z = position.getZ(v);
    if (aRegA.getY(v) >= 1) continue;   // digits are bare
    let ear = 0, head = 0, hand = 0, foot = 0;
    for (let k = 0; k < 4; k++) {
      const bone = aSkinIndex.getComponent(v, k), w = aSkinWeight.getComponent(v, k);
      if (bone === B.earL || bone === B.earR) ear += w;
      else if (bone === B.head || bone === B.jaw || bone === B.lipU || bone === B.lipL || bone === B.brow) head += w;
      else if (bone === B.handL || bone === B.handR || bone === B.farmL || bone === B.farmR) hand += w;
      else if (bone === B.footL || bone === B.footR || bone === B.shinL || bone === B.shinR) foot += w;
    }
    let bare = aRegA.getX(v);
    if (head + ear > 0.5) {
      let i = 1;
      while (i < HAIRLINE.length - 1 && y > HAIRLINE[i][0]) i++;
      const [y0, z0] = HAIRLINE[i - 1], [y1, z1] = HAIRLINE[i];
      const line = lerp(z0, z1, THREE.MathUtils.clamp((y - y0) / (y1 - y0), 0, 1)) + 0.012 * (vnoise(x * 90, y * 90, z * 90) - 0.5)
        + 0.016 * smoothstep(y, 1.172, 1.180) * (1 - smoothstep(Math.abs(x), 0.004, 0.013));   // a point down between the arches
      bare = Math.max(smoothstep(z, line - 0.014, line + 0.009), smoothstep(ear, 0.45, 0.75));
    } else if (hand > 0.5) bare *= 1 - smoothstep(normal.getZ(v), -0.35, 0.25) * smoothstep(y + 0.022 * (vnoise(x * 70, y * 70, z * 70) - 0.5), 0.372, 0.404);
    else if (foot > 0.5) bare *= 1 - smoothstep(normal.getY(v), -0.1, 0.35) * (1 - smoothstep(z, 0.085, 0.108));
    if (hand > 0.5) bare *= 1 - smoothstep(y, 0.446, 0.472);
    aRegA.setX(v, Math.max(0, bare));
  }
}
