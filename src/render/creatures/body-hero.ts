// Wave C3: 4-family v2 chimpanzee hero binding, detail-texture coordination, ChimpFACS morph banks (with AU26
// rig-binding calibration), and dedicated <6,000-vertex portrait bust extraction with silent LEGACY_HERO_ID fallback.
//
// Selection order per family (PLAN-FABLE-CHAR-MOTION §1.3):
//   1. v2 family GLB (`chimp/<family>/lod3`) via `heroV2Entry(assets, family)`
//   2. v2 `adult-male` GLB (`chimp/adult-male/lod3`) scaled by `computeMorph`
//   3. v1 legacy GLB (`LEGACY_HERO_ID`) — silent fallback while C3-A packs are absent or streaming
//   4. procedural LOD3/LOD0 (caller keeps its procedural mesh; zero art wait)
//
// Promotions never swap mid-transition (`busy === true`) and dissolve over V2_TIER_DISSOLVE_S (0.25 s) via a uniform
// so there are no coverage pops or shader recompiles. Pure geometry/asset coordination: never mutates World.
import * as THREE from 'three';
import { LEGACY_HERO_ID, heroV2Entry, requestArray, type ArtAssetManager, type AssetHandle, type Compression } from '../assets';
import {
  AU26_RIG_SCALE, AU26_SCULPT_MAX, applyFacsMorphBinding, createFacsMorphBinding, evalMorphTargets,
  type FacsMorphBinding,
} from './face';
import { HERO_ABI, heroGeometryFromScene } from './hero-gltf';
import { BONE_COUNT, FACS_NAMES, ROW_ABI } from './rig';

export const CHIMP_FAMILIES = ['adult-male', 'adult-female', 'juvenile', 'infant'] as const;
export type ChimpFamily = typeof CHIMP_FAMILIES[number];
export const FAMILY_ID: Readonly<Record<ChimpFamily, 0 | 1 | 2 | 3>> = {
  'adult-male': 0, 'adult-female': 1, juvenile: 2, infant: 3,
};

export const V2_PART_NAMES = ['body', 'face', 'eye-pair', 'oral', 'groom'] as const;
export type V2PartName = typeof V2_PART_NAMES[number];

/** Hard caps from ASSET-SPECS-CHAR-FABLE §1.3 & PLAN-FABLE §1.3. */
export const V2_HERO_MAX_VERTICES = HERO_ABI[2].maxVertices; // 28,000
export const V2_HERO_MAX_TRIANGLES = 52000;
export const PORTRAIT_BUST_MAX_VERTICES = 6000;
export const V2_TIER_DISSOLVE_S = 0.25;
export const MORPH_TEX_WIDTH = 128;

/** Canonical shared texture array ids from ASSET-SPECS-CHAR-FABLE §2.5. */
export const CHIMP_TEXTURE_ARRAYS = {
  albedo: 'chimp-albedo',
  normal: 'chimp-normal',
  material: 'chimp-material',
  flow: 'chimp-flow',
  diffusion: 'diffusion',
} as const;

export const familyHeroAssetId = (family: ChimpFamily): string => `chimp/${family}/lod3`;
export const familyLod0AssetId = (family: ChimpFamily): string => `chimp/${family}/lod0`;

/** Runtime family selection rule (ASSET-SPECS-CHAR-FABLE §1.1). */
export function selectChimpFamily(age: number, sex: 'male' | 'female'): ChimpFamily {
  if (age < 4.0) return 'infant';
  if (age < 11.0) return 'juvenile';
  return sex === 'female' ? 'adult-female' : 'adult-male';
}

export interface V2BustRange {
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly vertexCount: number;
}

export interface V2MorphBank {
  readonly binding: FacsMorphBinding;
  readonly targetCount: number;
  readonly vertexCount: number;
  readonly width: number;
  readonly height: number;
  readonly posTexture: THREE.DataArrayTexture;
  readonly nrmTexture: THREE.DataArrayTexture;
  readonly deltaPos: readonly Float32Array[];
  readonly deltaNrm: readonly Float32Array[];
  dispose(): void;
}

export interface V2FamilyAsset {
  readonly kind: 'v2';
  readonly id: string;
  readonly family: ChimpFamily;
  readonly familyId: 0 | 1 | 2 | 3;
  readonly geometry: THREE.BufferGeometry;
  readonly parts: Readonly<Partial<Record<V2PartName, THREE.BufferGeometry>>>;
  readonly morphs: V2MorphBank | null;
  readonly bust: THREE.BufferGeometry | null;
  readonly bustRange: V2BustRange | null;
  readonly vertexCount: number;
  readonly triangleCount: number;
  dispose(): void;
}

export interface V1HeroAsset {
  readonly kind: 'v1';
  readonly id: typeof LEGACY_HERO_ID;
  readonly family: ChimpFamily;
  readonly familyId: 0 | 1 | 2 | 3;
  readonly geometry: THREE.BufferGeometry;
  readonly morphs: null;
  readonly bust: null;
  readonly vertexCount: number;
  readonly triangleCount: number;
  dispose(): void;
}

export type ResolvedHeroAsset = V2FamilyAsset | V1HeroAsset;

