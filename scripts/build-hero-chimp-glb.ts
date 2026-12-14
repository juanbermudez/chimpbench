// Builds the sculpted close-up adult chimpanzee (the hero level, LOD 3) as a binary glTF, reproducibly:
//   pnpm exec tsx scripts/build-hero-chimp-glb.ts           writes public/models/chimp-hero-adult.glb
//   pnpm exec tsx scripts/build-hero-chimp-glb.ts --check   rebuilds in memory, checks it byte for byte and validates it
//
// Original geometry, built from the same signed distance field as the procedural levels (body.ts) plus the close-up
// anatomy of HERO_SCULPT: lid margins, nostrils and alae, philtrum, cheek bone, ear concha, antihelix and tragus,
// knuckles, knuckle-walking pads, palm pads, finger and toe grooves. The field is polygonized at the hero spacing and
// then refined where a close camera looks (face and ears to ~2.4 mm, the rest of the head, hands and feet to ~4.5 mm):
// edges are split conformingly (no T-junctions, so the surface stays closed), every new vertex is projected onto the
// field, and the refined vertices are relaxed along the surface. Skin weights, regions, fur clumping and occlusion
// come from body.ts's shadeChimpMesh, so the asset binds to the same 31-bone skeleton and drives the same material
// channels as every other level. Attributes are stored compactly: positions as floats, normals as normalized shorts,
// joints as bytes, weights (summing to exactly 255) and region channels as normalized bytes, one 16-bit index buffer.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { EAR, EYE, HERO_SPACING, chimpField, polygonize, projectVertex, shadeChimpMesh, type ChimpField } from '../src/render/creatures/body.ts';
import { B, abductArm } from '../src/render/creatures/rig.ts';
import { HERO_ABI, HERO_FORMAT, HERO_LIMITS, HERO_VERSION, heroMeshReport, parseHeroChimpGlb } from '../src/render/creatures/hero-gltf.ts';

type V3 = [number, number, number];
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HERO_GLB_PATH = resolve(ROOT, 'public/models/chimp-hero-adult.glb');

/** Grid spacing of the base surface (the procedural hero's, creatures.ts LOD_RES[3]). */
const BASE_H = 0.009;
/** Where the mesh is refined: ellipsoids (centre, radii, bind metres) and the longest edge wanted inside (m). */
interface Region { c: V3; r: V3; edge: number }
const [HAND_L, HAND_R] = [abductArm([0.244, 0.352, -0.026]), abductArm([-0.244, 0.352, -0.026])];
const [FING_L, FING_R] = [abductArm([0.244, 0.316, -0.025]), abductArm([-0.244, 0.316, -0.025])];
export const HERO_REFINE: Region[] = [
  { c: [EYE.c[0], EYE.c[1], EYE.c[2] + 0.004], r: [0.021, 0.019, 0.018], edge: 0.0014 },  // eyes and lid margins
  { c: [-EYE.c[0], EYE.c[1], EYE.c[2] + 0.004], r: [0.021, 0.019, 0.018], edge: 0.0014 },
  { c: [0, 1.128, 0.142], r: [0.026, 0.016, 0.016], edge: 0.0015 },           // nostrils and alae
  { c: [0, 1.0905, 0.148], r: [0.048, 0.011, 0.02], edge: 0.0017 },           // the lip parting
  { c: [0, 1.142, 0.104], r: [0.052, 0.06, 0.046], edge: 0.0024 },            // face: brow, nose, muzzle, lips
  { c: [EAR.c[0], EAR.c[1], EAR.c[2]], r: [0.04, 0.046, 0.042], edge: 0.0026 },  // ears
  { c: [-EAR.c[0], EAR.c[1], EAR.c[2]], r: [0.04, 0.046, 0.042], edge: 0.0026 },
  { c: [0, 1.15, 0.045], r: [0.09, 0.1, 0.11], edge: 0.0046 },                // the rest of the head and the jaw line
  { c: FING_L, r: [0.042, 0.06, 0.03], edge: 0.003 },                        // fingers (grooves, knuckles, pads)
  { c: FING_R, r: [0.042, 0.06, 0.03], edge: 0.003 },
  { c: HAND_L, r: [0.07, 0.095, 0.05], edge: 0.0045 },                        // hands
  { c: HAND_R, r: [0.07, 0.095, 0.05], edge: 0.0045 },
  { c: [0.094, 0.04, 0.07], r: [0.06, 0.055, 0.11], edge: 0.005 },            // feet and toes
  { c: [-0.094, 0.04, 0.07], r: [0.06, 0.055, 0.11], edge: 0.005 },
];
const SPLIT = 1.3;          // an edge is split when longer than SPLIT × the wanted edge at its midpoint
const PASSES = 4, RELAX = 4;
/** Share of the field's smooth normal on bare skin (body.ts shadeChimpMesh; the procedural levels use 0.3). */
const SKIN_NORMALS = 0.85;

