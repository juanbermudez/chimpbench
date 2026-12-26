// The coat: locks of hair standing on the body, for every age and sex.
//
// All body levels share one bind surface to within a few millimetres, so one coat, grown on level 0, fits each of them.
// A lock is a narrow strip that follows the skin along the hair tract it grows in and narrows to a point. Each step of it
// is skinned as the skin under it, so it bends with a belly or an elbow instead of sinking into it. webgpu/tsl-coat.ts splits it into strands and shades it.
//
// The tracts are those of a chimpanzee: back over the crown, down and back along the cheeks into a ruff, outward and
// down over the shoulders, down the upper arm, and up the forearm, so that the two meet at the elbow.
import * as THREE from 'three';
import { B } from './rig';

export interface CoatSpec {
  cards: number;
  /** Quads along a lock; the last one is a triangle. */
  segments: number;
  /** Lock width against the close-up coat's. Fewer locks are wider, so both cover the skin. */
  width: number;
}
export type CoatLevel = 'close' | 'near';
export const COAT: Record<CoatLevel, CoatSpec> = {
  close: { cards: 10_600, segments: 3, width: 1 },
  near: { cards: 6_000, segments: 2, width: 1.45 },
};
export const coatTriangles = ({ cards, segments }: CoatSpec) => cards * (2 * segments - 1);
export const coatVertices = ({ cards, segments }: CoatSpec) => cards * (2 * segments + 1);

const { smoothstep, lerp } = THREE.MathUtils;
const bell = (x: number, from: number, to: number, soft: number) => smoothstep(x, from - soft, from + soft) * (1 - smoothstep(x, to - soft, to + soft));

/** Share of a vertex's skin weight on the arm and leg segments (either side). */
interface Limbs { upperArm: number; forearm: number; hand: number; thigh: number; shin: number; foot: number }
const LIMB_OF = new Map<number, keyof Limbs>([
  [B.uarmL, 'upperArm'], [B.uarmR, 'upperArm'], [B.farmL, 'forearm'], [B.farmR, 'forearm'],
  [B.handL, 'hand'], [B.handR, 'hand'], [B.fingL, 'hand'], [B.fingR, 'hand'], [B.fingL2, 'hand'], [B.fingR2, 'hand'],
  [B.thighL, 'thigh'], [B.thighR, 'thigh'], [B.shinL, 'shin'], [B.shinR, 'shin'],
  [B.footL, 'foot'], [B.footR, 'foot'], [B.toeL, 'foot'], [B.toeR, 'foot'],
]);

/** Where the beard grows on bare skin: the chin up to the lower lip, and back along the jaw below the corner of the mouth. */
function beardAt(p: THREE.Vector3): number {
  const ax = Math.abs(p.x), chin = 1 - smoothstep(p.y, 1.076, 1.083), jaw = smoothstep(ax, 0.026, 0.036) * (1 - smoothstep(p.y, 1.096, 1.114));
  return Math.max(chin, jaw) * smoothstep(p.y, 1.036, 1.05) * smoothstep(p.z, 0.066, 0.084);
}
/** How near the face a lock of the cheek stands, 0..1: these are the whiskers that pale with the beard. */
function whiskersAt(p: THREE.Vector3): number {
  return smoothstep(p.z, 0.045, 0.088) * bell(p.y, 1.03, 1.135, 0.015);
}

const tract = new THREE.Vector3();
function lean(out: THREE.Vector3, weight: number, x: number, y: number, z: number) {
  if (weight > 0) out.lerp(tract.set(x, y, z).normalize(), Math.min(1, weight));
}
/** The way hair lies at a bind point, before it is laid onto the skin. */
export function hairTract(p: THREE.Vector3, limbs: Limbs, out: THREE.Vector3): THREE.Vector3 {
  const s = p.x < 0 ? -1 : 1, ax = Math.abs(p.x);
  // The trunk: out from the spine and down, more outward over the shoulders.
  const cape = smoothstep(p.y, 0.9, 1.02);
  out.set(s * Math.min(1, ax / 0.06) * lerp(0.28, 0.75, cape), -1, -0.12).normalize();
  lean(out, limbs.upperArm, s * 0.34, -0.92, -0.28);
  lean(out, limbs.forearm, -s * 0.18, 0.86, -0.52);
  lean(out, limbs.hand, s * 0.1, -1, 0);
  lean(out, limbs.thigh, s * 0.12, -0.9, -0.38);
  lean(out, limbs.shin, s * 0.08, -0.92, -0.34);
  lean(out, limbs.foot, 0, -0.35, 1);
  // The head: back over the crown, falling at the nape; the cheeks back and down, away from the face.
  lean(out, smoothstep(p.y, 1.06, 1.12), s * 0.3 * smoothstep(ax, 0.02, 0.07), -0.86, -0.5);
  lean(out, smoothstep(p.y, 1.14, 1.19) * smoothstep(p.z, -0.075, -0.03), s * 0.22 * smoothstep(ax, 0.01, 0.06), -0.12, -1);
  // Under the jaw it runs back to the throat; the beard falls from the chin and sweeps out along the jaw.
  lean(out, bell(p.y, 1.0, 1.06, 0.015) * smoothstep(p.z, 0.05, 0.08), s * 0.25, -0.55, -0.8);
  lean(out, beardAt(p), s * smoothstep(ax, 0.004, 0.035) * 0.7, -1, lerp(0.35, -0.55, smoothstep(ax, 0.018, 0.038)));
  return out;
}

