import { B, BIND, BONES, BONE_COUNT, FACS_NAMES, PARENT, POSE_SIZE, ROW_ABI, ROW_TEXELS, SCAP_MASK,
  bodyMass, computeMorph, createMorph, joint, type Morph } from '../../src/render/creatures/rig.ts';
import type { Chimp } from '../../src/types.ts';
import { canonical, invariant, sha256 } from './canonical.ts';
import { clamp, unit, type Vec3 } from './pack-glb.ts';

export const families = [
  { id: 0, name: 'adult-male', ref: { age: 22, sex: 'male' }, mass: 45, size: 1, head: 1,
    teeth: 32, bodyTriangles: 21_000, faceTriangles: 7_400, lod0Triangles: 6_350, lod0Bytes: 130_000, lod0BustVertices: 4_200, cards: 256 },
  { id: 1, name: 'adult-female', ref: { age: 22, sex: 'female' }, mass: 36, size: .9283, head: 1.0379,
    teeth: 32, bodyTriangles: 21_000, faceTriangles: 7_400, lod0Triangles: 6_350, lod0Bytes: 130_000, lod0BustVertices: 4_200, cards: 256 },
  { id: 2, name: 'juvenile', ref: { age: 7, sex: 'male' }, mass: 19, size: .7502, head: 1.1545,
    teeth: 28, bodyTriangles: 17_000, faceTriangles: 6_400, lod0Triangles: 3_100, lod0Bytes: 80_000, lod0BustVertices: 2_700, cards: 192 },
  { id: 3, name: 'infant', ref: { age: 1.5, sex: 'male' }, mass: 6, size: .5109, head: 1.3990,
    teeth: 20, bodyTriangles: 7_500, faceTriangles: 3_500, lod0Triangles: 1_800, lod0Bytes: 60_000, lod0BustVertices: 2_000, cards: 128 },
] as const;
export type Family = typeof families[number];

export const round = (value: number) => Math.round(value * 1e6) / 1e6;
export const rigHash = sha256(canonical({
  bones: BONES, parents: [...PARENT], joints: BONES.map(name => joint(name).map(round)), rowAbi: ROW_ABI, facs: FACS_NAMES,
}));

export function referenceMorph(family: Family) {
  invariant(BONE_COUNT === 33 && POSE_SIZE === 136 && ROW_TEXELS === 160 && ROW_ABI === 2, 'Character rig ABI changed');
  const morph = createMorph();
  computeMorph({ ...family.ref, appearance: { build: .5, brow: .5, ears: .5 } } as Chimp, morph);
  invariant(bodyMass(family.ref.age, family.ref.sex) === family.mass &&
    Math.abs(morph.relSize - family.size) < .0005 && Math.abs(morph.headScale - family.head) < .0005,
  `Reference morph changed for ${family.name}`);
  return morph;
}

export function morphHash(morph: Morph) {
  return sha256(canonical({ scale: Array.from(morph.scale, round), len: Array.from(morph.len, round) }));
}

export type UV = [number, number];
export interface Vertex {
  p: Vec3;
  n: Vec3;
  uv: UV;
  uvRoot?: UV;
  lipSide?: number;
  joints: number[];
  weights: number[];
  part: number;
  fur: number;
  ao: number;
  tangent?: [number, number, number, number];
}

export function normalizedWeights(influences: readonly [number, number][]) {
  const top = influences.filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, 4);
  const total = top.reduce((sum, [, weight]) => sum + weight, 0);
  invariant(total > 0, 'Unweighted vertex');
  const scaled = top.map(([, weight]) => weight / total * 255);
  const weights = scaled.map(Math.floor);
  const remainder = scaled.map((weight, i) => [i, weight - weights[i]] as const)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const missing = 255 - weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < missing; i++) weights[remainder[i][0]]++;
  const joints = weights.map((weight, i) => weight ? top[i][0] : 0);
  while (weights.length < 4) { weights.push(0); joints.push(0); }
  return { joints, weights };
}

export const rigid = (bone: number) => ({ joints: [bone, 0, 0, 0], weights: [255, 0, 0, 0] });

export function skinWeights(p: Vec3, joints: number[], weights: number[], face: boolean) {
  const map = new Map<number, number>();
  for (const [i, joint] of joints.entries()) {
    let bone = joint;
    if (face && bone !== B.head && bone !== B.neck && bone !== B.jaw && bone !== B.brow) {
      bone = bone === B.lipL ? B.jaw : B.head;
    }
    map.set(bone, (map.get(bone) ?? 0) + weights[i]);
  }
  const mask = SCAP_MASK;
  const x = Math.abs(p[0]) - mask.c[0], y = p[1] - mask.c[1], z = p[2] - mask.c[2];
  const cz = Math.cos(mask.rotZ), sz = Math.sin(mask.rotZ), cy = Math.cos(mask.rotY), sy = Math.sin(mask.rotY);
  const horizontal = cz * x + sz * y;
  const rho = Math.hypot((cy * horizontal - sy * z) / mask.r[0], (cz * y - sz * x) / mask.r[1],
    (sy * horizontal + cy * z) / mask.r[2]);
  const t = clamp((rho - .55) / .45), transfer = mask.peak * (1 - t * t * (3 - 2 * t));
  if (!face && transfer > 0) {
    let collected = 0;
    for (const bone of [B.spine, B.chest, p[0] < 0 ? B.clavR : B.clavL]) {
      const weight = map.get(bone) ?? 0;
      map.set(bone, weight * (1 - transfer));
      collected += weight * transfer;
    }
    map.set(p[0] < 0 ? B.scapR : B.scapL, collected);
  }
  return normalizedWeights([...map.entries()]);
}

export function refFrame(vertex: Pick<Vertex, 'joints' | 'weights'>, morph: Morph) {
  const scale: Vec3 = [0, 0, 0], translation: Vec3 = [0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const weight = vertex.weights[i] / 255, a = vertex.joints[i] * 3;
    for (let axis = 0; axis < 3; axis++) {
      const s = morph.scale[a + axis];
      scale[axis] += weight * s;
      translation[axis] += weight * (1 - s) * BIND[a + axis];
    }
  }
  return { scale, translation };
}

export function referenceVertex(vertex: Vertex, morph: Morph): Vertex {
  const { scale, translation } = refFrame(vertex, morph);
  const { tangent } = vertex;
  return { ...vertex,
    p: vertex.p.map((p, i) => scale[i] * p + translation[i]) as Vec3,
    n: unit(vertex.n.map((n, i) => n / scale[i]) as Vec3),
    ...(tangent ? { tangent: [...unit([tangent[0] * scale[0], tangent[1] * scale[1], tangent[2] * scale[2]]), tangent[3]] } : {}),
  };
}

export function canonicalVertex(vertex: Vertex, morph: Morph): Vertex {
  const { scale, translation } = refFrame(vertex, morph);
  const { tangent } = vertex;
  return { ...vertex,
    p: vertex.p.map((p, i) => (p - translation[i]) / scale[i]) as Vec3,
    n: unit(vertex.n.map((n, i) => n * scale[i]) as Vec3),
    ...(tangent ? { tangent: [...unit([tangent[0] / scale[0], tangent[1] / scale[1], tangent[2] / scale[2]]), tangent[3]] } : {}),
  };
}
