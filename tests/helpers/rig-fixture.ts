// Fixtures for the rig ABI gates (tests/render-rig-abi.test.ts, render-body, render-step). Everything here reads the
// rig through its symbols and touches only the 31 bones of skeleton v1, so the same code produced the reference hashes
// on the commit before ABI v2 (5a8ece89) and reproduces them after it: any drift in a v1 bone, its skinning matrix or
// a skinned vertex shows as a changed hash.
import { createHash } from 'node:crypto';
import type * as THREE from 'three';
import type { Chimp } from '../../src/types';
import { buildChimpGeometry } from '../../src/render/creatures/body';
import { BIND, BONES, PARENT, PI, computeMorph, createFK, createMorph, createPose, solveFK, writeSkin, type FKState, type Morph, type Pose } from '../../src/render/creatures/rig';

/** Bones of skeleton v1. Indices 0..30 never move (plan D1: v2 is append-only). */
export const V1_BONES = 31;
/** Floats of one animal's skinning matrices for the v1 bones: 4 texels of 4 floats each. */
export const V1_ROW_FLOATS = V1_BONES * 16;

export function sha256(...parts: ArrayBufferView[]): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(new Uint8Array(p.buffer, p.byteOffset, p.byteLength));
  return h.digest('hex');
}

/** Deterministic uniform [0, 1): the fixtures never use Math.random. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Names, parents and bind joints of bones 0..30. */
export function v1BoneTableHash(): string {
  const h = createHash('sha256');
  for (let i = 0; i < V1_BONES; i++) {
    h.update(`${BONES[i]}:${PARENT[i]}:`);
    h.update(new Uint8Array(BIND.buffer, BIND.byteOffset + i * 12, 12));
  }
  return h.digest('hex');
}

const AGES: [number, 'male' | 'female', number][] = [[28, 'male', 0.5], [22, 'female', 0.3], [6, 'male', 0.7], [0.8, 'female', 0.5], [44, 'male', 0.9]];

/** A morph for fixture k: adult male, adult female, juvenile, infant, elder in turn. */
export function seededMorph(k: number, out: Morph = createMorph()): Morph {
  const [age, sex, build] = AGES[k % AGES.length];
  computeMorph({ age, sex, appearance: { build, brow: 0.2 + 0.15 * (k % 5), ears: 0.9 - 0.2 * (k % 4) } } as unknown as Chimp, out);
  return out;
}

/**
 * Fills a pose from a seeded stream: Euler channels of the v1 bones, root, face channels and IK targets, weights and
 * end locks on a seeded subset of limbs. The v2 scapula channels are left at zero (identity).
 */
export function seededPose(pose: Pose, rnd: () => number): void {
  const v = pose.v;
  v.fill(0);
  for (let i = 0; i < V1_BONES * 3; i++) v[i] = (rnd() - 0.5) * 1.4;
  v[PI.root] = (rnd() - 0.5) * 0.2; v[PI.root + 1] = 0.45 + rnd() * 0.35; v[PI.root + 2] = (rnd() - 0.5) * 0.2;
  v[PI.ground] = rnd() < 0.5 ? 1 : 0;
  v[PI.mouth] = rnd(); v[PI.funnel] = rnd(); v[PI.grin] = rnd(); v[PI.bristle] = rnd(); v[PI.eyes] = rnd();
  v[PI.look] = rnd();
  for (let l = 0; l < 4; l++) {
    const o = PI.ik + l * 5, side = l % 2 ? -1 : 1, arm = l < 2;
    v[o] = side * (arm ? 0.05 + rnd() * 0.4 : 0.02 + rnd() * 0.25);
    v[o + 1] = arm ? 0.15 + rnd() * 1.1 : rnd() * 0.4;
    v[o + 2] = (rnd() - 0.4) * 0.8;
    const mode = rnd();
    v[o + 3] = mode < 0.3 ? 0 : mode < 0.75 ? 1 : rnd();
    const lock = rnd();
    v[o + 4] = lock < 0.4 ? 0 : lock < 0.8 ? 1 : rnd();
    v[PI.contact + l] = rnd() < 0.5 ? 1 : 0;
  }
  v[PI.brow] = rnd() * 2 - 1; v[PI.press] = rnd(); v[PI.upperTeethCover] = rnd();
}

export interface SeededSolve { pose: Pose; morph: Morph; fk: FKState; look: Float32Array | null; lag: Float32Array | null; bodyQ: Float32Array; origin: [number, number, number]; lift: number }

