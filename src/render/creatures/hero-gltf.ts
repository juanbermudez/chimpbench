// Stage W6 (O): the sculpted close-up adult chimpanzee (public/models/chimp-hero-adult.glb, built reproducibly by
// scripts/build-hero-chimp-glb.ts) as the hero body level, LOD 3.
//
// The asset is bound to the procedural skeleton (rig.ts, the same bind pose) and carries the same vertex channels as
// body.ts's levels, so the shared body material draws it with the program it already uses for every other level:
// nothing new compiles when it arrives. The loader fetches and parses it once, checks that it is an asset this code
// can draw (an ABI in HERO_ABI, with that ABI's format and bone count; landmarks, attributes, weights, bounds), renames
// the glTF attributes to the material's names and hands back a BufferGeometry. Anything else (no fetch, a 404, a stale
// or damaged file) returns null and the procedural hero stays: the creature layer never waits for it.
//
// The skeleton only ever grows at its end (rig.ts), so a file built for the first 31 bones (ABI 1, the committed
// asset) skins correctly on the 33-bone skeleton as long as it names no bone past its own count.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { EAR, EYE } from './body';
import { BONES, FACS_NAMES, POSE_SIZE, ROW_ABI, ROW_TEXELS } from './rig';

/**
 * The asset layouts the loader knows, by the `version` in a file's extras. A file is accepted when its version is
 * here, its format and bone count are that entry's and every joint it names is below that bone count; an ABI 2 file
 * must also carry this build's row layout (rig.ts ROW_ABI) and expression channel list (FACS_NAMES), in order.
 */
export const HERO_ABI = {
  1: { boneCount: 31, format: 'chimpbench-hero-chimp', maxVertices: 65535, maxBytes: 4 * 1024 * 1024, parts: ['body'] },
  2: { boneCount: 33, format: 'chimpbench-chimp-family', maxVertices: 28000, maxCardVertices: 2048, maxBytes: 860000, parts: ['body', 'face', 'eye-pair', 'oral', 'groom'] },
} as const;
export type HeroAbiVersion = keyof typeof HERO_ABI;
/** What scripts/build-hero-chimp-glb.ts writes: the committed asset is ABI 1. */
export const HERO_VERSION = 1;
export const HERO_FORMAT = HERO_ABI[HERO_VERSION].format;
export const HERO_LIMITS = { minVertices: 20000, maxVertices: HERO_ABI[HERO_VERSION].maxVertices, maxBytes: HERO_ABI[HERO_VERSION].maxBytes } as const;
/** GLTFLoader's attribute names (custom accessors come back lower-cased) → the names material.ts reads. */
export const HERO_ATTRIBUTES: Record<string, { name: string; size: number }> = {
  position: { name: 'position', size: 3 }, normal: { name: 'normal', size: 3 },
  skinIndex: { name: 'aSkinIndex', size: 4 }, skinWeight: { name: 'aSkinWeight', size: 4 },
  _arega: { name: 'aRegA', size: 4 }, _aregb: { name: 'aRegB', size: 4 }, _aregc: { name: 'aRegC', size: 4 },
};
/** The body's bind-space box (body.ts polygonizes inside it) with a small margin. */
export const HERO_BOUNDS = { min: [-0.46, -0.03, -0.21], max: [0.46, 1.31, 0.25] } as const;

/**
 * Where the asset is served from: public/models under the app's base (Vite copies public/ into the build and serves it
 * in dev). The static page build (vite.static.config.ts) copies no public files, so there it is bundled as an asset
 * next to the code instead (Vite emits the file named in `new URL(…, import.meta.url)` and rewrites the URL).
 */
export function heroAssetUrl(): string {
  const env = (import.meta as ImportMeta & { env?: { BASE_URL?: string; VITE_STATIC?: string } }).env;
  if (env?.VITE_STATIC === '1') return new URL('../../../public/models/chimp-hero-adult.glb', import.meta.url).href;
  const base = env?.BASE_URL ?? '/';
  return `${base.endsWith('/') ? base : `${base}/`}models/chimp-hero-adult.glb`;
}

interface HeroExtras { format?: unknown; version?: unknown; boneCount?: unknown; rowAbi?: unknown; facs?: unknown; eye?: { c?: number[]; r?: number }; ear?: { c?: number[]; r?: number[]; rotY?: number } }
/** The table entry a file's extras name, or null when its version is not one the loader knows. */
export function heroAbi(extras: { version?: unknown } | undefined): (typeof HERO_ABI)[HeroAbiVersion] | null {
  const v = extras?.version;
  return v === 1 || v === 2 ? HERO_ABI[v] : null;
}