/** Hair length at a bind point, in bind metres (an adult stands about 1.5 times its bind size). */
export function hairLength(p: THREE.Vector3, limbs: Limbs): number {
  const front = smoothstep(p.z, 0.02, 0.07) * bell(p.y, 0.6, 0.98, 0.05) * (1 - smoothstep(Math.abs(p.x), 0.09, 0.14));
  let length = lerp(0.056, 0.074, smoothstep(p.y, 0.82, 1.0));
  length = lerp(length, 0.040, front);
  length = lerp(length, 0.064, limbs.upperArm);
  length = lerp(length, 0.056, limbs.forearm);
  length = lerp(length, 0.016, limbs.hand);
  length = lerp(length, 0.054, limbs.thigh);
  length = lerp(length, 0.042, limbs.shin);
  length = lerp(length, 0.012, limbs.foot);
  const head = smoothstep(p.y, 1.05, 1.11);
  length = lerp(length, 0.054, head);                                                            // cheeks and nape
  length = lerp(length, 0.036, smoothstep(p.y, 1.13, 1.18) * smoothstep(p.z, -0.08, 0.02));        // the crown
  length = lerp(length, 0.019, (1 - smoothstep(p.y, 1.055, 1.085)) * smoothstep(p.z, 0.03, 0.06) * smoothstep(p.y, 1.02, 1.045));   // under the jaw
  return lerp(length, lerp(0.024, 0.021, smoothstep(p.y, 1.15, 1.17)), head * smoothstep(p.z, 0.078, 0.1));   // round the face, and shortest over the brow
}

/** The skin the coat grows on: nearest vertex by a grid of cells. */
function skinIndex(position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, normal: THREE.BufferAttribute | THREE.InterleavedBufferAttribute) {
  const cell = 0.018, cells = new Map<number, number[]>();
  const key = (i: number, j: number, k: number) => (i + 64) * 65536 + (j + 64) * 256 + (k + 64);
  const at = (v: number) => Math.floor(v / cell);
  for (let v = 0; v < position.count; v++) {
    const id = key(at(position.getX(v)), at(position.getY(v)), at(position.getZ(v))), list = cells.get(id);
    if (list) list.push(v); else cells.set(id, [v]);
  }
  /** The nearest vertex whose skin faces the way `n` does, so a lock on the flank never lands on the arm beside it. */
  return (p: THREE.Vector3, n: THREE.Vector3): number => {
    let best = -1, near = Infinity;
    const x = at(p.x), y = at(p.y), z = at(p.z);
    for (let i = x - 1; i <= x + 1; i++) for (let j = y - 1; j <= y + 1; j++) for (let k = z - 1; k <= z + 1; k++) {
      for (const v of cells.get(key(i, j, k)) ?? []) {
        if (normal.getX(v) * n.x + normal.getY(v) * n.y + normal.getZ(v) * n.z < 0.25) continue;
        const d = (position.getX(v) - p.x) ** 2 + (position.getY(v) - p.y) ** 2 + (position.getZ(v) - p.z) ** 2;
        if (d < near) { near = d; best = v; }
      }
    }
    return best;
  };
}

function octEncode(v: THREE.Vector3): [number, number] {
  const k = 1 / (Math.abs(v.x) + Math.abs(v.y) + Math.abs(v.z));
  const x = v.x * k, y = v.y * k;
  return v.z >= 0 ? [x, y] : [(1 - Math.abs(y)) * (x < 0 ? -1 : 1), (1 - Math.abs(x)) * (y < 0 ? -1 : 1)];
}

/**
 * Grows a coat on level 0 of the body. The seven attributes are the body's (a mesh of either is packed the same way),
 * read by tsl-coat.ts as:
 *   aRegA  bare skin at the root (below 0: the short beard, which grows on bare skin), the back mask, the hair direction (octahedral)
 *   aRegB  height over the skin, the graying and balding masks, cavity occlusion
 *   aRegC  across the lock 0..1, its seed, root to tip 0..1, and the distance from the root in bind metres
 */