function wantedEdge(x: number, y: number, z: number): number {
  let best = Infinity;
  for (const g of HERO_REFINE) {
    const k = ((x - g.c[0]) / g.r[0]) ** 2 + ((y - g.c[1]) / g.r[1]) ** 2 + ((z - g.c[2]) / g.r[2]) ** 2;
    if (k < 1 && g.edge < best) best = g.edge;
  }
  return best;
}

/** Growable float triples (positions, normals). */
class Triples {
  a: Float32Array; n: number;
  constructor(src: Float32Array) { this.a = new Float32Array(src.length * 2); this.a.set(src); this.n = src.length / 3; }
  push(x: number, y: number, z: number) {
    if ((this.n + 1) * 3 > this.a.length) { const b = new Float32Array(this.a.length * 2); b.set(this.a); this.a = b; }
    this.a[this.n * 3] = x; this.a[this.n * 3 + 1] = y; this.a[this.n * 3 + 2] = z; return this.n++;
  }
  view() { return this.a.subarray(0, this.n * 3); }
}

/** One conforming refinement pass: splits every edge longer than wanted at its midpoint (projected onto the field). */
function refinePass(field: ChimpField, P: Triples, N: Triples, index: number[]): { index: number[]; split: number } {
  const mids = new Map<number, number>();
  const one = new Float32Array(3), oneN = new Float32Array(3);
  const key = (a: number, b: number) => (a < b ? a * 2 ** 26 + b : b * 2 ** 26 + a);
  const mid = (a: number, b: number): number => {
    const k = key(a, b);
    const known = mids.get(k);
    if (known !== undefined) return known;
    const p = P.a;
    const x = (p[a * 3] + p[b * 3]) / 2, y = (p[a * 3 + 1] + p[b * 3 + 1]) / 2, z = (p[a * 3 + 2] + p[b * 3 + 2]) / 2;
    const len = Math.hypot(p[a * 3] - p[b * 3], p[a * 3 + 1] - p[b * 3 + 1], p[a * 3 + 2] - p[b * 3 + 2]);
    let m = -1;
    if (len > SPLIT * wantedEdge(x, y, z)) {
      one[0] = x; one[1] = y; one[2] = z;
      projectVertex(field, one, oneN, 0, Math.max(len, 0.002), 4);
      m = P.push(one[0], one[1], one[2]); N.push(oneN[0], oneN[1], oneN[2]);
    }
    mids.set(k, m);
    return m;
  };
  const out: number[] = [];
  const d2 = (a: number, b: number) => { const p = P.a; return (p[a * 3] - p[b * 3]) ** 2 + (p[a * 3 + 1] - p[b * 3 + 1]) ** 2 + (p[a * 3 + 2] - p[b * 3 + 2]) ** 2; };
  let split = 0;
  for (let t = 0; t < index.length; t += 3) {
    let a = index[t], b = index[t + 1], c = index[t + 2];
    let ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
    const n = (ab >= 0 ? 1 : 0) + (bc >= 0 ? 1 : 0) + (ca >= 0 ? 1 : 0);
    if (n === 0) { out.push(a, b, c); continue; }
    split++;
    // Rotate (keeping the winding) so the split edges come first: ab for one, ab and bc for two.
    for (let r = 0; r < 3; r++) {
      const ok = n === 3 || (n === 1 ? ab >= 0 : ab >= 0 && bc >= 0);
      if (ok) break;
      [a, b, c] = [b, c, a]; [ab, bc, ca] = [bc, ca, ab];
    }
    if (n === 1) { out.push(a, ab, c, ab, b, c); continue; }
    if (n === 3) { out.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca); continue; }
    // Two: the corner triangle at b, then the quad a, ab, bc, c along its shorter diagonal.
    out.push(ab, b, bc);
    if (d2(a, bc) < d2(ab, c)) out.push(a, ab, bc, a, bc, c);
    else out.push(a, ab, c, ab, bc, c);
  }
  return { index: out, split };
}