const near = (a: ArrayLike<number> | undefined, b: ArrayLike<number>, eps = 1e-6) => !!a && a.length === b.length && Array.from(b).every((v, i) => Math.abs(a[i] - v) <= eps);

function headerProblems(extras: HeroExtras | undefined, bytes?: number): string[] {
  const problems: string[] = [];
  const abi = heroAbi(extras);
  if (!extras || !abi) problems.push(`version ${String(extras?.version)} is not a hero ABI (${Object.keys(HERO_ABI).join(', ')})`);
  else {
    if (extras.format !== abi.format) problems.push(`format ${String(extras.format)} is not ${abi.format}`);
    if (extras.boneCount !== abi.boneCount) problems.push(`built for ${String(extras.boneCount)} bones, ABI ${String(extras.version)} has ${abi.boneCount}`);
    if (extras.version === 2) {
      if (extras.rowAbi !== ROW_ABI) problems.push(`row ABI ${String(extras.rowAbi)} is not ${ROW_ABI}`);
      const facs = extras.facs;
      if (!Array.isArray(facs) || facs.length !== FACS_NAMES.length || FACS_NAMES.some((name, i) => facs[i] !== name)) problems.push('expression channels differ from rig.ts FACS_NAMES');
    }
    if (bytes !== undefined && bytes > abi.maxBytes) problems.push(`${bytes} bytes, over the ${abi.maxBytes} of ABI ${String(extras.version)}`);
  }
  return problems;
}

type AdultPart = typeof HERO_ABI[2]['parts'][number];
export interface AdultHeroParts {
  parts: Record<AdultPart, THREE.SkinnedMesh>;
  scale: number;
  offset: [number, number, number];
}

/** ABI 2 puts the header on the common parent. A body alone has no face or eyes. */
export function adultHeroParts(scene: THREE.Object3D, bytes?: number): AdultHeroParts {
  const root = scene.children[0], meta = root?.userData.chimpbench;
  const abi = HERO_ABI[2];
  if (scene.children.length !== 1 || meta?.version !== 2 || meta.lod !== 3 ||
      meta.family?.name !== 'adult-male' || meta.family.id !== 0) throw new Error('expected adult-male LOD 3');
  const problems = headerProblems(meta, bytes);
  if (problems.length) throw new Error(problems.join('; '));
  if (meta.rowTexels !== ROW_TEXELS || meta.poseSize !== POSE_SIZE) throw new Error('incompatible adult pose layout');
  const { offset, scale } = meta.quant ?? {};
  if (!Array.isArray(offset) || offset.length !== 3 || !offset.every(Number.isFinite) ||
      !Number.isFinite(scale) || scale <= 0) throw new Error('invalid adult position quantization');
  if (!near(meta.landmarks?.eyeL, EYE.c) || !near(meta.landmarks?.eyeR, [-EYE.c[0], EYE.c[1], EYE.c[2]]) ||
      meta.landmarks?.eyeRadius !== EYE.r ||
      !near(meta.landmarks?.earL, EAR.c)) throw new Error('incompatible adult landmarks');

  const meshes: THREE.SkinnedMesh[] = [];
  root.traverse(o => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.SkinnedMesh); });
  const parts = {} as AdultHeroParts['parts'];
  let vertices = 0, triangles = 0;
  if (meshes.length !== abi.parts.length || !Array.isArray(meta.parts) || meta.parts.length !== abi.parts.length)
    throw new Error('incomplete adult parts');
  for (const name of abi.parts) {
    const mesh = meshes.find(m => m.name === name);
    if (!mesh?.isSkinnedMesh || !meta.parts.includes(name)) throw new Error(`invalid adult parts: missing ${name}`);
    const bones = mesh.skeleton.bones;
    if (bones.length !== BONES.length || BONES.some((bone, i) => bone !== bones[i].name)) throw new Error(`${name} joint order`);
    const g = mesh.geometry, n = g.getAttribute('position')?.count;
    if (!n || !g.index?.count || g.index.count % 3) throw new Error(`${name} missing vertices or triangles`);
    for (const [attr, size] of Object.entries({ position: 3, normal: 3, skinIndex: 4, skinWeight: 4, uv: 2,
      tangent: 4, _part: 1, _furlen: 1, [name === 'groom' ? 'uv1' : '_aux']: name === 'groom' ? 2 : 4 })) {
      const a = g.getAttribute(attr);
      if (a?.count !== n || a.itemSize !== size) throw new Error(`${name} malformed ${attr}`);
    }
    if (!g.getAttribute('position').normalized || !(g.getAttribute('position').array instanceof Int16Array)) throw new Error(`${name} requires normalized positions`);
    if (name === 'groom') {
      if (n > abi.maxCardVertices || g.index.count / 3 > 1536) throw new Error('groom over budget');
    } else {
      vertices += n;
      triangles += g.index.count / 3;
    }
    parts[name] = mesh;
  }
  if (vertices > abi.maxVertices || triangles > 52000) throw new Error('adult over budget');
  return { parts, scale, offset: [offset[0], offset[1], offset[2]] };
}