type ArrayTex = THREE.CompressedArrayTexture | THREE.DataArrayTexture;
export interface ChimpDetailTextures {
  readonly albedo: ArrayTex | null;
  readonly normal: ArrayTex | null;
  readonly material: ArrayTex | null;
  readonly flow: ArrayTex | null;
  readonly diffusion: THREE.DataTexture | null;
  /** Number of v2 detail maps currently resident (0..5). */
  readonly readyCount: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Morph delta array packing (load-only RGBA32F DataArrayTexture, 128 wide -> 0 GPU samplers).

/**
 * Packs per-target position and normal deltas into load-only 128-wide `DataArrayTexture`s and compiles the
 * zero-allocation `FacsMorphBinding` (applying `AU26_RIG_SCALE = 0.335 / 0.70` if `AU26_jawDrop` is a sculpted
 * full-range target).
 */
export function buildMorphBank(
  deltaPos: readonly Float32Array[],
  deltaNrm: readonly Float32Array[],
  targetNames: readonly string[],
  vertexCount: number,
  sculptMaxRad = AU26_SCULPT_MAX,
): V2MorphBank {
  const targetCount = Math.min(targetNames.length, deltaPos.length);
  const width = MORPH_TEX_WIDTH;
  const height = Math.max(1, Math.ceil(vertexCount / width));
  const layerFloats = width * height * 4;
  const posData = new Float32Array(layerFloats * Math.max(1, targetCount));
  const nrmData = new Float32Array(layerFloats * Math.max(1, targetCount));
  const posCopy: Float32Array[] = [];
  const nrmCopy: Float32Array[] = [];

  for (let t = 0; t < targetCount; t++) {
    const dp = deltaPos[t];
    const dn = t < deltaNrm.length ? deltaNrm[t] : null;
    const pc = new Float32Array(vertexCount * 3);
    const nc = new Float32Array(vertexCount * 3);
    const pVerts = Math.min(vertexCount, Math.floor(dp.length / 3));
    const nVerts = dn ? Math.min(vertexCount, Math.floor(dn.length / 3)) : 0;
    const layerBase = t * layerFloats;
    for (let v = 0; v < pVerts; v++) {
      const s = v * 3, d = layerBase + v * 4;
      pc[s] = dp[s]; pc[s + 1] = dp[s + 1]; pc[s + 2] = dp[s + 2];
      posData[d] = dp[s]; posData[d + 1] = dp[s + 1]; posData[d + 2] = dp[s + 2]; posData[d + 3] = 0;
    }
    if (dn) {
      for (let v = 0; v < nVerts; v++) {
        const s = v * 3, d = layerBase + v * 4;
        nc[s] = dn[s]; nc[s + 1] = dn[s + 1]; nc[s + 2] = dn[s + 2];
        nrmData[d] = dn[s]; nrmData[d + 1] = dn[s + 1]; nrmData[d + 2] = dn[s + 2]; nrmData[d + 3] = 0;
      }
    }
    posCopy.push(pc);
    nrmCopy.push(nc);
  }

  const makeTex = (data: Float32Array) => {
    const tex = new THREE.DataArrayTexture(data, width, height, Math.max(1, targetCount));
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.FloatType;
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
  };
  const posTexture = makeTex(posData);
  const nrmTexture = makeTex(nrmData);
  const binding = createFacsMorphBinding(targetNames.slice(0, targetCount), sculptMaxRad);
  return {
    binding, targetCount, vertexCount, width, height, posTexture, nrmTexture, deltaPos: posCopy, deltaNrm: nrmCopy,
    dispose() { posTexture.dispose(); nrmTexture.dispose(); },
  };
}

/** Extracts a `V2MorphBank` from a `BufferGeometry`'s `morphAttributes` (as produced by `GLTFLoader`), or null. */
export function extractMorphBankFromGeometry(
  geometry: THREE.BufferGeometry,
  targetNames?: readonly string[],
  sculptMaxRad = AU26_SCULPT_MAX,
): V2MorphBank | null {
  const posAttrs = geometry.morphAttributes.position;
  if (!posAttrs || posAttrs.length === 0) return null;
  const basePos = geometry.getAttribute('position');
  if (!basePos || basePos.count === 0) return null;
  const vertexCount = basePos.count;
  const nrmAttrs = geometry.morphAttributes.normal ?? [];
  const rawNames = targetNames
    ?? (Array.isArray(geometry.userData.targetNames) ? (geometry.userData.targetNames as string[]) : null)
    ?? posAttrs.map((a, i) => a.name || FACS_NAMES[i] || `target_${i}`);
  const deltaPos: Float32Array[] = [];
  const deltaNrm: Float32Array[] = [];
  for (let t = 0; t < posAttrs.length; t++) {
    const pa = posAttrs[t], na = nrmAttrs[t];
    const dp = new Float32Array(vertexCount * 3), dn = new Float32Array(vertexCount * 3);
    const pn = Math.min(vertexCount, pa.count);
    for (let v = 0; v < pn; v++) { dp[v * 3] = pa.getX(v); dp[v * 3 + 1] = pa.getY(v); dp[v * 3 + 2] = pa.getZ(v); }
    if (na) {
      const nn = Math.min(vertexCount, na.count);
      for (let v = 0; v < nn; v++) { dn[v * 3] = na.getX(v); dn[v * 3 + 1] = na.getY(v); dn[v * 3 + 2] = na.getZ(v); }
    }
    deltaPos.push(dp);
    deltaNrm.push(dn);
  }
  return buildMorphBank(deltaPos, deltaNrm, rawNames, vertexCount, sculptMaxRad);
}

/**
 * Zero-allocation CPU reference evaluation of a `V2MorphBank` from `solveChimpFACS` weights `facsWeights` (28 floats)
 * and swelling `p2y`. Applies `AU26_RIG_SCALE` (0.335 / 0.70) automatically when an `AU26_jawDrop` morph is present.
 */
export function evaluateMorphBankCPU(
  bank: V2MorphBank,
  facsWeights: Float32Array,
  p2y: number,
  basePos: Float32Array,
  baseNrm: Float32Array,
  scratchWeights: Float32Array,
  outPos: Float32Array,
  outNrm: Float32Array,
): void {
  applyFacsMorphBinding(bank.binding, facsWeights, p2y, scratchWeights);
  evalMorphTargets(basePos, baseNrm, bank.deltaPos, bank.deltaNrm, scratchWeights, outPos, outNrm, bank.vertexCount);
}

// ---------------------------------------------------------------------------------------------------------------
// Unified vertex attributes (v2 -> runtime body layout with zero shader recompiles).

const UNIFIED_ATTRS = [
  ['position', 3], ['normal', 3], ['aSkinIndex', 4], ['aSkinWeight', 4], ['aRegA', 4], ['aRegB', 4], ['aRegC', 4],
] as const;

/**
 * Normalizes a v2 mesh primitive into the unified runtime attribute set (`position, normal, aSkinIndex, aSkinWeight,
 * aRegA, aRegB, aRegC`, plus `uv` and `tangent` when present) so the existing `packBody` / `tsl-chimp.ts` shaders
 * draw v2 and v1 geometries without shader recompiles.
 */
export function normalizeV2Geometry(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  const pos = src.getAttribute('position');
  if (!pos) throw new Error('v2 mesh missing position attribute');
  const n = pos.count;
  g.setAttribute('position', pos);
  const nrm = src.getAttribute('normal');
  if (nrm) g.setAttribute('normal', nrm);
  const si = src.getAttribute('aSkinIndex') ?? src.getAttribute('skinIndex');
  const sw = src.getAttribute('aSkinWeight') ?? src.getAttribute('skinWeight');
  if (si) g.setAttribute('aSkinIndex', si);
  if (sw) g.setAttribute('aSkinWeight', sw);

  const uvAttr = src.getAttribute('uv');
  if (uvAttr) g.setAttribute('uv', uvAttr);
  const tanAttr = src.getAttribute('tangent');
  if (tanAttr) g.setAttribute('tangent', tanAttr);

  const regA = src.getAttribute('aRegA') ?? src.getAttribute('_arega');
  const regB = src.getAttribute('aRegB') ?? src.getAttribute('_aregb');
  const regC = src.getAttribute('aRegC') ?? src.getAttribute('_aregc');
  if (regA && regB && regC) {
    g.setAttribute('aRegA', regA);
    g.setAttribute('aRegB', regB);
    g.setAttribute('aRegC', regC);
  } else {
    // Synthesize compatible region weights from v2 `_part`, `_furlen`, `_aux` (ASSET-SPECS-CHAR-FABLE §1.5 & §2.3).
    const partAttr = src.getAttribute('_part');
    const furAttr = src.getAttribute('_furlen');
    const auxAttr = src.getAttribute('_aux');
    const aA = new Float32Array(n * 4), aB = new Float32Array(n * 4), aC = new Float32Array(n * 4);
    for (let v = 0; v < n; v++) {
      const partRaw = partAttr ? Math.round(partAttr.getX(v)) : 0;
      const partId = partRaw & 0xff;
      const furLen = furAttr ? furAttr.getX(v) : (partId === 0 ? 0.6 : 0);
      const skin = partId === 0 ? Math.max(0, Math.min(1, 1 - furLen * 4)) : 1;
      const eye = partId === 3 ? 1 : 0;
      const ao = auxAttr && auxAttr.itemSize >= 3 ? Math.max(0.25, Math.min(1, auxAttr.getZ(v))) : 1;
      const o = v * 4;
      aA[o] = skin; aA[o + 1] = eye; aA[o + 2] = 0; aA[o + 3] = 0;
      aB[o] = 0; aB[o + 1] = 0; aB[o + 2] = 0; aB[o + 3] = ao;
      aC[o] = partId >= 5 && partId <= 8 ? 1 : 0; aC[o + 1] = partId === 0 ? 1 : 0; aC[o + 2] = 0; aC[o + 3] = 0.5;
    }
    g.setAttribute('aRegA', new THREE.BufferAttribute(aA, 4));
    g.setAttribute('aRegB', new THREE.BufferAttribute(aB, 4));
    g.setAttribute('aRegC', new THREE.BufferAttribute(aC, 4));
  }
  const idx = src.getIndex();
  if (idx) g.setIndex(idx);
  if (src.morphAttributes.position) g.morphAttributes.position = src.morphAttributes.position;
  if (src.morphAttributes.normal) g.morphAttributes.normal = src.morphAttributes.normal;
  if (src.userData.targetNames) g.userData.targetNames = src.userData.targetNames;
  return g;
}

// ---------------------------------------------------------------------------------------------------------------
// Dedicated <6,000-vertex portrait bust validation and extraction.

/** Validates a dedicated portrait bust geometry (strictly <= PORTRAIT_BUST_MAX_VERTICES = 6,000 vertices). */
export function validatePortraitBust(g: THREE.BufferGeometry, boneCount = BONE_COUNT): string[] {
  const problems: string[] = [];
  const pos = g.getAttribute('position');
  if (!pos) return ['bust missing position attribute'];
  const n = pos.count;
  if (n <= 0 || n > PORTRAIT_BUST_MAX_VERTICES) problems.push(`bust has ${n} vertices (must be 1..${PORTRAIT_BUST_MAX_VERTICES})`);
  for (const [name, size] of UNIFIED_ATTRS) {
    const a = g.getAttribute(name);
    if (!a) problems.push(`bust missing attribute ${name}`);
    else if (a.itemSize !== size || a.count !== n) problems.push(`bust attribute ${name} shape mismatch`);
  }
  const index = g.getIndex();
  if (!index || index.count < 3 || index.count % 3 !== 0) problems.push('bust missing or invalid triangle index');
  if (problems.length) return problems;

  for (let i = 0; i < index!.count; i++) {
    const k = index!.getX(i);
    if (!Number.isInteger(k) || k < 0 || k >= n) { problems.push('bust index out of range'); break; }
  }
  const si = g.getAttribute('aSkinIndex'), sw = g.getAttribute('aSkinWeight');
  for (let v = 0; v < n; v++) {
    if (!Number.isFinite(pos.getX(v)) || !Number.isFinite(pos.getY(v)) || !Number.isFinite(pos.getZ(v))) {
      problems.push('bust position not finite'); break;
    }
    let wSum = 0;
    for (let k = 0; k < 4; k++) {
      const b = si.getComponent(v, k), w = sw.getComponent(v, k);
      if (!Number.isInteger(b) || b < 0 || b >= boneCount || !Number.isFinite(w) || w < 0 || w > 1) {
        problems.push('bust skin joint/weight invalid'); v = n; break;
      }
      wSum += w;
    }
    if (v < n && Math.abs(wSum - 1) > 0.005) { problems.push('bust skin weights do not sum to 1'); break; }
  }
  return problems;
}

/**
 * Extracts a dedicated `<6,000`-vertex portrait bust geometry from a v2 LOD0 mesh carrying `ranges.bust`
 * (ASSET-SPECS-CHAR-FABLE §1.4: contiguous prefix vertices `[0, vertexCount)` and indices `[firstIndex, firstIndex + indexCount)`).
 * Returns `null` silently if the range is missing, invalid, or exceeds `PORTRAIT_BUST_MAX_VERTICES`.
 */
export function extractPortraitBust(source: THREE.BufferGeometry, range: V2BustRange | null | undefined): THREE.BufferGeometry | null {
  if (!range) return null;
  const { firstIndex, indexCount, vertexCount } = range;
  if (!Number.isInteger(vertexCount) || vertexCount <= 0 || vertexCount > PORTRAIT_BUST_MAX_VERTICES) return null;
  if (!Number.isInteger(firstIndex) || firstIndex < 0 || !Number.isInteger(indexCount) || indexCount < 3 || indexCount % 3 !== 0) return null;
  const norm = normalizeV2Geometry(source);
  const srcIndex = norm.getIndex();
  const srcPos = norm.getAttribute('position');
  if (!srcIndex || !srcPos || vertexCount > srcPos.count || firstIndex + indexCount > srcIndex.count) return null;

  const bust = new THREE.BufferGeometry();
  for (const [name, size] of UNIFIED_ATTRS) {
    const a = norm.getAttribute(name);
    if (!a || a.itemSize !== size) return null;
    const buf = new Float32Array(vertexCount * size);
    for (let v = 0; v < vertexCount; v++) for (let k = 0; k < size; k++) buf[v * size + k] = a.getComponent(v, k);
    bust.setAttribute(name, new THREE.BufferAttribute(buf, size));
  }
  const uv = norm.getAttribute('uv');
  if (uv && uv.count >= vertexCount) {
    const buf = new Float32Array(vertexCount * 2);
    for (let v = 0; v < vertexCount; v++) { buf[v * 2] = uv.getX(v); buf[v * 2 + 1] = uv.getY(v); }
    bust.setAttribute('uv', new THREE.BufferAttribute(buf, 2));
  }
  const indices = new Uint16Array(indexCount);
  for (let i = 0; i < indexCount; i++) {
    const k = srcIndex.getX(firstIndex + i);
    if (k < 0 || k >= vertexCount) { bust.dispose(); return null; }
    indices[i] = k;
  }
  bust.setIndex(new THREE.BufferAttribute(indices, 1));
  if (validatePortraitBust(bust).length > 0) { bust.dispose(); return null; }
  bust.computeBoundingSphere();
  return bust;
}

/**
 * Slices a `<6,000`-vertex head-and-shoulders portrait bust from a unified body geometry (e.g., procedural LOD0)
 * by retaining triangles touching `y >= minY` and `|x| <= maxAbsX`. Returns `null` if the slice exceeds `maxVertices`.
 */
export function slicePortraitBustFromBody(
  source: THREE.BufferGeometry,
  minY = 0.88,
  maxAbsX = 0.24,
  maxVertices = PORTRAIT_BUST_MAX_VERTICES,
): THREE.BufferGeometry | null {
  const pos = source.getAttribute('position');
  const srcIndex = source.getIndex();
  if (!pos || !srcIndex) return null;
  const limit = Math.min(maxVertices, PORTRAIT_BUST_MAX_VERTICES);
  const remap = new Int32Array(pos.count).fill(-1);
  const keptVerts: number[] = [];
  const keptIdx: number[] = [];
  const inBust = (v: number) => pos.getY(v) >= minY && Math.abs(pos.getX(v)) <= maxAbsX;

  for (let t = 0; t < srcIndex.count; t += 3) {
    const a = srcIndex.getX(t), b = srcIndex.getX(t + 1), c = srcIndex.getX(t + 2);
    if (!inBust(a) && !inBust(b) && !inBust(c)) continue;
    for (const v of [a, b, c]) {
      let nv = remap[v];
      if (nv < 0) {
        nv = keptVerts.length;
        if (nv >= limit) return null;
        remap[v] = nv;
        keptVerts.push(v);
      }
      keptIdx.push(nv);
    }
  }
  if (keptVerts.length === 0 || keptIdx.length === 0) return null;
  const bust = new THREE.BufferGeometry();
  const n = keptVerts.length;
  for (const [name, size] of UNIFIED_ATTRS) {
    const a = source.getAttribute(name);
    if (!a || a.itemSize !== size) { bust.dispose(); return null; }
    const buf = new Float32Array(n * size);
    for (let i = 0; i < n; i++) {
      const ov = keptVerts[i];
      for (let k = 0; k < size; k++) buf[i * size + k] = a.getComponent(ov, k);
    }
    bust.setAttribute(name, new THREE.BufferAttribute(buf, size));
  }
  const uv = source.getAttribute('uv');
  if (uv) {
    const buf = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) { const ov = keptVerts[i]; buf[i * 2] = uv.getX(ov); buf[i * 2 + 1] = uv.getY(ov); }
    bust.setAttribute('uv', new THREE.BufferAttribute(buf, 2));
  }
  bust.setIndex(new THREE.BufferAttribute(new Uint16Array(keptIdx), 1));
  if (validatePortraitBust(bust).length > 0) { bust.dispose(); return null; }
  bust.computeBoundingSphere();
  return bust;
}