/** Tangential relaxation of the refined vertices: toward their neighbours' centroid within the tangent plane, then back onto the field. */
function relax(field: ChimpField, pos: Float32Array, nrm: Float32Array, index: number[], from: number) {
  const n = pos.length / 3;
  const sum = new Float64Array(n * 3), cnt = new Uint16Array(n);
  const one = new Float32Array(3), oneN = new Float32Array(3);
  for (let it = 0; it < RELAX; it++) {
    sum.fill(0); cnt.fill(0);
    for (let t = 0; t < index.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = index[t + e], b = index[t + (e + 1) % 3];
      for (let k = 0; k < 3; k++) { sum[a * 3 + k] += pos[b * 3 + k]; sum[b * 3 + k] += pos[a * 3 + k]; }
      cnt[a]++; cnt[b]++;
    }
    for (let v = 0; v < n; v++) {
      const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
      const edge = wantedEdge(x, y, z);
      if (edge === Infinity && v < from) continue;
      const dx = sum[v * 3] / cnt[v] - x, dy = sum[v * 3 + 1] / cnt[v] - y, dz = sum[v * 3 + 2] / cnt[v] - z;
      const nx = nrm[v * 3], ny = nrm[v * 3 + 1], nz = nrm[v * 3 + 2], dn = dx * nx + dy * ny + dz * nz;
      one[0] = x + 0.5 * (dx - dn * nx); one[1] = y + 0.5 * (dy - dn * ny); one[2] = z + 0.5 * (dz - dn * nz);
      projectVertex(field, one, oneN, 0, Math.min(BASE_H, edge === Infinity ? BASE_H : edge * 1.5), 3);
      pos[v * 3] = one[0]; pos[v * 3 + 1] = one[1]; pos[v * 3 + 2] = one[2];
      nrm[v * 3] = oneN[0]; nrm[v * 3 + 1] = oneN[1]; nrm[v * 3 + 2] = oneN[2];
    }
  }
}

const unorm8 = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
const smooth = (a: number, b: number, x: number) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/**
 * The mouth of the asset: where it opens and what the opening shows.
 *
 * shadeChimpMesh binds by nearest primitive, so the head (upper lip) and jaw (lower lip) sides meet in one hard step,
 * 4 mm under the sculpted parting at the 9 mm procedural spacing's lip line. A procedural triangle spans the whole step
 * and its lip side (regC.w) runs from one lip to the other across it; the asset's 1.7 mm triangles do not, so every
 * stretched triangle read as lower lip and the material painted the open jaw white as teeth (W6.1). Here the asset:
 *   - opens along the parting: mouth vertices between the old step and the groove (y 1.0905) take the weights of the
 *     nearest jaw-side mouth vertex, tapering back to the old step at the corners (|x| 0.024 to 0.036);
 *   - marks only the ring of vertices on the step as seam (regC.x), so the opening, and the closed-lip line, are the
 *     triangles that stretch;
 *   - gives that ring a lip side that shows a narrow upper tooth row fading out at the corners (head side 0.5 to 1,
 *     by the corner taper) over a dark mouth (jaw side 0.3: never a lower row, material.ts reads 0.3 as mid-gap).
 * Stylization: the shapes are looks, not measurements.
 */
export const HERO_MOUTH = { line: 1.0905, seamHalf: 0.0085, minZ: 0.118, corner: [0.024, 0.036], drop: 0.012, jawSide: 0.3, upperSide: 0.9 } as const;
function fitMouth(pos: Float32Array, si: Float32Array, sw: Float32Array, regC: Float32Array, index: number[]) {
  const n = pos.length / 3, M = HERO_MOUTH;
  const jawW = (v: number) => { let w = 0; for (let s = 0; s < 4; s++) { const b = si[v * 4 + s]; if (b === B.jaw || b === B.lipL) w += sw[v * 4 + s]; } return w; };
  const zone: number[] = [], mouthM = new Float32Array(n);
  for (let v = 0; v < n; v++) {
    const c = regC[v * 4]; if (c <= 0 || pos[v * 3 + 2] < M.minZ) continue;
    zone.push(v);
    mouthM[v] = Math.min(1, c / Math.max(0.05, 1 - Math.abs(pos[v * 3 + 1] - M.line) / M.seamHalf));
  }
  const splitY = (x: number) => M.line - M.drop * smooth(M.corner[0], M.corner[1], Math.abs(x));
  const lower = zone.filter(v => jawW(v) >= 0.5);
  const moved = zone.filter(v => jawW(v) < 0.5 && pos[v * 3 + 1] < splitY(pos[v * 3]));
  if (!lower.length) throw new Error('fitMouth: no jaw-side mouth vertex');
  for (const v of moved) {
    let best = lower[0], d = Infinity;
    for (const u of lower) { const e = (pos[u * 3] - pos[v * 3]) ** 2 + (pos[u * 3 + 1] - pos[v * 3 + 1]) ** 2 + (pos[u * 3 + 2] - pos[v * 3 + 2]) ** 2; if (e < d) { d = e; best = u; } }
    for (let s = 0; s < 4; s++) { si[v * 4 + s] = si[best * 4 + s]; sw[v * 4 + s] = sw[best * 4 + s]; }
  }
  const jaw = new Uint8Array(n);
  for (const v of zone) jaw[v] = jawW(v) >= 0.5 ? 1 : 0;
  const inZone = new Uint8Array(n); for (const v of zone) inZone[v] = 1;
  const edge = new Uint8Array(n);
  for (let t = 0; t < index.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = index[t + e], b = index[t + (e + 1) % 3];
    if (inZone[a] && inZone[b] && jaw[a] !== jaw[b]) edge[a] = edge[b] = 1;
  }
  for (const v of zone) {
    const taper = 1 - smooth(M.corner[0], M.corner[1], Math.abs(pos[v * 3]));
    regC[v * 4] = edge[v] ? mouthM[v] : 0;
    regC[v * 4 + 3] = !edge[v] ? 0.5 : jaw[v] ? M.jawSide : 0.5 + (M.upperSide - 0.5) * taper;
  }
  return { zone: zone.length, moved: moved.length };
}

