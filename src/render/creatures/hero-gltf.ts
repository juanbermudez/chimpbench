// Stage W6 (O): the sculpted close-up adult chimpanzee (public/models/chimp-hero-adult.glb, built reproducibly by
// scripts/build-hero-chimp-glb.ts) as the hero body level, LOD 3.
//
// The asset is bound to the procedural skeleton (rig.ts, 31 bones, the same bind pose) and carries the same vertex
// channels as body.ts's levels, so the shared body material draws it with the program it already uses for every
// other level: nothing new compiles when it arrives. The loader fetches and parses it once, checks that it is the
// asset this code expects (format, version, bone count, landmarks, attributes, weights, bounds), renames the glTF
// attributes to the material's names and hands back a BufferGeometry. Anything else (no fetch, a 404, a stale or
// damaged file) returns null and the procedural hero stays: the creature layer never waits for it.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { EAR, EYE } from './body';
import { BONE_COUNT } from './rig';

export const HERO_FORMAT = 'chimpbench-hero-chimp';
/** Raised whenever the asset's layout or the landmarks it was built on change (the build script writes it). */
export const HERO_VERSION = 1;
export const HERO_LIMITS = { minVertices: 20000, maxVertices: 65535, maxBytes: 4 * 1024 * 1024 } as const;
/** GLTFLoader's attribute names (custom accessors come back lower-cased) → the names material.ts reads. */
export const HERO_ATTRIBUTES: Record<string, { name: string; size: number }> = {
  position: { name: 'position', size: 3 }, normal: { name: 'normal', size: 3 },
  skinIndex: { name: 'aSkinIndex', size: 4 }, skinWeight: { name: 'aSkinWeight', size: 4 },
  _arega: { name: 'aRegA', size: 4 }, _aregb: { name: 'aRegB', size: 4 }, _aregc: { name: 'aRegC', size: 4 },
};
/** The body's bind-space box (body.ts polygonizes inside it) with a small margin. */
const BOUNDS = { min: [-0.46, -0.03, -0.21], max: [0.46, 1.31, 0.25] } as const;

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

interface HeroExtras { format?: unknown; version?: unknown; boneCount?: unknown; eye?: { c?: number[]; r?: number }; ear?: { c?: number[]; r?: number[]; rotY?: number } }

const near = (a: ArrayLike<number> | undefined, b: ArrayLike<number>, eps = 1e-6) => !!a && a.length === b.length && Array.from(b).every((v, i) => Math.abs(a[i] - v) <= eps);

/** Everything wrong with a parsed hero geometry (renamed attributes) and its extras; empty when it can be drawn. */
export function validateHeroGeometry(g: THREE.BufferGeometry, extras: HeroExtras | undefined): string[] {
  const problems: string[] = [];
  if (!extras || extras.format !== HERO_FORMAT) problems.push(`format ${String(extras?.format)} is not ${HERO_FORMAT}`);
  else {
    if (extras.version !== HERO_VERSION) problems.push(`version ${String(extras.version)} is not ${HERO_VERSION}`);
    if (extras.boneCount !== BONE_COUNT) problems.push(`built for ${String(extras.boneCount)} bones, the skeleton has ${BONE_COUNT}`);
    if (!near(extras.eye?.c, EYE.c) || Math.abs((extras.eye?.r ?? 0) - EYE.r) > 1e-6) problems.push('eye landmark differs from body.ts EYE');
    if (!near(extras.ear?.c, EAR.c) || !near(extras.ear?.r, EAR.r) || Math.abs((extras.ear?.rotY ?? 0) - EAR.rotY) > 1e-6) problems.push('ear landmark differs from body.ts EAR');
  }
  for (const { name, size } of Object.values(HERO_ATTRIBUTES)) {
    const a = g.getAttribute(name);
    if (!a) problems.push(`missing attribute ${name}`);
    else if (a.itemSize !== size) problems.push(`${name} has ${a.itemSize} components, not ${size}`);
  }
  if (problems.length) return problems;
  const pos = g.getAttribute('position'), n = pos.count;
  if (n < HERO_LIMITS.minVertices || n > HERO_LIMITS.maxVertices) problems.push(`${n} vertices, outside ${HERO_LIMITS.minVertices}..${HERO_LIMITS.maxVertices}`);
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
      if (!Number.isInteger(b) || b < 0 || b >= BONE_COUNT) badBone++;
      if (!Number.isFinite(w) || w < 0 || w > 1) badWeight++; else s += w;
    }
    if (Math.abs(s - 1) > 0.005) badSum++;
  }
  if (badBone) problems.push(`${badBone} joints name a bone outside the skeleton (0..${BONE_COUNT - 1})`);
  if (badWeight) problems.push(`${badWeight} weights are not finite in 0..1`);
  if (badSum) problems.push(`${badSum} vertices with weights not summing to 1`);
  if (problems.length) return problems;
  // Bounds by hand (the values are finite now), so a refused file never reaches computeBoundingBox.
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < n; v++) for (let k = 0; k < 3; k++) { const x = pos.getComponent(v, k); if (x < lo[k]) lo[k] = x; if (x > hi[k]) hi[k] = x; }
  for (let k = 0; k < 3; k++) if (lo[k] < BOUNDS.min[k] || hi[k] > BOUNDS.max[k]) { problems.push('bounds outside the bind-pose body box'); break; }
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

/** Parses the asset's bytes into the hero geometry, or throws with what is wrong with them. */
export async function parseHeroChimpGlb(data: ArrayBuffer): Promise<THREE.BufferGeometry> {
  if (data.byteLength > HERO_LIMITS.maxBytes) throw new Error(`hero asset is ${data.byteLength} bytes`);
  const gltf = await new GLTFLoader().parseAsync(data, '');
  let mesh: THREE.Mesh | null = null;
  gltf.scene.traverse(o => { if (!mesh && (o as THREE.Mesh).isMesh) mesh = o as THREE.Mesh; });
  if (!mesh) throw new Error('hero asset holds no mesh');
  const found = mesh as THREE.Mesh;
  const src = found.geometry, g = new THREE.BufferGeometry();
  for (const [from, { name }] of Object.entries(HERO_ATTRIBUTES)) { const a = src.getAttribute(from); if (a) g.setAttribute(name, a); }
  g.setIndex(src.getIndex());
  const problems = validateHeroGeometry(g, (found.userData as { chimpbench?: HeroExtras }).chimpbench);
  (found.material as THREE.Material).dispose();
  if (problems.length) throw new Error(`hero asset rejected: ${problems.join('; ')}`);
  g.computeBoundingSphere();
  return g;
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