// ---------------------------------------------------------------------------------------------------------------
// V2 4-family GLB scene validation & parsing with V1 LEGACY_HERO_ID support.

interface V2Extras {
  format?: unknown;
  version?: unknown;
  boneCount?: unknown;
  rowAbi?: unknown;
  facs?: unknown;
  lod?: unknown;
  jawOpenMaxRad?: unknown;
  family?: { id?: unknown; name?: unknown };
  ranges?: { bust?: { firstIndex?: unknown; indexCount?: unknown; vertexCount?: unknown } };
}

function readBustRange(extras: V2Extras): V2BustRange | null {
  const b = extras.ranges?.bust;
  if (!b || typeof b.firstIndex !== 'number' || typeof b.indexCount !== 'number' || typeof b.vertexCount !== 'number') return null;
  if (b.vertexCount <= 0 || b.vertexCount > PORTRAIT_BUST_MAX_VERTICES || b.indexCount < 3 || b.indexCount % 3 !== 0 || b.firstIndex < 0) return null;
  return { firstIndex: b.firstIndex, indexCount: b.indexCount, vertexCount: b.vertexCount };
}

function validateV2Geometry(g: THREE.BufferGeometry, boneCount: number): string[] {
  const problems: string[] = [];
  const pos = g.getAttribute('position');
  if (!pos || pos.count === 0) return ['v2 part missing position'];
  const n = pos.count;
  const si = g.getAttribute('aSkinIndex'), sw = g.getAttribute('aSkinWeight'), nrm = g.getAttribute('normal');
  if (!nrm || nrm.count !== n) problems.push('v2 part missing normal');
  if (!si || si.count !== n || !sw || sw.count !== n) problems.push('v2 part missing skin attributes');
  const idx = g.getIndex();
  if (!idx || idx.count < 3 || idx.count % 3 !== 0) problems.push('v2 part missing index');
  if (problems.length) return problems;
  for (let i = 0; i < idx!.count; i++) {
    const k = idx!.getX(i);
    if (!Number.isInteger(k) || k < 0 || k >= n) { problems.push('v2 part index out of bounds'); break; }
  }
  for (let v = 0; v < n; v++) {
    if (!Number.isFinite(pos.getX(v)) || !Number.isFinite(pos.getY(v)) || !Number.isFinite(pos.getZ(v))) {
      problems.push('v2 part non-finite position'); break;
    }
    let wSum = 0;
    for (let k = 0; k < 4; k++) {
      const b = si!.getComponent(v, k), w = sw!.getComponent(v, k);
      if (!Number.isInteger(b) || b < 0 || b >= boneCount || !Number.isFinite(w) || w < 0 || w > 1) {
        problems.push('v2 part invalid skin joint/weight'); v = n; break;
      }
      wSum += w;
    }
    if (v < n && Math.abs(wSum - 1) > 0.005) { problems.push('v2 part skin weights do not sum to 1'); break; }
  }
  return problems;
}