/** The hero mesh as the compact attribute set the asset stores (and the loader renames for material.ts). */
export function buildHeroGeometry(): { geometry: THREE.BufferGeometry; stats: { baseVertices: number; vertices: number; triangles: number; passes: number[]; mouth: { zone: number; moved: number }; ms: number } } {
  const t0 = performance.now();
  if (BASE_H > HERO_SPACING) throw new Error('the base spacing must be a hero spacing (body.ts HERO_SPACING)');
  const field = chimpField(BASE_H, false, true);
  const base = polygonize(field, BASE_H);
  const P = new Triples(base.pos), N = new Triples(base.nrm);
  let index = base.index;
  const passes: number[] = [];
  for (let i = 0; i < PASSES; i++) {
    const r = refinePass(field, P, N, index);
    index = r.index; passes.push(r.split);
    if (!r.split) break;
  }
  const pos = P.view().slice(), nrm = N.view().slice();
  relax(field, pos, nrm, index, base.pos.length / 3);
  const shaded = shadeChimpMesh(field, pos, nrm, index, { skinNormals: SKIN_NORMALS });
  const vcount = pos.length / 3;
  if (vcount > HERO_LIMITS.maxVertices) throw new Error(`hero mesh has ${vcount} vertices; a 16-bit index allows ${HERO_LIMITS.maxVertices}`);
  // Quantize: joints to bytes, weights to normalized bytes summing to exactly 255 (so the blended bone matrices never
  // scale the vertex), regions to normalized bytes.
  const si = shaded.getAttribute('aSkinIndex').array as Float32Array, sw = shaded.getAttribute('aSkinWeight').array as Float32Array;
  const mouth = fitMouth(shaded.getAttribute('position').array as Float32Array, si, sw, shaded.getAttribute('aRegC').array as Float32Array, index);
  const joints = new Uint8Array(vcount * 4), weights = new Uint8Array(vcount * 4);
  for (let v = 0; v < vcount; v++) {
    let total = 0, top = 0;
    for (let s = 0; s < 4; s++) {
      const w = sw[v * 4 + s], q = unorm8(w), b = si[v * 4 + s];
      if (!Number.isInteger(b) || b < 0 || b >= HERO_ABI[HERO_VERSION].boneCount) throw new Error(`vertex ${v}: bone ${b} outside the skeleton`);
      joints[v * 4 + s] = q > 0 ? b : 0; weights[v * 4 + s] = q; total += q;
      if (q > weights[v * 4 + top]) top = s;
    }
    weights[v * 4 + top] += 255 - total;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(shaded.getAttribute('position').array as Float32Array, 3));
  // Normals as normalized shorts (KHR_mesh_quantization, which GLTFExporter declares and GLTFLoader reads): unit length
  // to within 3e-5, half the bytes of floats.
  const nf = shaded.getAttribute('normal').array as Float32Array, nq = new Int16Array(nf.length);
  for (let i = 0; i < nf.length; i++) nq[i] = Math.max(-32767, Math.min(32767, Math.round(nf[i] * 32767)));
  geometry.setAttribute('normal', new THREE.BufferAttribute(nq, 3, true));
  geometry.setAttribute('skinIndex', new THREE.BufferAttribute(joints, 4));
  geometry.setAttribute('skinWeight', new THREE.BufferAttribute(weights, 4, true));
  for (const name of ['aRegA', 'aRegB', 'aRegC']) {
    const src = shaded.getAttribute(name).array as Float32Array, q = new Uint8Array(src.length);
    for (let i = 0; i < src.length; i++) q[i] = unorm8(src[i]);
    geometry.setAttribute(`_${name}`, new THREE.BufferAttribute(q, 4, true));
  }
  geometry.setIndex(new THREE.BufferAttribute(Uint16Array.from(index), 1));
  return { geometry, stats: { baseVertices: base.pos.length / 3, vertices: vcount, triangles: index.length / 3, passes, mouth, ms: performance.now() - t0 } };
}