export function growCoat(body: THREE.BufferGeometry, spec: CoatSpec): THREE.BufferGeometry {
  const { cards, segments } = spec;
  const { position, normal, aSkinIndex, aSkinWeight, aRegA, aRegB, aRegC } = body.attributes;
  const index = body.index!, nearest = skinIndex(position, normal);
  let state = 7;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
  const limbs: Limbs = { upperArm: 0, forearm: 0, hand: 0, thigh: 0, shin: 0, foot: 0 };
  function readLimbs(v: number) {
    limbs.upperArm = limbs.forearm = limbs.hand = limbs.thigh = limbs.shin = limbs.foot = 0;
    for (let k = 0; k < 4; k++) {
      const limb = LIMB_OF.get(aSkinIndex.getComponent(v, k));
      if (limb) limbs[limb] += aSkinWeight.getComponent(v, k);
    }
  }
  /** How much of two vertices' skin weight is on the same bones, 0..1. */
  function shared(u: number, v: number) {
    let sum = 0;
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
      if (aSkinIndex.getComponent(u, i) === aSkinIndex.getComponent(v, j)) sum += Math.min(aSkinWeight.getComponent(u, i), aSkinWeight.getComponent(v, j));
    }
    return sum;
  }
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), centre = new THREE.Vector3();
  // Locks are dealt out by the skin each has to hide, so long wide hair needs fewer of them.
  const triangles: number[] = [], sums: number[] = [];
  let total = 0;
  for (let t = 0; t < index.count; t += 3) {
    const u = index.getX(t), v = index.getX(t + 1), w = index.getX(t + 2);
    a.fromBufferAttribute(position, u); b.fromBufferAttribute(position, v); c.fromBufferAttribute(position, w);
    centre.copy(a).add(b).add(c).divideScalar(3);
    const area = b.sub(a).cross(c.sub(a)).length() / 2;
    const fur = 1 - Math.max(aRegA.getX(u), aRegA.getX(v), aRegA.getX(w));
    const beard = beardAt(centre);
    readLimbs(u);
        const cover = Math.max(smoothstep(fur, 0.25, 0.6), 3.4 * smoothstep(beard, 0.1, 1.0));
    if (!(area > 0) || cover <= 0) continue;
    // The head is looked at closest and its hair is short and fine: it takes twice its share.
    total += area * cover * (1 + 1.3 * smoothstep(centre.y, 1.04, 1.09) + 0.8 * smoothstep(centre.z, 0.06, 0.085) * smoothstep(centre.y, 1.09, 1.12)) / Math.max(0.012, hairLength(centre, limbs));
    triangles.push(t); sums.push(total);
  }
  if (!triangles.length) throw new Error('The body has no coat to grow');

  const rows = segments + 1, stride = 2 * segments + 1, count = cards * stride;
  const geometry = new THREE.BufferGeometry();
  const attribute = (name: string, size: number) => {
    const out = new THREE.BufferAttribute(new Float32Array(count * size), size);
    geometry.setAttribute(name, out);
    return out;
  };
  const points = attribute('position', 3), normals = attribute('normal', 3), joints = attribute('aSkinIndex', 4), weights = attribute('aSkinWeight', 4);
  const skin = attribute('aRegA', 4), masks = attribute('aRegB', 4), strand = attribute('aRegC', 4);
  const indices = new (count > 65535 ? Uint32Array : Uint16Array)(coatTriangles(spec) * 3);
  const root = new THREE.Vector3(), n = new THREE.Vector3(), along = new THREE.Vector3(), rootNormal = new THREE.Vector3();
  const across = new THREE.Vector3(), p = new THREE.Vector3(), tilt = new THREE.Vector3();
  let pick = 0, corner = 0;
  for (let card = 0; card < cards; card++) {
    const target = (card + random()) * total / cards;
    while (sums[pick] < target) pick++;
    const t = triangles[pick], ids = [index.getX(t), index.getX(t + 1), index.getX(t + 2)];
    const s = Math.sqrt(random()), r = random(), bary = [1 - s, s * (1 - r), s * r];
    root.set(0, 0, 0); n.set(0, 0, 0);
    for (let k = 0; k < 3; k++) {
      root.addScaledVector(a.fromBufferAttribute(position, ids[k]), bary[k]);
      n.addScaledVector(a.fromBufferAttribute(normal, ids[k]), bary[k]);
    }
    rootNormal.copy(n.normalize());
    const anchor = ids[bary[0] >= bary[1] && bary[0] >= bary[2] ? 0 : bary[1] >= bary[2] ? 1 : 2];
    readLimbs(anchor);
    const seed = random(), stray = random() < 0.1 ? 1 : 0, bare = aRegA.getX(anchor);
    // The belly folds and fills, so its hair stands a little clear of it.
    const belly = smoothstep(root.z, 0.02, 0.07) * bell(root.y, 0.60, 0.84, 0.04) * (1 - smoothstep(Math.abs(root.x), 0.10, 0.14));
    const whiskers = whiskersAt(root);
    const beard = bare > 0.5 && beardAt(root) > 0.1 ? 1 : 0;
    const length = (beard ? lerp(0.026, 0.013, smoothstep(root.y, 1.056, 1.095)) : hairLength(root, limbs)) * (0.72 + 0.5 * random()) * (1 + 0.22 * stray);
    const width = (beard ? 0.0034 : Math.min(0.0115, 0.0035 + 0.13 * length) * (1 - 0.3 * smoothstep(root.y, 1.04, 1.09))) * spec.width * (0.75 + 0.5 * random());
    // Under hair lies flat, the locks over it stand off, and a few strays stand clear of the coat.
    const lift = length * (0.07 + 0.20 * random() + 0.16 * stray) + (0.0010 + 0.22 * length * random()) * beard + 0.0035 * belly;
    // Turned about its own length, a lock is seen from the side as well as from above.
    const roll = (random() - 0.5) * (random() < 0.3 ? 2.6 : 1.1), sway = (random() - 0.5) * 0.5;
    const bend = (random() - 0.5) * (0.6 + 0.9 * smoothstep(root.y, 1.04, 1.09));
    tilt.set(random() - 0.5, random() - 0.5, random() - 0.5).multiplyScalar(0.2);
    const backMask = aRegC.getY(anchor), gray = aRegB.getY(anchor), bald = aRegB.getZ(anchor), hollow = aRegB.getW(anchor);
    const first = card * stride;
    p.copy(root);
    let skinnedAs = anchor;
    for (let row = 0; row < rows; row++) {
      const u = row / segments;
      if (row > 0) {
        p.addScaledVector(along, length / segments);
        const v = nearest(p, n);
        if (v >= 0) n.lerp(a.fromBufferAttribute(normal, v), 0.7).normalize();
        // Back to its height over the skin, whichever way the body curves away beneath it.
        if (v >= 0) p.addScaledVector(n, lift * u * (1.35 - 0.35 * u) - 0.0025 * (1 - u) - a.fromBufferAttribute(position, v).sub(p).negate().dot(n));
        else p.addScaledVector(n, lift / segments);
        // (Not onto a neighbour the lock only hangs beside, such as the flank from the arm.)
        if (v >= 0 && shared(v, skinnedAs) > 0.35) skinnedAs = v;
      } else p.addScaledVector(n, -0.0025);
      hairTract(p, limbs, along);
      along.addScaledVector(n, -along.dot(n));
      if (along.lengthSq() < 1e-4) along.set(0, 0, -1).addScaledVector(n, n.z);
      along.normalize().applyAxisAngle(n, sway + bend * u);
      across.crossVectors(n, along).normalize().applyAxisAngle(along, roll);
      const [ox, oy] = octEncode(along);
      const tip = row === segments, half = tip ? 0 : width * 0.5 * (row ? 1 - 0.45 * u : 0.6);
      for (let side = 0; side < (tip ? 1 : 2); side++) {
        const v = first + row * 2 + side, x = tip ? 0.5 : side;
        points.setXYZ(v, p.x + across.x * half * (2 * x - 1), p.y + across.y * half * (2 * x - 1), p.z + across.z * half * (2 * x - 1));
        a.copy(rootNormal).lerp(n, 0.5).add(tilt).normalize();
        normals.setXYZ(v, a.x, a.y, a.z);
        joints.setXYZW(v, aSkinIndex.getX(skinnedAs), aSkinIndex.getY(skinnedAs), aSkinIndex.getZ(skinnedAs), aSkinIndex.getW(skinnedAs));
        weights.setXYZW(v, aSkinWeight.getX(skinnedAs), aSkinWeight.getY(skinnedAs), aSkinWeight.getZ(skinnedAs), aSkinWeight.getW(skinnedAs));
        skin.setXYZW(v, beard ? -1 : bare > 0.02 ? bare : -0.72 * whiskers, backMask, ox, oy);
        masks.setXYZW(v, lift * u * (1.35 - 0.35 * u), gray, bald, hollow);
        strand.setXYZW(v, x, seed, u, length * u);
      }
      if (row < segments) {
        const k = first + row * 2;
        indices[corner++] = k; indices[corner++] = k + 1; indices[corner++] = k + 2;
        if (row < segments - 1) { indices[corner++] = k + 1; indices[corner++] = k + 3; indices[corner++] = k + 2; }
      }
    }
  }
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingSphere();
  return geometry;
}