/** Checks the single-mesh hero after renaming its attributes. */
export function validateHeroGeometry(g: THREE.BufferGeometry, extras: HeroExtras | undefined, bytes?: number): string[] {
  const problems = headerProblems(extras, bytes);
  const abi = heroAbi(extras);
  if (extras && abi) {
    if (!near(extras.eye?.c, EYE.c) || Math.abs((extras.eye?.r ?? 0) - EYE.r) > 1e-6) problems.push('eye landmark differs from body.ts EYE');
    if (!near(extras.ear?.c, EAR.c) || !near(extras.ear?.r, EAR.r) || Math.abs((extras.ear?.rotY ?? 0) - EAR.rotY) > 1e-6) problems.push('ear landmark differs from body.ts EAR');
  }
  for (const { name, size } of Object.values(HERO_ATTRIBUTES)) {
    const a = g.getAttribute(name);
    if (!a) problems.push(`missing attribute ${name}`);
    else if (a.itemSize !== size) problems.push(`${name} has ${a.itemSize} components, not ${size}`);
  }
  if (problems.length || !abi) return problems;
  const pos = g.getAttribute('position'), n = pos.count, bones = abi.boneCount;
  // (The floor is the first asset's: a body this code can draw whole is at least that fine.)
  if (n < HERO_LIMITS.minVertices || n > abi.maxVertices) problems.push(`${n} vertices, outside ${HERO_LIMITS.minVertices}..${abi.maxVertices}`);
  for (const { name } of Object.values(HERO_ATTRIBUTES)) if (g.getAttribute(name).count !== n) problems.push(`${name} has ${g.getAttribute(name).count} items for ${n} vertices`);
  if (problems.length) return problems;
  // Every value is checked before anything else reads it: a NaN or an infinity would reach three.js's bounds helpers
  // (which log) and the skinning shader (W6.2), and a joint past the skeleton reads past the bone texture.
  const index = g.getIndex();
  if (!index || index.count % 3 || index.count < n) problems.push('missing or short index');
  else {
    let bad = 0;
    for (let i = 0; i < index.count; i++) { const k = index.getX(i); if (!Number.isInteger(k) || k < 0 || k >= n) bad++; }
    if (bad) problems.push(`${bad} indices are not vertices 0..${n - 1}`);
  }
  for (const name of ['position', 'normal', 'aRegA', 'aRegB', 'aRegC']) {
    const a = g.getAttribute(name), unit = name.startsWith('aReg');
    let bad = 0;
    for (let v = 0; v < n; v++) for (let k = 0; k < a.itemSize; k++) {
      const x = a.getComponent(v, k);
      if (!Number.isFinite(x) || (unit && (x < 0 || x > 1))) bad++;
    }
    if (bad) problems.push(`${bad} ${name} values are not finite${unit ? ' in 0..1' : ''}`);
  }
  const si = g.getAttribute('aSkinIndex'), sw = g.getAttribute('aSkinWeight');
  let badBone = 0, badWeight = 0, badSum = 0;
  for (let v = 0; v < n; v++) {
    let s = 0;
    for (let k = 0; k < 4; k++) {
      const b = si.getComponent(v, k), w = sw.getComponent(v, k);
      if (!Number.isInteger(b) || b < 0 || b >= bones) badBone++;
      if (!Number.isFinite(w) || w < 0 || w > 1) badWeight++; else s += w;
    }
    if (Math.abs(s - 1) > 0.005) badSum++;
  }
  if (badBone) problems.push(`${badBone} joints name a bone outside the skeleton (0..${bones - 1})`);
  if (badWeight) problems.push(`${badWeight} weights are not finite in 0..1`);
  if (badSum) problems.push(`${badSum} vertices with weights not summing to 1`);
  if (problems.length) return problems;
  // Bounds by hand (the values are finite now), so a refused file never reaches computeBoundingBox.
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < n; v++) for (let k = 0; k < 3; k++) { const x = pos.getComponent(v, k); if (x < lo[k]) lo[k] = x; if (x > hi[k]) hi[k] = x; }
  for (let k = 0; k < 3; k++) if (lo[k] < HERO_BOUNDS.min[k] || hi[k] > HERO_BOUNDS.max[k]) { problems.push('bounds outside the bind-pose body box'); break; }
  // Landmarks: the eyeball and the ear plate are where the material paints them.
  let eye = 0, ear = 0;
  for (let v = 0; v < n; v++) {
    const x = Math.abs(pos.getX(v)), y = pos.getY(v), z = pos.getZ(v);
    if (Math.hypot(x - EYE.c[0], y - EYE.c[1], z - EYE.c[2]) < EYE.r + 0.003) eye++;
    if (Math.hypot(x - EAR.c[0], y - EAR.c[1], z - EAR.c[2]) < 0.03) ear++;
  }
  if (eye < 60) problems.push(`only ${eye} vertices round the eyes`);
  if (ear < 200) problems.push(`only ${ear} vertices on the ears`);
  return problems;
}