// GLTFExporter reads its merged buffer through FileReader, which Node does not have.
class BlobReader {
  result: ArrayBuffer | null = null;
  onloadend: (() => void) | null = null;
  readAsArrayBuffer(blob: Blob) { void blob.arrayBuffer().then(b => { this.result = b; this.onloadend?.(); }); }
}

/** The asset's bytes. Deterministic: the same sources give the same file. */
export async function buildHeroChimpGlb(): Promise<{ glb: Uint8Array; stats: ReturnType<typeof buildHeroGeometry>['stats'] }> {
  const { geometry, stats } = buildHeroGeometry();
  const g = globalThis as { FileReader?: unknown };
  const hadReader = 'FileReader' in g;
  if (!hadReader) g.FileReader = BlobReader;
  try {
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ name: 'chimp-hero', color: 0x2a2018, roughness: 0.8, metalness: 0 }));
    mesh.name = 'chimp-hero-adult';
    mesh.userData = { chimpbench: {
      format: HERO_FORMAT, version: HERO_VERSION, boneCount: HERO_ABI[HERO_VERSION].boneCount,
      bind: 'adult male A-pose, bind metres, +Z forward, +Y up, +X the animal\'s left (rig.ts)',
      eye: { c: [...EYE.c], r: EYE.r }, ear: { c: [...EAR.c], r: [...EAR.r], rotY: EAR.rotY },
      baseSpacing: BASE_H, refine: HERO_REFINE.map(g => ({ c: g.c.map(v => +v.toFixed(5)), r: g.r, edge: g.edge })),
      attributes: { JOINTS_0: 'aSkinIndex', WEIGHTS_0: 'aSkinWeight', _AREGA: 'aRegA (skin, eye, lip, swell)', _AREGB: 'aRegB (tuft, gray, bald, ao)', _AREGC: 'aRegC (seam, back, beard, lip side)' },
      generator: 'scripts/build-hero-chimp-glb.ts', license: 'original procedural geometry of the chimpbench project',
    } };
    const out = await new GLTFExporter().parseAsync(mesh, { binary: true, onlyVisible: false });
    mesh.material.dispose();
    return { glb: new Uint8Array(out as ArrayBuffer), stats };
  } finally {
    if (!hadReader) delete g.FileReader;
  }
}

async function main() {
  const check = process.argv.includes('--check');
  const { glb, stats } = await buildHeroChimpGlb();
  const parsed = await parseHeroChimpGlb(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength) as ArrayBuffer);
  const report = heroMeshReport(parsed);
  const summary = { bytes: glb.byteLength, ...stats, ms: Math.round(stats.ms), report };
  if (glb.byteLength > HERO_LIMITS.maxBytes) throw new Error(`asset is ${glb.byteLength} bytes; the limit is ${HERO_LIMITS.maxBytes}`);
  if (report.boundaryEdges || report.unpairedEdges) throw new Error(`hero mesh is not closed: ${JSON.stringify(report)}`);
  if (check) {
    const disk = readFileSync(HERO_GLB_PATH);
    const same = disk.byteLength === glb.byteLength && disk.equals(Buffer.from(glb));
    console.log(JSON.stringify({ ...summary, reproducible: same }, null, 2));
    if (!same) { console.error(`${HERO_GLB_PATH} differs from a fresh build: run scripts/build-hero-chimp-glb.ts`); process.exitCode = 1; }
    return;
  }
  mkdirSync(dirname(HERO_GLB_PATH), { recursive: true });
  writeFileSync(HERO_GLB_PATH, glb);
  console.log(JSON.stringify({ wrote: HERO_GLB_PATH, ...summary }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