/** Pose k of the fixture set, solved. Every third pose aims the head, every fourth carries a head-lag residual. */
export function seededSolve(k: number, out?: SeededSolve): SeededSolve {
  const rnd = mulberry32(0x5eed0000 + k);
  const s: SeededSolve = out ?? { pose: createPose(), morph: createMorph(), fk: createFK(), look: null, lag: null, bodyQ: new Float32Array(4), origin: [0, 0, 0], lift: 0 };
  seededPose(s.pose, rnd);
  seededMorph(k, s.morph);
  s.look = k % 3 === 0 ? new Float32Array([(rnd() - 0.5) * 6, rnd() * 2.5, 1 + rnd() * 5]) : null;
  s.lag = k % 4 === 1 ? new Float32Array([(rnd() - 0.5) * 0.3, (rnd() - 0.5) * 0.3, (rnd() - 0.5) * 0.3]) : null;
  const yaw = rnd() * Math.PI * 2, pitch = (rnd() - 0.5) * 0.5;
  // bodyQ = yaw about Y, then pitch about X.
  const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2), cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2);
  s.bodyQ[0] = cy * sp; s.bodyQ[1] = sy * cp; s.bodyQ[2] = -sy * sp; s.bodyQ[3] = cy * cp;
  s.origin = [(rnd() - 0.5) * 400, rnd() * 30, (rnd() - 0.5) * 400];
  s.lift = (rnd() - 0.5) * 0.1;
  solveFK(s.pose, s.morph, s.fk, s.look, undefined, s.lag ?? undefined);
  return s;
}

/** The v1 bones' skinning matrices of fixture pose k: the first V1_ROW_FLOATS floats of the animal's row. */
export function seededSkinRow(k: number, row: Float32Array, scratch?: SeededSolve): SeededSolve {
  const s = seededSolve(k, scratch);
  writeSkin(s.fk, s.morph, s.bodyQ, s.origin[0], s.origin[1], s.origin[2], s.lift, row, 0, s.pose);
  return s;
}

/**
 * Linear blend skinning as the vertex shader does it (material.ts cSkin): the weighted sum of the four bone matrices
 * applied to the bind position. Double arithmetic on the float32 row, written back as float32.
 */
export function skinPositions(geometry: THREE.BufferGeometry, row: Float32Array, out: Float32Array): void {
  const pos = geometry.getAttribute('position'), si = geometry.getAttribute('aSkinIndex'), sw = geometry.getAttribute('aSkinWeight');
  for (let v = 0; v < pos.count; v++) {
    const x = pos.getX(v), y = pos.getY(v), z = pos.getZ(v);
    let ox = 0, oy = 0, oz = 0;
    for (let c = 0; c < 4; c++) {
      const w = sw.getComponent(v, c);
      if (w === 0) continue;
      const o = Math.round(si.getComponent(v, c)) * 16;
      ox += w * (row[o] * x + row[o + 4] * y + row[o + 8] * z + row[o + 12]);
      oy += w * (row[o + 1] * x + row[o + 5] * y + row[o + 9] * z + row[o + 13]);
      oz += w * (row[o + 2] * x + row[o + 6] * y + row[o + 10] * z + row[o + 14]);
    }
    out[v * 3] = ox; out[v * 3 + 1] = oy; out[v * 3 + 2] = oz;
  }
}

/** Every attribute (sorted by name) and the index of a geometry, as one hash. */
export function geometryHash(geometry: THREE.BufferGeometry): string {
  const h = createHash('sha256');
  for (const name of Object.keys(geometry.attributes).sort()) {
    const a = geometry.getAttribute(name).array as ArrayBufferView;
    h.update(`${name}:${geometry.getAttribute(name).itemSize}:`);
    h.update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
  }
  const index = geometry.getIndex();
  if (index) { const a = index.array as ArrayBufferView; h.update('index:'); h.update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)); }
  return h.digest('hex');
}

/** The procedural body levels as creatures.ts builds them: name, spacing, low-detail flag. */
export const BODY_LEVELS: readonly [string, number, boolean][] = [['lod0', 0.0125, false], ['lod1', 0.019, true], ['lod2', 0.033, true], ['lod3', 0.009, false], ['proxy', 0.045, true]];

const built = new Map<string, THREE.BufferGeometry>();
export function bodyLevel(name: string): THREE.BufferGeometry {
  let g = built.get(name);
  if (!g) {
    const level = BODY_LEVELS.find(l => l[0] === name);
    if (!level) throw new Error(`no body level named ${name}`);
    g = buildChimpGeometry(level[1], level[2]).geometry;
    built.set(name, g);
  }
  return g;
}

/** Hashes of the 64 fixture poses: the v1 skinning rows, and the coarse level's vertices skinned by them. */
export function skinFixtureHashes(poses = 64): { rows: string; positions: string } {
  const row = new Float32Array(1024), g = bodyLevel('lod2');
  const out = new Float32Array(g.getAttribute('position').count * 3);
  const rows = createHash('sha256'), positions = createHash('sha256');
  let scratch: SeededSolve | undefined;
  for (let k = 0; k < poses; k++) {
    scratch = seededSkinRow(k, row, scratch);
    rows.update(new Uint8Array(row.buffer, 0, V1_ROW_FLOATS * 4));
    skinPositions(g, row, out);
    positions.update(new Uint8Array(out.buffer, 0, out.byteLength));
  }
  return { rows: rows.digest('hex'), positions: positions.digest('hex') };
}