/** Closedness and size of a hero mesh: boundary edges (one triangle), directed edges without an opposite partner, volume. */
export function heroMeshReport(g: THREE.BufferGeometry) {
  const pos = g.getAttribute('position'), index = g.getIndex()!, n = pos.count;
  const directed = new Map<number, number>(), uses = new Map<number, number>();
  let volume = 0;
  for (let t = 0; t < index.count; t += 3) {
    const a = index.getX(t), b = index.getX(t + 1), c = index.getX(t + 2);
    for (const [u, v] of [[a, b], [b, c], [c, a]]) {
      const k = u < v ? u * n + v : v * n + u;
      directed.set(k, (directed.get(k) ?? 0) + (u < v ? 1 : -1));
      uses.set(k, (uses.get(k) ?? 0) + 1);
    }
    const ax = pos.getX(a), ay = pos.getY(a), az = pos.getZ(a), bx = pos.getX(b), by = pos.getY(b), bz = pos.getZ(b), cx = pos.getX(c), cy = pos.getY(c), cz = pos.getZ(c);
    volume += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  }
  let boundaryEdges = 0, unpairedEdges = 0, pinchedEdges = 0;
  for (const [k, u] of uses) { if (u === 1) boundaryEdges++; else if (u > 2) pinchedEdges++; if (directed.get(k) !== 0) unpairedEdges++; }
  return { vertices: n, triangles: index.count / 3, boundaryEdges, unpairedEdges, pinchedEdges, volume };
}

/**
 * The hero geometry of a single-mesh glTF scene (attributes renamed to the material's), or throws with
 * what is wrong with it. `bytes` is the file's size when known. The source material is freed; the scene is not kept.
 */
export function heroGeometryFromScene(scene: THREE.Object3D, bytes?: number): THREE.BufferGeometry {
  const meshes: THREE.Mesh[] = [];
  scene.traverse(o => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });
  if (!meshes.length) throw new Error('hero asset holds no mesh');
  if (meshes.length !== 1) throw new Error('legacy hero requires a single mesh');
  const [found] = meshes;
  const src = found.geometry, g = new THREE.BufferGeometry();
  for (const [from, { name }] of Object.entries(HERO_ATTRIBUTES)) { const a = src.getAttribute(from); if (a) g.setAttribute(name, a); }
  g.setIndex(src.getIndex());
  const problems = validateHeroGeometry(g, (found.userData as { chimpbench?: HeroExtras }).chimpbench, bytes);
  (found.material as THREE.Material).dispose();
  if (problems.length) throw new Error(`hero asset rejected: ${problems.join('; ')}`);
  g.computeBoundingSphere();
  return g;
}

/** Parses the asset's bytes into the hero geometry, or throws with what is wrong with them. */
export async function parseHeroChimpGlb(data: ArrayBuffer): Promise<THREE.BufferGeometry> {
  if (data.byteLength > HERO_LIMITS.maxBytes) throw new Error(`hero asset is ${data.byteLength} bytes`);
  const gltf = await new GLTFLoader().parseAsync(data, '');
  return heroGeometryFromScene(gltf.scene, data.byteLength);
}

/**
 * Fetches and parses the hero asset. Resolves null (never rejects) when it cannot be had: no fetch (Node, old
 * browsers), a failed request, an aborted one, or a file this code does not accept. The reason goes to `onFail` when
 * given; nothing is logged.
 */
export async function loadHeroChimpAsset(opts: { url?: string; fetch?: typeof fetch; signal?: AbortSignal; onFail?: (reason: string) => void } = {}): Promise<THREE.BufferGeometry | null> {
  const get = opts.fetch ?? (typeof fetch === 'function' ? fetch : null);
  if (!get) { opts.onFail?.('no fetch'); return null; }
  try {
    const response = await get(opts.url ?? heroAssetUrl(), { signal: opts.signal });
    if (!response.ok) { opts.onFail?.(`HTTP ${response.status}`); return null; }
    return await parseHeroChimpGlb(await response.arrayBuffer());
  } catch (error) {
    opts.onFail?.(error instanceof Error ? error.message : String(error));
    return null;
  }
}