/** Merges multiple normalized v2 parts (`body`, `face`, `eye-pair`, `oral`) into one unified `BufferGeometry`. */
function mergeNormalizedParts(parts: readonly THREE.BufferGeometry[]): THREE.BufferGeometry {
  if (parts.length === 1) return parts[0];
  let totalVerts = 0, totalIdx = 0;
  let allHaveUv = true;
  for (const p of parts) {
    totalVerts += p.getAttribute('position').count;
    totalIdx += p.getIndex()!.count;
    if (!p.getAttribute('uv')) allHaveUv = false;
  }
  const merged = new THREE.BufferGeometry();
  for (const [name, size] of UNIFIED_ATTRS) {
    const out = new Float32Array(totalVerts * size);
    let vo = 0;
    for (const p of parts) {
      const a = p.getAttribute(name);
      for (let v = 0; v < a.count; v++) for (let k = 0; k < size; k++) out[(vo + v) * size + k] = a.getComponent(v, k);
      vo += a.count;
    }
    merged.setAttribute(name, new THREE.BufferAttribute(out, size));
  }
  if (allHaveUv) {
    const out = new Float32Array(totalVerts * 2);
    let vo = 0;
    for (const p of parts) {
      const a = p.getAttribute('uv');
      for (let v = 0; v < a.count; v++) { out[(vo + v) * 2] = a.getX(v); out[(vo + v) * 2 + 1] = a.getY(v); }
      vo += a.count;
    }
    merged.setAttribute('uv', new THREE.BufferAttribute(out, 2));
  }
  const indices = totalVerts > 65535 ? new Uint32Array(totalIdx) : new Uint16Array(totalIdx);
  let io = 0, vo = 0;
  for (const p of parts) {
    const idx = p.getIndex()!;
    for (let i = 0; i < idx.count; i++) indices[io + i] = idx.getX(i) + vo;
    io += idx.count;
    vo += p.getAttribute('position').count;
  }
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Parses a loaded glTF scene (either ABI v2 4-family asset or ABI v1 legacy hero) into a validated `ResolvedHeroAsset`.
 * Throws on any ABI mismatch, budget overrun, or corrupt geometry so the caller can fall back silently.
 */
export function parseHeroFamilyScene(
  scene: THREE.Object3D,
  family: ChimpFamily,
  id: string,
  bytes?: number,
): ResolvedHeroAsset {
  let extras: V2Extras | undefined;
  const meshes: THREE.Mesh[] = [];
  scene.traverse(o => {
    const ex = (o.userData as { chimpbench?: V2Extras }).chimpbench;
    if (!extras && ex) extras = ex;
    if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh);
  });
  if (meshes.length === 0) throw new Error('hero asset holds no mesh');

  // Version 1 legacy fallback path.
  if (!extras || extras.version === 1) {
    const geometry = heroGeometryFromScene(scene, bytes);
    const vertexCount = geometry.getAttribute('position').count;
    const triangleCount = (geometry.getIndex()?.count ?? 0) / 3;
    return {
      kind: 'v1', id: LEGACY_HERO_ID, family, familyId: FAMILY_ID[family], geometry,
      morphs: null, bust: null, vertexCount, triangleCount,
      dispose() { geometry.dispose(); },
    };
  }

  // Version 2 family asset validation (HERO_ABI[2]).
  const abi = HERO_ABI[2];
  const problems: string[] = [];
  if (extras.version !== 2) problems.push(`unsupported hero version ${String(extras.version)}`);
  if (extras.format !== abi.format) problems.push(`format ${String(extras.format)} is not ${abi.format}`);
  if (extras.boneCount !== abi.boneCount) problems.push(`boneCount ${String(extras.boneCount)} is not ${abi.boneCount}`);
  if (extras.rowAbi !== ROW_ABI) problems.push(`rowAbi ${String(extras.rowAbi)} is not ${ROW_ABI}`);
  const facs = extras.facs;
  if (!Array.isArray(facs) || facs.length !== FACS_NAMES.length || FACS_NAMES.some((name, i) => facs[i] !== name)) {
    problems.push('expression channels differ from rig.ts FACS_NAMES');
  }
  if (bytes !== undefined && bytes > abi.maxBytes) problems.push(`${bytes} bytes exceeds v2 cap ${abi.maxBytes}`);
  if (problems.length) throw new Error(`v2 hero asset rejected: ${problems.join('; ')}`);

  const resolvedFamily: ChimpFamily =
    typeof extras.family?.name === 'string' && (CHIMP_FAMILIES as readonly string[]).includes(extras.family.name)
      ? (extras.family.name as ChimpFamily)
      : family;
  const sculptMaxRad = typeof extras.jawOpenMaxRad === 'number' && extras.jawOpenMaxRad > 0 ? extras.jawOpenMaxRad : AU26_SCULPT_MAX;

  const parts: Partial<Record<V2PartName, THREE.BufferGeometry>> = {};
  const skinnedParts: THREE.BufferGeometry[] = [];
  let vertexCount = 0, triangleCount = 0;
  let morphs: V2MorphBank | null = null;

  for (const mesh of meshes) {
    const partName = (V2_PART_NAMES as readonly string[]).includes(mesh.name) ? (mesh.name as V2PartName) : 'body';
    const norm = normalizeV2Geometry(mesh.geometry);
    const partProblems = validateV2Geometry(norm, abi.boneCount);
    if (partProblems.length) throw new Error(`v2 part ${partName} rejected: ${partProblems.join('; ')}`);
    const vCount = norm.getAttribute('position').count;
    const tCount = (norm.getIndex()?.count ?? 0) / 3;
    if (partName === 'groom') {
      if (vCount > abi.maxCardVertices) throw new Error(`v2 groom exceeds ${abi.maxCardVertices} vertices (${vCount})`);
    } else {
      vertexCount += vCount;
      triangleCount += tCount;
      skinnedParts.push(norm);
    }
    parts[partName] = norm;
    if (!morphs && (partName === 'face' || meshes.length === 1)) {
      morphs = extractMorphBankFromGeometry(norm, undefined, sculptMaxRad);
    }
    if (Array.isArray(mesh.material)) for (const m of mesh.material) m.dispose();
    else (mesh.material as THREE.Material | undefined)?.dispose();
  }

  if (skinnedParts.length === 0) throw new Error('v2 hero asset holds no skinned part');
  if (vertexCount > V2_HERO_MAX_VERTICES) throw new Error(`v2 hero has ${vertexCount} vertices (cap ${V2_HERO_MAX_VERTICES})`);
  if (triangleCount > V2_HERO_MAX_TRIANGLES) throw new Error(`v2 hero has ${triangleCount} triangles (cap ${V2_HERO_MAX_TRIANGLES})`);

  const geometry = mergeNormalizedParts(skinnedParts);
  const bustRange = readBustRange(extras);
  const bust = bustRange && parts.body ? extractPortraitBust(parts.body, bustRange) : null;
  const owned = new Set<THREE.BufferGeometry>([geometry, ...Object.values(parts).filter((g): g is THREE.BufferGeometry => !!g)]);
  if (bust) owned.add(bust);

  return {
    kind: 'v2', id, family: resolvedFamily, familyId: FAMILY_ID[resolvedFamily],
    geometry, parts, morphs, bust, bustRange, vertexCount, triangleCount,
    dispose() { morphs?.dispose(); for (const g of owned) g.dispose(); },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// 4-family runtime hero + detail texture + portrait bust binder (zero-pop promotion, silent v1 fallback).

export interface HeroFamilyBinderOptions {
  readonly assets: ArtAssetManager;
  readonly compression: Compression;
  /** Asset request priority (default 100). */
  readonly priority?: number;
  /** Optional listener for silent diagnostic reasons (never throws or logs). */
  readonly onFallback?: (family: ChimpFamily, reason: string) => void;
}

export interface HeroFamilyBinder {
  /** Requests a family's hero GLB (v2 family -> v2 adult-male -> LEGACY_HERO_ID) and optional LOD0 bust + detail maps. */
  requestFamily(family: ChimpFamily): void;
  /** Active promoted hero asset for `family` (or `adult-male`/v1 fallback), or null while still procedural. */
  active(family: ChimpFamily): ResolvedHeroAsset | null;
  /** True when a newer tier/family asset is ready to promote on the next non-busy frame. */
  hasPending(family: ChimpFamily): boolean;
  /**
   * Promotes any pending asset for `family` when `!busy` (zero mid-transition swaps) and starts the 0.25 s
   * tier dissolve (`tierMix`). Returns true when a promotion occurred.
   */
  promote(family: ChimpFamily, busy: boolean): boolean;
  /** Advances the tier dissolve timer by `dt` seconds. Zero allocations. */
  step(dt: number): void;
  /** Current 0..1 cross-fade uniform holder for `tsl-chimp.ts` `ChimpV2Bindings.tierMix`. */
  readonly tierMix: { value: number };
  /** Dedicated `<6,000`-vertex portrait bust for `family`, or null (portrait falls back silently to hero mesh). */
  portraitBust(family: ChimpFamily): THREE.BufferGeometry | null;
  /** Register an externally built `<6,000`-vertex portrait bust for a family (validated; ignored if invalid). */
  setPortraitBust(family: ChimpFamily, bust: THREE.BufferGeometry | null): boolean;
  /** Currently resident shared v2 detail texture arrays (null entries when C3-A pack is absent/streaming). */
  textures(): ChimpDetailTextures;
  /** Exact AU26 rig-binding calibration factor (0.335 / 0.70 ≈ 0.479). */
  readonly au26RigScale: number;
  dispose(): void;
}

function asScene(value: unknown): { scene: THREE.Object3D; byteLength?: number } | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as { scene?: unknown; isObject3D?: boolean; byteLength?: number };
  if (v.scene && typeof v.scene === 'object' && (v.scene as THREE.Object3D).isObject3D) {
    return { scene: v.scene as THREE.Object3D, byteLength: typeof v.byteLength === 'number' ? v.byteLength : undefined };
  }
  if (v.isObject3D) return { scene: value as THREE.Object3D };
  return null;
}

/**
 * Coordinates 4-family v2 hero GLBs, shared v2 detail texture arrays, and `<6,000`-vertex portrait busts over
 * `ArtAssetManager`, falling back silently to `LEGACY_HERO_ID` when v2 packs are absent or fail validation.
 */
export function createHeroFamilyBinder(options: HeroFamilyBinderOptions): HeroFamilyBinder {
  const { assets, compression, onFallback } = options;
  const priority = options.priority ?? 100;
  const activeMap = new Map<ChimpFamily, ResolvedHeroAsset>();
  const pendingMap = new Map<ChimpFamily, ResolvedHeroAsset>();
  const bustMap = new Map<ChimpFamily, THREE.BufferGeometry>();
  const lod0Assets: V2FamilyAsset[] = [];
  const requested = new Set<ChimpFamily>();
  const stops: (() => void)[] = [];
  const tierMix = { value: 1 };
  let dissolveT = V2_TIER_DISSOLVE_S;
  let disposed = false;
  let texturesStarted = false;

  let hAlbedo: AssetHandle<ArrayTex> | null = null;
  let hNormal: AssetHandle<ArrayTex> | null = null;
  let hMaterial: AssetHandle<ArrayTex> | null = null;
  let hFlow: AssetHandle<ArrayTex> | null = null;
  let hDiffusion: AssetHandle<THREE.DataTexture> | null = null;

  const texSnapshot: { albedo: ArrayTex | null; normal: ArrayTex | null; material: ArrayTex | null; flow: ArrayTex | null; diffusion: THREE.DataTexture | null; readyCount: number } = {
    albedo: null, normal: null, material: null, flow: null, diffusion: null, readyCount: 0,
  };

  function startSharedTextures() {
    if (texturesStarted || disposed) return;
    texturesStarted = true;
    // Request shared v2 detail arrays ONLY when present in the manifest (zero spurious fetches before C3-A merges).
    const has = (id: string) => !!assets.entry(id);
    if (has(CHIMP_TEXTURE_ARRAYS.albedo)) hAlbedo = requestArray(assets, compression, CHIMP_TEXTURE_ARRAYS.albedo, priority - 5);
    if (has(CHIMP_TEXTURE_ARRAYS.normal)) hNormal = requestArray(assets, compression, CHIMP_TEXTURE_ARRAYS.normal, priority - 5);
    if (has(CHIMP_TEXTURE_ARRAYS.material)) hMaterial = requestArray(assets, compression, CHIMP_TEXTURE_ARRAYS.material, priority - 5);
    if (has(CHIMP_TEXTURE_ARRAYS.flow)) hFlow = requestArray(assets, compression, CHIMP_TEXTURE_ARRAYS.flow, priority - 5);
    if (has(CHIMP_TEXTURE_ARRAYS.diffusion)) hDiffusion = assets.request<THREE.DataTexture>(CHIMP_TEXTURE_ARRAYS.diffusion, priority - 5);
  }

  function queueAsset(family: ChimpFamily, asset: ResolvedHeroAsset) {
    if (disposed) { asset.dispose(); return; }
    const oldPending = pendingMap.get(family);
    if (oldPending && oldPending !== asset) oldPending.dispose();
    pendingMap.set(family, asset);
    if (asset.bust && !bustMap.has(family)) bustMap.set(family, asset.bust);
  }

  function tryRequestLod0Bust(family: ChimpFamily) {
    const id = familyLod0AssetId(family);
    const entry = assets.entry(id);
    if (!entry || entry.kind !== 'glb') return;
    stops.push(assets.onReady(id, value => {
      if (disposed) return;
      const wrapped = asScene(value);
      if (!wrapped) return;
      try {
        const parsed = parseHeroFamilyScene(wrapped.scene, family, id, wrapped.byteLength);
        if (parsed.kind === 'v2' && parsed.bust) {
          lod0Assets.push(parsed);
          bustMap.set(family, parsed.bust);
        } else {
          parsed.dispose();
        }
      } catch {
        // Silent fallback: hero mesh serves portraits when bust asset is invalid.
      }
    }));
    assets.request(id, priority - 10);
  }

  function requestLegacy(family: ChimpFamily, why: string) {
    if (disposed) return;
    if (why) onFallback?.(family, why);
    stops.push(assets.onFailed(LEGACY_HERO_ID, reason => onFallback?.(family, `${why}${reason}`)));
    stops.push(assets.onReady(LEGACY_HERO_ID, value => {
      if (disposed) return;
      const wrapped = asScene(value);
      if (!wrapped) { onFallback?.(family, 'legacy hero payload has no scene'); return; }
      try {
        const parsed = parseHeroFamilyScene(wrapped.scene, family, LEGACY_HERO_ID, wrapped.byteLength);
        queueAsset(family, parsed);
      } catch (err) {
        onFallback?.(family, err instanceof Error ? err.message : String(err));
      }
    }));
    assets.request(LEGACY_HERO_ID, priority);
  }

  function requestV2Id(family: ChimpFamily, id: string, nextStep: (why: string) => void) {
    let fellBack = false;
    const fallBack = (why: string) => {
      if (fellBack || disposed) return;
      fellBack = true;
      assets.release(id);
      nextStep(why);
    };
    stops.push(assets.onFailed(id, reason => fallBack(`${id}: ${reason}; `)));
    stops.push(assets.onReady(id, value => {
      if (disposed || fellBack) return;
      const wrapped = asScene(value);
      if (!wrapped) { fallBack(`${id}: payload has no scene; `); return; }
      try {
        const parsed = parseHeroFamilyScene(wrapped.scene, family, id, wrapped.byteLength);
        queueAsset(family, parsed);
      } catch (err) {
        fallBack(`${id}: ${err instanceof Error ? err.message : String(err)}; `);
      }
    }));
    assets.request(id, priority);
  }

  function requestFamily(family: ChimpFamily) {
    if (disposed || requested.has(family)) return;
    requested.add(family);
    stops.push(assets.onManifest(() => {
      if (disposed) return;
      startSharedTextures();
      tryRequestLod0Bust(family);
      const exact = heroV2Entry(assets, family);
      const male = family !== 'adult-male' ? heroV2Entry(assets, 'adult-male') : null;
      if (exact) {
        requestV2Id(family, exact.id, why => {
          if (male) requestV2Id(family, male.id, why2 => requestLegacy(family, `${why}${why2}`));
          else requestLegacy(family, why);
        });
      } else if (male) {
        requestV2Id(family, male.id, why => requestLegacy(family, why));
      } else {
        requestLegacy(family, '');
      }
    }));
  }

  return {
    au26RigScale: AU26_RIG_SCALE,
    tierMix,
    requestFamily,
    active(family) {
      return activeMap.get(family) ?? activeMap.get('adult-male') ?? null;
    },
    hasPending(family) {
      return pendingMap.has(family);
    },
    promote(family, busy) {
      if (busy || disposed) return false;
      const next = pendingMap.get(family);
      if (!next) return false;
      pendingMap.delete(family);
      const prev = activeMap.get(family);
      if (prev && prev !== next) prev.dispose();
      activeMap.set(family, next);
      dissolveT = 0;
      tierMix.value = 0;
      return true;
    },
    step(dt) {
      if (dissolveT >= V2_TIER_DISSOLVE_S) return;
      dissolveT = Math.min(V2_TIER_DISSOLVE_S, dissolveT + Math.max(0, dt));
      const t = dissolveT / V2_TIER_DISSOLVE_S;
      tierMix.value = t * t * (3 - 2 * t);
    },
    portraitBust(family) {
      const exact = bustMap.get(family);
      if (exact) return exact;
      const activeAsset = activeMap.get(family);
      if (activeAsset?.bust) return activeAsset.bust;
      return bustMap.get('adult-male') ?? activeMap.get('adult-male')?.bust ?? null;
    },
    setPortraitBust(family, bust) {
      if (!bust) { bustMap.delete(family); return true; }
      if (validatePortraitBust(bust).length > 0) return false;
      bustMap.set(family, bust);
      return true;
    },
    textures() {
      const a = hAlbedo?.value ?? null;
      const n = hNormal?.value ?? null;
      const m = hMaterial?.value ?? null;
      const f = hFlow?.value ?? null;
      const d = hDiffusion?.value ?? null;
      texSnapshot.albedo = a;
      texSnapshot.normal = n;
      texSnapshot.material = m;
      texSnapshot.flow = f;
      texSnapshot.diffusion = d;
      texSnapshot.readyCount = (a ? 1 : 0) + (n ? 1 : 0) + (m ? 1 : 0) + (f ? 1 : 0) + (d ? 1 : 0);
      return texSnapshot;
    },
    dispose() {
      disposed = true;
      for (const stop of stops) stop();
      stops.length = 0;
      for (const a of activeMap.values()) a.dispose();
      for (const a of pendingMap.values()) a.dispose();
      for (const a of lod0Assets) a.dispose();
      activeMap.clear();
      pendingMap.clear();
      lod0Assets.length = 0;
      bustMap.clear();
    },
  };
}
