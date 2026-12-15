// Wave C3: 4-family v2 chimpanzee hero binding, P1 quant dequantization, multi-part ChimpFACS morph banks,
// published detail-texture coordination, and dedicated <6,000-vertex portrait bust loading with silent v1 fallback.
//
// Selection order per family (PLAN-FABLE-CHAR-MOTION §1.3):
//   1. v2 family GLB (`chimp/<family>/lod3`) via `heroV2Entry(assets, family)`
//   2. v2 `adult-male` GLB (`chimp/adult-male/lod3`) scaled by `computeMorph`
//   3. v1 legacy GLB (`LEGACY_HERO_ID`) — silent fallback while C3-A packs are absent or streaming
//   4. procedural LOD3/LOD0 (caller keeps its procedural mesh; zero art wait)
//
// Promotions never swap mid-transition (`busy === true`) and retain outgoing assets with complementary coverage
// over V2_TIER_DISSOLVE_S (0.25 s) before retiring them once no family still references them. Pure geometry/asset
// coordination: never mutates World.
import * as THREE from 'three';
import {
  LEGACY_HERO_ID, heroV2Entry, pickSource,
  type ArtAssetManager, type AssetEntry, type AssetHandle, type Compression,
} from '../assets';
import {
  AU26_RIG_SCALE, AU26_SCULPT_MAX, MORPH_BIND_OP, applyFacsMorphBinding, applyFacsMorphBindingAt,
  createFacsMorphBinding, evalMorphTargets, type FacsMorphBinding,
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
/** Exclusive upper bound for dedicated portrait bust meshes (`vertexCount < PORTRAIT_BUST_MAX_VERTICES`, i.e. 1..5,999). */
export const PORTRAIT_BUST_MAX_VERTICES = 6000;
export const V2_TIER_DISSOLVE_S = 0.25;
export const MORPH_TEX_WIDTH = 128;
export const MORPH_META_MAX_PARTS = 4;

/** Canonical shared texture array names & published LUT ID from ASSET-SPECS-CHAR-FABLE §2.5 & P1 manifest. */
export const CHIMP_TEXTURE_ARRAYS = {
  albedo: 'chimp-albedo',
  normal: 'chimp-normal',
  material: 'chimp-material',
  flow: 'chimp-flow',
  diffusion: 'chimp/shared/diffusion',
} as const;

/** Published primary P1 constituent entry IDs per texture array in exact layer order (excludes duplicate `cw/*`). */
export const CHIMP_SHARED_TEXTURE_IDS = {
  'chimp-albedo': ['chimp/shared/body-color', 'chimp/shared/ocular-oral-color'],
  'chimp-normal': ['chimp/shared/body-normal'],
  'chimp-material': ['chimp/shared/body-material', 'chimp/shared/ocular-oral-detail', 'chimp/shared/face-detail'],
  'chimp-flow': ['chimp/shared/body-flow', 'chimp/shared/groom'],
} as const;

export const PORTRAIT_BUST_ASSET_ID = 'chimp/portrait-bust';

export const familyHeroAssetId = (family: ChimpFamily): string => `chimp/${family}/lod3`;
export const familyLod0AssetId = (family: ChimpFamily): string => `chimp/${family}/lod0`;

/** Runtime family selection rule (ASSET-SPECS-CHAR-FABLE §1.1). */
export function selectChimpFamily(age: number, sex: 'male' | 'female'): ChimpFamily {
  if (age < 4.0) return 'infant';
  if (age < 11.0) return 'juvenile';
  return sex === 'female' ? 'adult-female' : 'adult-male';
}

export interface V2Quant {
  readonly scale: number;
  readonly offset: readonly [number, number, number];
}

export interface V2Zone {
  readonly name: string;
  readonly c: readonly [number, number];
  readonly r: readonly [number, number];
  readonly rot: number;
  readonly feather: number;
}

export interface V2BustRange {
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly vertexCount: number;
}

export interface V2PartRange {
  readonly part: V2PartName;
  readonly vertexStart: number;
  readonly vertexCount: number;
}

export interface V2MorphPartRange {
  readonly part: V2PartName;
  /** Start vertex index in the merged skinned geometry (0 for single-part geometries). */
  readonly vertexStart: number;
  /** Number of morphable prefix vertices packed for this part (`<= part.vertexCount`). */
  readonly vertexCount: number;
  /** First texel offset inside the 128-wide `posTexture`/`nrmTexture` array. */
  readonly texelOffset: number;
  /** Number of morph targets in this part (`<= depth` of `posTexture`). */
  readonly layerCount: number;
  readonly binding: FacsMorphBinding;
  readonly deltaPos: readonly Float32Array[];
  readonly deltaNrm: readonly Float32Array[];
}

export interface V2MorphBank {
  /** Primary face (or sole morphed part) binding, kept for direct single-part consumers. */
  readonly binding: FacsMorphBinding;
  /** All morphed part ranges in merged-geometry vertex space (`body`, `face`, `oral`), disjoint by `[vertexStart, vertexStart + vertexCount)`. */
  readonly parts: readonly V2MorphPartRange[];
  readonly targetCount: number;
  readonly maxLayers: number;
  readonly vertexCount: number;
  readonly totalMorphVertices: number;
  readonly width: number;
  readonly height: number;
  readonly hasSwellMorph: boolean;
  readonly posTexture: THREE.DataArrayTexture;
  readonly nrmTexture: THREE.DataArrayTexture;
  /**
   * Load-only RGBA32F metadata texture (0 samplers):
   * - Row 0, texel `p` (`0..3`): `(vertexStart, vertexCount, texelOffset, layerCount)`
   * - Row `p + 1`, texel `k` (`0..layerCount-1`): `(op, channel, scale, 0)`
   */
  readonly metaTexture: THREE.DataTexture;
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
  readonly partRanges: readonly V2PartRange[];
  readonly morphs: V2MorphBank | null;
  readonly bust: THREE.BufferGeometry | null;
  readonly bustRange: V2BustRange | null;
  readonly quant: V2Quant | null;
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
  readonly diffusion: THREE.DataTexture | THREE.Texture | null;
  /** Number of v2 detail maps currently resident (0..5). */
  readonly readyCount: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Quantization, zone masks, and mesh morph-name resolution.

function parseQuant(raw: unknown): V2Quant | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object') throw new Error('v2 extras.quant must be an object');
  const q = raw as { scale?: unknown; offset?: unknown };
  if (typeof q.scale !== 'number' || !Number.isFinite(q.scale) || q.scale <= 0) {
    throw new Error(`v2 extras.quant.scale invalid: ${String(q.scale)}`);
  }
  if (!Array.isArray(q.offset) || q.offset.length !== 3
    || !q.offset.every(x => typeof x === 'number' && Number.isFinite(x))) {
    throw new Error('v2 extras.quant.offset must be 3 finite numbers');
  }
  return { scale: q.scale, offset: [q.offset[0], q.offset[1], q.offset[2]] };
}

function parseZones(raw: unknown): V2Zone[] {
  if (!Array.isArray(raw)) return [];
  const out: V2Zone[] = [];
  for (const z of raw) {
    if (!z || typeof z !== 'object') continue;
    const o = z as { name?: unknown; c?: unknown; r?: unknown; rot?: unknown; feather?: unknown };
    if (typeof o.name !== 'string' || !Array.isArray(o.c) || o.c.length !== 2 || !Array.isArray(o.r) || o.r.length !== 2) continue;
    const cx = Number(o.c[0]), cy = Number(o.c[1]), rx = Number(o.r[0]), ry = Number(o.r[1]);
    const rot = typeof o.rot === 'number' && Number.isFinite(o.rot) ? o.rot : 0;
    const feather = typeof o.feather === 'number' && Number.isFinite(o.feather) && o.feather > 0 ? o.feather : 0.02;
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(rx) || !Number.isFinite(ry) || rx <= 0 || ry <= 0) continue;
    out.push({ name: o.name, c: [cx, cy], r: [rx, ry], rot, feather });
  }
  return out;
}

function evalZoneMask(u: number, v: number, zone: V2Zone): number {
  const dx = u - zone.c[0], dy = v - zone.c[1];
  const cr = Math.cos(zone.rot), sr = Math.sin(zone.rot);
  const lx = (dx * cr + dy * sr) / zone.r[0];
  const ly = (-dx * sr + dy * cr) / zone.r[1];
  const d = Math.sqrt(lx * lx + ly * ly);
  const edge0 = Math.max(0, 1 - zone.feather / Math.max(Math.min(zone.r[0], zone.r[1]), 1e-4));
  if (d <= edge0) return 1;
  if (d >= 1) return 0;
  const t = (1 - d) / Math.max(1 - edge0, 1e-6);
  return t * t * (3 - 2 * t);
}

/**
 * Resolves morph target names by target index from a glTF `THREE.Mesh` (`mesh.userData.targetNames` and/or
 * `mesh.morphTargetDictionary`, with fallback to `geometry.userData.targetNames`). Rejects missing, incomplete,
 * duplicate, or inconsistent name lists instead of guessing hardcoded names.
 */
export function resolveMeshMorphTargetNames(mesh: THREE.Mesh, targetCount: number): string[] {
  if (targetCount <= 0) return [];
  const udNames = Array.isArray((mesh.userData as { targetNames?: unknown })?.targetNames)
    ? ((mesh.userData as { targetNames: unknown[] }).targetNames)
    : null;
  const geoNames = Array.isArray((mesh.geometry?.userData as { targetNames?: unknown })?.targetNames)
    ? ((mesh.geometry.userData as { targetNames: unknown[] }).targetNames)
    : null;
  const dict = mesh.morphTargetDictionary;

  let fromList: string[] | null = null;
  const rawList = udNames ?? geoNames;
  if (rawList) {
    if (rawList.length !== targetCount) {
      throw new Error(`mesh ${mesh.name}: targetNames length ${rawList.length} != morph target count ${targetCount}`);
    }
    const seen = new Set<string>();
    fromList = [];
    for (let i = 0; i < targetCount; i++) {
      const name = rawList[i];
      if (typeof name !== 'string' || !name) throw new Error(`mesh ${mesh.name}: empty morph target name at index ${i}`);
      if (seen.has(name)) throw new Error(`mesh ${mesh.name}: duplicate morph target name ${name}`);
      seen.add(name);
      fromList.push(name);
    }
  }

  let fromDict: string[] | null = null;
  if (dict && typeof dict === 'object') {
    const entries = Object.entries(dict);
    if (entries.length !== targetCount) {
      throw new Error(`mesh ${mesh.name}: morphTargetDictionary size ${entries.length} != morph target count ${targetCount}`);
    }
    fromDict = new Array<string>(targetCount);
    for (const [name, idx] of entries) {
      if (!name || !Number.isInteger(idx) || idx < 0 || idx >= targetCount || fromDict[idx] !== undefined) {
        throw new Error(`mesh ${mesh.name}: invalid morphTargetDictionary entry ${name}:${String(idx)}`);
      }
      fromDict[idx] = name;
    }
  }

  if (fromList && fromDict) {
    for (let i = 0; i < targetCount; i++) {
      if (fromList[i] !== fromDict[i]) {
        throw new Error(`mesh ${mesh.name}: targetNames[${i}] (${fromList[i]}) != morphTargetDictionary (${fromDict[i]})`);
      }
    }
    return fromList;
  }
  if (fromList) return fromList;
  if (fromDict) {
    // Reject Three.js Mesh.updateMorphTargets() synthetic placeholder keys ("0": 0, "1": 1, ...) when real names are absent.
    const allNumericIndex = fromDict.every((name, idx) => name === String(idx));
    if (allNumericIndex) {
      throw new Error(`mesh ${mesh.name}: missing morph target names (only synthetic numeric indices present)`);
    }
    return fromDict;
  }
  throw new Error(`mesh ${mesh.name}: missing morph target names for ${targetCount} morph targets`);
}

// ---------------------------------------------------------------------------------------------------------------
// Multi-part load-only morph delta array packing (RGBA32F DataArrayTexture, 128 wide -> 0 GPU samplers).

export interface MorphPartBuildSpec {
  readonly part: V2PartName;
  readonly vertexStart: number;
  readonly vertexCount: number;
  readonly deltaPos: readonly Float32Array[];
  readonly deltaNrm: readonly Float32Array[];
  readonly targetNames: readonly string[];
}

/**
 * Packs one or more disjoint morphed part ranges (`body` swelling, `face` ChimpFACS + correctives, `oral` AU19)
 * into shared load-only 128-wide `posTexture` / `nrmTexture` arrays plus a tiny load-only `metaTexture` holding
 * each part's `[vertexStart, vertexCount, texelOffset, layerCount]` and per-layer `(op, channel, scale)`.
 * Uses 0 GPU samplers and supports exact per-bank `AU26_RIG_SCALE` only when a part actually contains `AU26_jawDrop`.
 */
export function buildMultiPartMorphBank(
  specs: readonly MorphPartBuildSpec[],
  sculptMaxRad = AU26_SCULPT_MAX,
): V2MorphBank {
  if (specs.length === 0) throw new Error('buildMultiPartMorphBank requires at least one part spec');
  if (specs.length > MORPH_META_MAX_PARTS) throw new Error(`morph bank exceeds ${MORPH_META_MAX_PARTS} parts`);

  let totalMorphVertices = 0;
  let maxLayers = 1;
  const compiledParts: V2MorphPartRange[] = [];

  for (const spec of specs) {
    const layerCount = Math.min(spec.targetNames.length, spec.deltaPos.length);
    if (layerCount <= 0 || spec.vertexCount <= 0) continue;
    const binding = createFacsMorphBinding(spec.targetNames.slice(0, layerCount), sculptMaxRad);
    const posCopy: Float32Array[] = [];
    const nrmCopy: Float32Array[] = [];
    for (let t = 0; t < layerCount; t++) {
      const dp = spec.deltaPos[t];
      const dn = t < spec.deltaNrm.length ? spec.deltaNrm[t] : null;
      const pc = new Float32Array(spec.vertexCount * 3);
      const nc = new Float32Array(spec.vertexCount * 3);
      const pVerts = Math.min(spec.vertexCount, Math.floor(dp.length / 3));
      for (let v = 0; v < pVerts; v++) {
        const s = v * 3;
        pc[s] = dp[s]; pc[s + 1] = dp[s + 1]; pc[s + 2] = dp[s + 2];
      }
      if (dn) {
        const nVerts = Math.min(spec.vertexCount, Math.floor(dn.length / 3));
        for (let v = 0; v < nVerts; v++) {
          const s = v * 3;
          nc[s] = dn[s]; nc[s + 1] = dn[s + 1]; nc[s + 2] = dn[s + 2];
        }
      }
      posCopy.push(pc);
      nrmCopy.push(nc);
    }
    compiledParts.push({
      part: spec.part,
      vertexStart: spec.vertexStart,
      vertexCount: spec.vertexCount,
      texelOffset: totalMorphVertices,
      layerCount,
      binding,
      deltaPos: posCopy,
      deltaNrm: nrmCopy,
    });
    totalMorphVertices += spec.vertexCount;
    if (layerCount > maxLayers) maxLayers = layerCount;
  }

  if (compiledParts.length === 0) throw new Error('buildMultiPartMorphBank: all parts were empty');

  const width = MORPH_TEX_WIDTH;
  const height = Math.max(1, Math.ceil(totalMorphVertices / width));
  const layerFloats = width * height * 4;
  const posData = new Float32Array(layerFloats * maxLayers);
  const nrmData = new Float32Array(layerFloats * maxLayers);

  for (const part of compiledParts) {
    for (let t = 0; t < part.layerCount; t++) {
      const dp = part.deltaPos[t], dn = part.deltaNrm[t];
      const layerBase = t * layerFloats;
      for (let v = 0; v < part.vertexCount; v++) {
        const s = v * 3;
        const d = layerBase + (part.texelOffset + v) * 4;
        posData[d] = dp[s]; posData[d + 1] = dp[s + 1]; posData[d + 2] = dp[s + 2]; posData[d + 3] = 0;
        nrmData[d] = dn[s]; nrmData[d + 1] = dn[s + 1]; nrmData[d + 2] = dn[s + 2]; nrmData[d + 3] = 0;
      }
    }
  }

  const makeArrayTex = (data: Float32Array) => {
    const tex = new THREE.DataArrayTexture(data, width, height, maxLayers);
    tex.format = THREE.RGBAFormat;
    tex.type = THREE.FloatType;
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
  };
  const posTexture = makeArrayTex(posData);
  const nrmTexture = makeArrayTex(nrmData);

  // Compact load-only metadata texture: row 0 = part headers, rows 1..4 = per-layer (op, channel, scale, 0).
  const metaW = Math.max(32, maxLayers);
  const metaH = MORPH_META_MAX_PARTS + 1;
  const metaData = new Float32Array(metaW * metaH * 4);
  let hasSwellMorph = false;
  for (let p = 0; p < compiledParts.length; p++) {
    const part = compiledParts[p];
    const ho = p * 4;
    metaData[ho] = part.vertexStart;
    metaData[ho + 1] = part.vertexCount;
    metaData[ho + 2] = part.texelOffset;
    metaData[ho + 3] = part.layerCount;
    const rowOff = (p + 1) * metaW * 4;
    const { ops, channel, au26Scale } = part.binding;
    for (let k = 0; k < part.layerCount; k++) {
      const o = rowOff + k * 4;
      const op = ops[k];
      if (op === MORPH_BIND_OP.swellMid || op === MORPH_BIND_OP.swellPeak) hasSwellMorph = true;
      metaData[o] = op;
      metaData[o + 1] = channel[k];
      metaData[o + 2] = op === MORPH_BIND_OP.au26 ? au26Scale : 1;
      metaData[o + 3] = 0;
    }
  }
  const metaTexture = new THREE.DataTexture(metaData, metaW, metaH, THREE.RGBAFormat, THREE.FloatType);
  metaTexture.magFilter = THREE.NearestFilter;
  metaTexture.minFilter = THREE.NearestFilter;
  metaTexture.generateMipmaps = false;
  metaTexture.needsUpdate = true;

  const primary = compiledParts.find(p => p.part === 'face') ?? compiledParts[0];
  return {
    binding: primary.binding,
    parts: compiledParts,
    targetCount: primary.layerCount,
    maxLayers,
    vertexCount: primary.vertexCount,
    totalMorphVertices,
    width,
    height,
    hasSwellMorph,
    posTexture,
    nrmTexture,
    metaTexture,
    deltaPos: primary.deltaPos,
    deltaNrm: primary.deltaNrm,
    dispose() { posTexture.dispose(); nrmTexture.dispose(); metaTexture.dispose(); },
  };
}

/**
 * Packs single-part position and normal deltas into load-only 128-wide `DataArrayTexture`s and compiles the
 * zero-allocation `FacsMorphBinding`.
 */
export function buildMorphBank(
  deltaPos: readonly Float32Array[],
  deltaNrm: readonly Float32Array[],
  targetNames: readonly string[],
  vertexCount: number,
  sculptMaxRad = AU26_SCULPT_MAX,
  part: V2PartName = 'face',
  vertexStart = 0,
): V2MorphBank {
  return buildMultiPartMorphBank([{ part, vertexStart, vertexCount, deltaPos, deltaNrm, targetNames }], sculptMaxRad);
}

/**
 * Extracts per-target position deltas (scaled ONLY by `posScale` — no offset!) and unscaled normal deltas from a
 * geometry's `morphAttributes`, sliced to `prefixCount` vertices.
 */
function extractMorphDeltas(
  geometry: THREE.BufferGeometry,
  prefixCount: number,
  posScale: number,
): { deltaPos: Float32Array[]; deltaNrm: Float32Array[]; targetCount: number } | null {
  const posAttrs = geometry.morphAttributes.position;
  if (!posAttrs || posAttrs.length === 0) return null;
  const basePos = geometry.getAttribute('position');
  if (!basePos || basePos.count === 0) return null;
  const vertexCount = Math.min(prefixCount, basePos.count);
  if (vertexCount <= 0) return null;
  const nrmAttrs = geometry.morphAttributes.normal ?? [];
  const deltaPos: Float32Array[] = [];
  const deltaNrm: Float32Array[] = [];
  for (let t = 0; t < posAttrs.length; t++) {
    const pa = posAttrs[t], na = nrmAttrs[t];
    const dp = new Float32Array(vertexCount * 3), dn = new Float32Array(vertexCount * 3);
    const pn = Math.min(vertexCount, pa.count);
    for (let v = 0; v < pn; v++) {
      const dx = pa.getX(v) * posScale;
      const dy = pa.getY(v) * posScale;
      const dz = pa.getZ(v) * posScale;
      if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) {
        throw new Error(`extractMorphDeltas: non-finite POSITION delta at target ${t}, vertex ${v}`);
      }
      dp[v * 3] = dx;
      dp[v * 3 + 1] = dy;
      dp[v * 3 + 2] = dz;
    }
    if (na) {
      const nn = Math.min(vertexCount, na.count);
      for (let v = 0; v < nn; v++) {
        // NORMAL morph deltas stay unscaled (normalized [-1, 1] deltas in canonical bind space).
        const nx = na.getX(v);
        const ny = na.getY(v);
        const nz = na.getZ(v);
        if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
          throw new Error(`extractMorphDeltas: non-finite NORMAL delta at target ${t}, vertex ${v}`);
        }
        dn[v * 3] = nx;
        dn[v * 3 + 1] = ny;
        dn[v * 3 + 2] = nz;
      }
    }
    deltaPos.push(dp);
    deltaNrm.push(dn);
  }
  return { deltaPos, deltaNrm, targetCount: posAttrs.length };
}

/**
 * Extracts a `V2MorphBank` from a `BufferGeometry`'s `morphAttributes` (scaling POSITION deltas by `posScale` and
 * leaving NORMAL deltas unscaled). Requires explicit `targetNames` or `geometry.userData.targetNames` — throws if
 * morph targets exist without valid names.
 */
export function extractMorphBankFromGeometry(
  geometry: THREE.BufferGeometry,
  targetNames?: readonly string[],
  sculptMaxRad = AU26_SCULPT_MAX,
  posScale = 1,
  prefixCount?: number,
): V2MorphBank | null {
  const posAttrs = geometry.morphAttributes.position;
  if (!posAttrs || posAttrs.length === 0) return null;
  const basePos = geometry.getAttribute('position');
  if (!basePos || basePos.count === 0) return null;
  const resolvedNames = targetNames
    ?? (Array.isArray(geometry.userData.targetNames) ? (geometry.userData.targetNames as string[]) : null);
  if (!resolvedNames || resolvedNames.length !== posAttrs.length || resolvedNames.some(s => typeof s !== 'string' || !s)) {
    throw new Error(`extractMorphBankFromGeometry: missing or inconsistent targetNames for ${posAttrs.length} targets`);
  }
  const deltas = extractMorphDeltas(geometry, prefixCount ?? basePos.count, posScale);
  if (!deltas) return null;
  return buildMorphBank(deltas.deltaPos, deltas.deltaNrm, resolvedNames, Math.min(prefixCount ?? basePos.count, basePos.count), sculptMaxRad);
}

/**
 * Zero-allocation CPU reference evaluation of a `V2MorphBank`'s primary part from `solveChimpFACS` weights `facsWeights`
 * (28 floats) and `p2yBuf[p2yIndex]`. Only typed arrays and integers cross the call boundary (zero V8 float boxing).
 */
export function evaluateMorphBankCPUAt(
  bank: V2MorphBank,
  facsWeights: Float32Array,
  p2yBuf: Float32Array | Float64Array,
  p2yIndex: number,
  basePos: Float32Array,
  baseNrm: Float32Array,
  scratchWeights: Float32Array,
  outPos: Float32Array,
  outNrm: Float32Array,
): void {
  applyFacsMorphBindingAt(bank.binding, facsWeights, p2yBuf, p2yIndex, scratchWeights);
  evalMorphTargets(basePos, baseNrm, bank.deltaPos, bank.deltaNrm, scratchWeights, outPos, outNrm, bank.vertexCount);
}

/**
 * CPU reference evaluation of a `V2MorphBank`'s primary part from `solveChimpFACS` weights `facsWeights` (28 floats)
 * and swelling scalar `p2y`. For hot varying-`p2y` loops, prefer `evaluateMorphBankCPUAt`.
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

/**
 * Evaluates ALL morphed part ranges of a multi-part `V2MorphBank` onto a merged geometry's `basePos`/`baseNrm`
 * arrays in canonical bind space, respecting each part's `[vertexStart, vertexStart + vertexCount)` bounds.
 */
export function evaluateMultiPartMorphBankCPU(
  bank: V2MorphBank,
  facsWeights: Float32Array,
  p2yBuf: Float32Array | Float64Array,
  p2yIndex: number,
  basePos: Float32Array,
  baseNrm: Float32Array,
  scratchWeights: Float32Array,
  outPos: Float32Array,
  outNrm: Float32Array,
): void {
  outPos.set(basePos);
  outNrm.set(baseNrm);
  for (let p = 0; p < bank.parts.length; p++) {
    const part = bank.parts[p];
    applyFacsMorphBindingAt(part.binding, facsWeights, p2yBuf, p2yIndex, scratchWeights);
    evalMorphTargets(
      basePos,
      baseNrm,
      part.deltaPos,
      part.deltaNrm,
      scratchWeights,
      outPos,
      outNrm,
      part.vertexCount,
      part.vertexStart,
    );
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Unified vertex attributes (v2 -> runtime body layout with zero shader recompiles).

const UNIFIED_ATTRS = [
  ['position', 3], ['normal', 3], ['aSkinIndex', 4], ['aSkinWeight', 4], ['aRegA', 4], ['aRegB', 4], ['aRegC', 4],
] as const;

function copyOwnedFloatAttr(src: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, size: number, n: number): Float32Array {
  const out = new Float32Array(n * size);
  for (let v = 0; v < n; v++) for (let k = 0; k < size; k++) out[v * size + k] = src.getComponent(v, k);
  return out;
}

function isFloatArray(arr: ArrayLike<number>): boolean {
  return arr instanceof Float32Array || arr instanceof Float64Array;
}

function isIntegerPositionAttr(attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): boolean {
  if (attr.normalized) return true;
  return !isFloatArray(attr.array);
}

function assertValidPositionEncoding(
  attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  quant: V2Quant | null,
  label: string,
): void {
  const isFloat = isFloatArray(attr.array);
  if (!quant && isIntegerPositionAttr(attr)) {
    throw new Error(`${label}: integer or normalized POSITION requires valid extras.quant`);
  }
  if (isFloat && attr.normalized) {
    throw new Error(`${label}: float POSITION must not be marked normalized`);
  }
  if (!isFloat && !attr.normalized) {
    throw new Error(`${label}: integer POSITION must be declared normalized: true for extras.quant reconstruction`);
  }
}

/**
 * Normalizes a v2 mesh primitive into owned float attributes (`position` reconstructed in canonical metres via
 * `offset + scale * normPos` when `quant` is present, `normal`, `aSkinIndex`, `aSkinWeight`, `aRegA/B/C`, plus
 * `uv`, `tangent`, and `aPart` when present) so runtime skinning and v2 surface shading operate directly in metres.
 * Rejects integer `POSITION` attributes that lack valid `extras.quant` or omit `normalized: true` (while allowing
 * genuine unnormalized float metre-space geometry without `extras.quant`).
 */
export function normalizeV2Geometry(
  src: THREE.BufferGeometry,
  quant: V2Quant | null = null,
  zones: readonly V2Zone[] = [],
  defaultPartId = 0,
): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  const pos = src.getAttribute('position');
  if (!pos) throw new Error('v2 mesh missing position attribute');
  assertValidPositionEncoding(pos, quant, 'v2 mesh');
  const n = pos.count;

  // Reconstruct canonical bind metres before any merging, slicing, or skinning (ASSET-SPECS-CHAR-FABLE §1.5).
  const posOut = new Float32Array(n * 3);
  if (quant) {
    const sc = quant.scale, ox = quant.offset[0], oy = quant.offset[1], oz = quant.offset[2];
    for (let v = 0; v < n; v++) {
      posOut[v * 3] = ox + sc * pos.getX(v);
      posOut[v * 3 + 1] = oy + sc * pos.getY(v);
      posOut[v * 3 + 2] = oz + sc * pos.getZ(v);
    }
  } else {
    for (let v = 0; v < n; v++) {
      posOut[v * 3] = pos.getX(v);
      posOut[v * 3 + 1] = pos.getY(v);
      posOut[v * 3 + 2] = pos.getZ(v);
    }
  }
  g.setAttribute('position', new THREE.BufferAttribute(posOut, 3));

  const nrm = src.getAttribute('normal');
  if (nrm) {
    const nrmOut = new Float32Array(n * 3);
    for (let v = 0; v < n; v++) {
      const nx = nrm.getX(v), ny = nrm.getY(v), nz = nrm.getZ(v);
      const l2 = nx * nx + ny * ny + nz * nz;
      if (Number.isFinite(l2) && l2 > 1e-12) {
        const inv = 1 / Math.sqrt(l2);
        nrmOut[v * 3] = nx * inv; nrmOut[v * 3 + 1] = ny * inv; nrmOut[v * 3 + 2] = nz * inv;
      } else {
        // Leave invalid/zero normals unhealed so validateV2Geometry/validatePortraitBust explicitly rejects them.
        nrmOut[v * 3] = nx; nrmOut[v * 3 + 1] = ny; nrmOut[v * 3 + 2] = nz;
      }
    }
    g.setAttribute('normal', new THREE.BufferAttribute(nrmOut, 3));
  }

  const si = src.getAttribute('aSkinIndex') ?? src.getAttribute('skinIndex');
  const sw = src.getAttribute('aSkinWeight') ?? src.getAttribute('skinWeight');
  if (si) g.setAttribute('aSkinIndex', new THREE.BufferAttribute(copyOwnedFloatAttr(si, 4, n), 4));
  if (sw) g.setAttribute('aSkinWeight', new THREE.BufferAttribute(copyOwnedFloatAttr(sw, 4, n), 4));

  const uvAttr = src.getAttribute('uv');
  const uvOut = uvAttr ? copyOwnedFloatAttr(uvAttr, 2, n) : null;
  if (uvOut) g.setAttribute('uv', new THREE.BufferAttribute(uvOut, 2));

  const tanAttr = src.getAttribute('tangent');
  if (tanAttr) {
    if (tanAttr.itemSize !== 4 || tanAttr.count !== n) {
      throw new Error(`v2 mesh malformed tangent attribute (itemSize=${tanAttr.itemSize}, count=${tanAttr.count}, expected 4/${n})`);
    }
    const tanOut = copyOwnedFloatAttr(tanAttr, 4, n);
    for (let v = 0; v < n; v++) {
      const o = v * 4;
      const tx = tanOut[o], ty = tanOut[o + 1], tz = tanOut[o + 2], tw = tanOut[o + 3];
      if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz) || !Number.isFinite(tw)) {
        // Leave non-finite components intact so validateV2Geometry / validatePortraitBust explicitly rejects them.
        continue;
      }
      const l2 = tx * tx + ty * ty + tz * tz;
      if (Number.isFinite(l2) && l2 > 1e-12) {
        const inv = 1 / Math.sqrt(l2);
        tanOut[o] = tx * inv; tanOut[o + 1] = ty * inv; tanOut[o + 2] = tz * inv;
        tanOut[o + 3] = tw < 0 ? -1 : 1;
      } else {
        tanOut[o] = 1; tanOut[o + 1] = 0; tanOut[o + 2] = 0; tanOut[o + 3] = 1;
      }
    }
    g.setAttribute('tangent', new THREE.BufferAttribute(tanOut, 4));
  }

  // Preserve surface part ID (low byte of `_part`: 0..9) as `aPart` for surface-based texture array selection.
  const rawPartAttr = src.getAttribute('aPart') ?? src.getAttribute('_part');
  const partOut = new Float32Array(n);
  for (let v = 0; v < n; v++) {
    const raw = rawPartAttr ? Math.round(rawPartAttr.getX(v)) : defaultPartId;
    partOut[v] = raw & 0xff;
  }
  g.setAttribute('aPart', new THREE.BufferAttribute(partOut, 1));

  const regA = src.getAttribute('aRegA') ?? src.getAttribute('_arega');
  const regB = src.getAttribute('aRegB') ?? src.getAttribute('_aregb');
  const regC = src.getAttribute('aRegC') ?? src.getAttribute('_aregc');
  if (regA && regB && regC) {
    g.setAttribute('aRegA', new THREE.BufferAttribute(copyOwnedFloatAttr(regA, 4, n), 4));
    g.setAttribute('aRegB', new THREE.BufferAttribute(copyOwnedFloatAttr(regB, 4, n), 4));
    g.setAttribute('aRegC', new THREE.BufferAttribute(copyOwnedFloatAttr(regC, 4, n), 4));
  } else {
    // Synthesize compatible region weights from v2 `_part`, `_furlen`, `_aux`, and UV0 `extras.zones`.
    const furAttr = src.getAttribute('_furlen');
    const auxAttr = src.getAttribute('_aux');
    const lipZone = zones.find(z => z.name === 'lip') ?? null;
    const swellZone = zones.find(z => z.name === 'swell') ?? null;
    const tuftZone = zones.find(z => z.name === 'tuft') ?? null;
    const grayZone = zones.find(z => z.name === 'gray') ?? null;
    const baldZone = zones.find(z => z.name === 'bald') ?? null;
    const backZone = zones.find(z => z.name === 'back') ?? null;
    const beardZone = zones.find(z => z.name === 'beard') ?? null;

    const aA = new Float32Array(n * 4), aB = new Float32Array(n * 4), aC = new Float32Array(n * 4);
    for (let v = 0; v < n; v++) {
      const partId = partOut[v];
      const furLen = furAttr ? furAttr.getX(v) : (partId === 0 ? 0.6 : 0);
      const skin = partId === 0 ? Math.max(0, Math.min(1, 1 - furLen * 4)) : 1;
      const eye = partId === 3 ? 1 : 0;
      const ao = auxAttr && auxAttr.itemSize >= 3 ? Math.max(0.25, Math.min(1, auxAttr.getZ(v))) : 1;
      const u = uvOut ? uvOut[v * 2] : 0, tv = uvOut ? uvOut[v * 2 + 1] : 0;
      const isBodyOrFace = partId <= 2;
      const lip = isBodyOrFace && uvOut && lipZone ? evalZoneMask(u, tv, lipZone) : 0;
      const swell = isBodyOrFace && uvOut && swellZone ? evalZoneMask(u, tv, swellZone) : 0;
      const tuft = isBodyOrFace && uvOut && tuftZone ? evalZoneMask(u, tv, tuftZone) : 0;
      const gray = isBodyOrFace && uvOut && grayZone ? evalZoneMask(u, tv, grayZone) : 0;
      const bald = isBodyOrFace && uvOut && baldZone ? evalZoneMask(u, tv, baldZone) : 0;
      const back = isBodyOrFace && uvOut && backZone ? evalZoneMask(u, tv, backZone) : (partId === 0 ? 1 : 0);
      const beard = isBodyOrFace && uvOut && beardZone ? evalZoneMask(u, tv, beardZone) : 0;
      const o = v * 4;
      aA[o] = skin; aA[o + 1] = eye; aA[o + 2] = lip; aA[o + 3] = swell;
      aB[o] = tuft; aB[o + 1] = gray; aB[o + 2] = bald; aB[o + 3] = ao;
      aC[o] = partId >= 5 && partId <= 8 ? 1 : 0; aC[o + 1] = back; aC[o + 2] = beard; aC[o + 3] = 0.5;
    }
    g.setAttribute('aRegA', new THREE.BufferAttribute(aA, 4));
    g.setAttribute('aRegB', new THREE.BufferAttribute(aB, 4));
    g.setAttribute('aRegC', new THREE.BufferAttribute(aC, 4));
  }

  const idx = src.getIndex();
  if (idx) {
    const ic = idx.count;
    const idxOut = n > 65535 ? new Uint32Array(ic) : new Uint16Array(ic);
    for (let i = 0; i < ic; i++) idxOut[i] = idx.getX(i);
    g.setIndex(new THREE.BufferAttribute(idxOut, 1));
  }
  if (src.morphAttributes.position) g.morphAttributes.position = src.morphAttributes.position;
  if (src.morphAttributes.normal) g.morphAttributes.normal = src.morphAttributes.normal;
  if (src.userData.targetNames) g.userData.targetNames = src.userData.targetNames;
  g.computeBoundingSphere();
  return g;
}

// ---------------------------------------------------------------------------------------------------------------
// Dedicated <6,000-vertex portrait bust validation and extraction (exclusive upper bound: 1..5,999).

/** Validates a dedicated portrait bust geometry (strictly < PORTRAIT_BUST_MAX_VERTICES = 6,000 vertices), including optional uv/aPart/tangent attributes. */
export function validatePortraitBust(g: THREE.BufferGeometry, boneCount = BONE_COUNT): string[] {
  const problems: string[] = [];
  const pos = g.getAttribute('position');
  if (!pos) return ['bust missing position attribute'];
  const n = pos.count;
  if (n <= 0 || n >= PORTRAIT_BUST_MAX_VERTICES) {
    problems.push(`bust has ${n} vertices (must be 1..${PORTRAIT_BUST_MAX_VERTICES - 1})`);
  }
  for (const [name, size] of UNIFIED_ATTRS) {
    const a = g.getAttribute(name);
    if (!a) problems.push(`bust missing attribute ${name}`);
    else if (a.itemSize !== size || a.count !== n) problems.push(`bust attribute ${name} shape mismatch`);
  }
  const uv = g.getAttribute('uv');
  if (uv && (uv.itemSize !== 2 || uv.count !== n)) problems.push('bust attribute uv shape mismatch');
  const part = g.getAttribute('aPart');
  if (part && (part.itemSize !== 1 || part.count !== n)) problems.push('bust attribute aPart shape mismatch');
  const tan = g.getAttribute('tangent');
  if (tan && (tan.itemSize !== 4 || tan.count !== n)) problems.push('bust attribute tangent shape mismatch');
  const index = g.getIndex();
  if (!index || index.count < 3 || index.count % 3 !== 0) problems.push('bust missing or invalid triangle index');
  if (problems.length) return problems;

  for (let i = 0; i < index!.count; i++) {
    const k = index!.getX(i);
    if (!Number.isInteger(k) || k < 0 || k >= n) { problems.push('bust index out of range'); break; }
  }
  const nrm = g.getAttribute('normal');
  const si = g.getAttribute('aSkinIndex'), sw = g.getAttribute('aSkinWeight');
  const regA = g.getAttribute('aRegA'), regB = g.getAttribute('aRegB'), regC = g.getAttribute('aRegC');
  for (let v = 0; v < n; v++) {
    if (!Number.isFinite(pos.getX(v)) || !Number.isFinite(pos.getY(v)) || !Number.isFinite(pos.getZ(v))) {
      problems.push('bust position not finite'); break;
    }
    const nx = nrm.getX(v), ny = nrm.getY(v), nz = nrm.getZ(v);
    const nl2 = nx * nx + ny * ny + nz * nz;
    if (!Number.isFinite(nl2) || nl2 <= 1e-12) {
      problems.push('bust normal invalid or zero-length'); break;
    }
    let wSum = 0;
    for (let k = 0; k < 4; k++) {
      const b = si.getComponent(v, k), w = sw.getComponent(v, k);
      if (!Number.isInteger(b) || b < 0 || b >= boneCount || !Number.isFinite(w) || w < 0 || w > 1) {
        problems.push('bust skin joint/weight invalid'); v = n; break;
      }
      wSum += w;
    }
    if (v >= n) break;
    if (Math.abs(wSum - 1) > 0.005) { problems.push('bust skin weights do not sum to 1'); break; }
    for (let k = 0; k < 4; k++) {
      if (!Number.isFinite(regA.getComponent(v, k)) || !Number.isFinite(regB.getComponent(v, k)) || !Number.isFinite(regC.getComponent(v, k))) {
        problems.push('bust region weights not finite'); v = n; break;
      }
    }
    if (v >= n) break;
    if (uv && (!Number.isFinite(uv.getX(v)) || !Number.isFinite(uv.getY(v)))) {
      problems.push('bust uv not finite'); break;
    }
    if (part && !Number.isFinite(part.getX(v))) {
      problems.push('bust aPart not finite'); break;
    }
    if (tan) {
      const tx = tan.getX(v), ty = tan.getY(v), tz = tan.getZ(v), tw = tan.getW(v);
      const tl2 = tx * tx + ty * ty + tz * tz;
      if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz) || !Number.isFinite(tw)
        || !Number.isFinite(tl2) || tl2 <= 1e-12 || Math.abs(tw) < 0.5 || Math.abs(tw) > 1.05) {
        problems.push('bust tangent invalid, non-finite, or zero-length'); break;
      }
    }
  }
  return problems;
}

/**
 * Zero-allocation boolean validation counterpart to `validatePortraitBust` for hot portrait/binding paths (`GP-1`).
 * Checks identical vertex/index/skin/normal/region/optional-attribute invariants without allocating error arrays.
 */
export function isPortraitBustValid(g: THREE.BufferGeometry, boneCount = BONE_COUNT): boolean {
  const pos = g.getAttribute('position');
  if (!pos || pos.itemSize !== 3) return false;
  const n = pos.count;
  if (n <= 0 || n >= PORTRAIT_BUST_MAX_VERTICES) return false;
  const nrm = g.getAttribute('normal');
  const si = g.getAttribute('aSkinIndex'), sw = g.getAttribute('aSkinWeight');
  const regA = g.getAttribute('aRegA'), regB = g.getAttribute('aRegB'), regC = g.getAttribute('aRegC');
  if (!nrm || nrm.itemSize !== 3 || nrm.count !== n) return false;
  if (!si || si.itemSize !== 4 || si.count !== n || !sw || sw.itemSize !== 4 || sw.count !== n) return false;
  if (!regA || regA.itemSize !== 4 || regA.count !== n || !regB || regB.itemSize !== 4 || regB.count !== n || !regC || regC.itemSize !== 4 || regC.count !== n) return false;
  const uv = g.getAttribute('uv');
  if (uv && (uv.itemSize !== 2 || uv.count !== n)) return false;
  const part = g.getAttribute('aPart');
  if (part && (part.itemSize !== 1 || part.count !== n)) return false;
  const tan = g.getAttribute('tangent');
  if (tan && (tan.itemSize !== 4 || tan.count !== n)) return false;
  const index = g.getIndex();
  if (!index || index.count < 3 || index.count % 3 !== 0) return false;
  for (let i = 0; i < index.count; i++) {
    const k = index.getX(i);
    if (!Number.isInteger(k) || k < 0 || k >= n) return false;
  }
  for (let v = 0; v < n; v++) {
    if (!Number.isFinite(pos.getX(v)) || !Number.isFinite(pos.getY(v)) || !Number.isFinite(pos.getZ(v))) return false;
    const nx = nrm.getX(v), ny = nrm.getY(v), nz = nrm.getZ(v);
    const nl2 = nx * nx + ny * ny + nz * nz;
    if (!Number.isFinite(nl2) || nl2 <= 1e-12) return false;
    let wSum = 0;
    for (let k = 0; k < 4; k++) {
      const b = si.getComponent(v, k), w = sw.getComponent(v, k);
      if (!Number.isInteger(b) || b < 0 || b >= boneCount || !Number.isFinite(w) || w < 0 || w > 1) return false;
      wSum += w;
    }
    if (Math.abs(wSum - 1) > 0.005) return false;
    for (let k = 0; k < 4; k++) {
      if (!Number.isFinite(regA.getComponent(v, k)) || !Number.isFinite(regB.getComponent(v, k)) || !Number.isFinite(regC.getComponent(v, k))) return false;
    }
    if (uv && (!Number.isFinite(uv.getX(v)) || !Number.isFinite(uv.getY(v)))) return false;
    if (part && !Number.isFinite(part.getX(v))) return false;
    if (tan) {
      const tx = tan.getX(v), ty = tan.getY(v), tz = tan.getZ(v), tw = tan.getW(v);
      const tl2 = tx * tx + ty * ty + tz * tz;
      if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz) || !Number.isFinite(tw)
        || !Number.isFinite(tl2) || tl2 <= 1e-12 || Math.abs(tw) < 0.5 || Math.abs(tw) > 1.05) return false;
    }
  }
  return true;
}

/**
 * Extracts a dedicated `<6,000`-vertex portrait bust geometry from a v2 LOD0 mesh carrying `ranges.bust`
 * (ASSET-SPECS-CHAR-FABLE §1.4: contiguous prefix vertices `[0, vertexCount)` and indices `[firstIndex, firstIndex + indexCount)`).
 * Returns `null` silently if the range is missing, invalid, or `>= PORTRAIT_BUST_MAX_VERTICES` (6,000).
 */
export function extractPortraitBust(
  source: THREE.BufferGeometry,
  range: V2BustRange | null | undefined,
  quant: V2Quant | null = null,
): THREE.BufferGeometry | null {
  if (!range) return null;
  const { firstIndex, indexCount, vertexCount } = range;
  if (!Number.isInteger(vertexCount) || vertexCount <= 0 || vertexCount >= PORTRAIT_BUST_MAX_VERTICES) return null;
  if (!Number.isInteger(firstIndex) || firstIndex < 0 || !Number.isInteger(indexCount) || indexCount < 3 || indexCount % 3 !== 0) return null;
  const norm = normalizeV2Geometry(source, quant);
  const srcIndex = norm.getIndex();
  const srcPos = norm.getAttribute('position');
  if (!srcIndex || !srcPos || vertexCount > srcPos.count || firstIndex + indexCount > srcIndex.count) {
    norm.dispose();
    return null;
  }

  const bust = new THREE.BufferGeometry();
  for (const [name, size] of UNIFIED_ATTRS) {
    const a = norm.getAttribute(name);
    if (!a || a.itemSize !== size) { bust.dispose(); norm.dispose(); return null; }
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
  const tan = norm.getAttribute('tangent');
  if (tan && tan.itemSize === 4 && tan.count >= vertexCount) {
    const buf = new Float32Array(vertexCount * 4);
    for (let v = 0; v < vertexCount; v++) for (let k = 0; k < 4; k++) buf[v * 4 + k] = tan.getComponent(v, k);
    bust.setAttribute('tangent', new THREE.BufferAttribute(buf, 4));
  }
  const part = norm.getAttribute('aPart');
  if (part && part.count >= vertexCount) {
    const buf = new Float32Array(vertexCount);
    for (let v = 0; v < vertexCount; v++) buf[v] = part.getX(v);
    bust.setAttribute('aPart', new THREE.BufferAttribute(buf, 1));
  }
  const indices = new Uint16Array(indexCount);
  for (let i = 0; i < indexCount; i++) {
    const k = srcIndex.getX(firstIndex + i);
    if (k < 0 || k >= vertexCount) { bust.dispose(); norm.dispose(); return null; }
    indices[i] = k;
  }
  bust.setIndex(new THREE.BufferAttribute(indices, 1));
  norm.dispose();
  if (validatePortraitBust(bust).length > 0) { bust.dispose(); return null; }
  bust.computeBoundingSphere();
  return bust;
}

/**
 * Slices a `<6,000`-vertex head-and-shoulders portrait bust from a unified body geometry (e.g., procedural LOD0)
 * by retaining triangles touching `y >= minY` and `|x| <= maxAbsX`. Returns `null` if the slice reaches `maxVertices`
 * (exclusive `< 6,000` cap).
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
  if (limit <= 1) return null;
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
        if (nv >= limit - 1) return null; // exclusive: keptVerts.length must stay < limit (<= 5,999)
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
  const tan = source.getAttribute('tangent');
  if (tan && tan.itemSize === 4) {
    const buf = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) { const ov = keptVerts[i]; for (let k = 0; k < 4; k++) buf[i * 4 + k] = tan.getComponent(ov, k); }
    bust.setAttribute('tangent', new THREE.BufferAttribute(buf, 4));
  }
  const part = source.getAttribute('aPart') ?? source.getAttribute('_part');
  if (part) {
    const buf = new Float32Array(n);
    for (let i = 0; i < n; i++) buf[i] = Math.round(part.getX(keptVerts[i])) & 0xff;
    bust.setAttribute('aPart', new THREE.BufferAttribute(buf, 1));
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
  quant?: unknown;
  zones?: unknown;
  jawOpenMaxRad?: unknown;
  family?: { id?: unknown; name?: unknown };
  ranges?: {
    bust?: { firstIndex?: unknown; indexCount?: unknown; vertexCount?: unknown };
    morph?: Record<string, { vertexCount?: unknown }>;
  };
}

function readBustRange(extras: V2Extras): V2BustRange | null {
  const b = extras.ranges?.bust;
  if (!b || typeof b.firstIndex !== 'number' || typeof b.indexCount !== 'number' || typeof b.vertexCount !== 'number') return null;
  if (!Number.isInteger(b.vertexCount) || b.vertexCount <= 0 || b.vertexCount >= PORTRAIT_BUST_MAX_VERTICES) return null;
  if (!Number.isInteger(b.indexCount) || b.indexCount < 3 || b.indexCount % 3 !== 0 || !Number.isInteger(b.firstIndex) || b.firstIndex < 0) return null;
  return { firstIndex: b.firstIndex, indexCount: b.indexCount, vertexCount: b.vertexCount };
}

function readMorphPrefixCount(extras: V2Extras, partName: V2PartName, fallbackCount: number): number {
  const rec = extras.ranges?.morph?.[partName];
  if (rec && typeof rec.vertexCount === 'number' && Number.isInteger(rec.vertexCount) && rec.vertexCount > 0) {
    return Math.min(rec.vertexCount, fallbackCount);
  }
  return fallbackCount;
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
  const uv = g.getAttribute('uv');
  if (uv && (uv.itemSize !== 2 || uv.count !== n)) problems.push('v2 part uv shape mismatch');
  const tan = g.getAttribute('tangent');
  if (tan && (tan.itemSize !== 4 || tan.count !== n)) problems.push('v2 part tangent shape mismatch');
  if (problems.length) return problems;
  for (let i = 0; i < idx!.count; i++) {
    const k = idx!.getX(i);
    if (!Number.isInteger(k) || k < 0 || k >= n) { problems.push('v2 part index out of bounds'); break; }
  }
  for (let v = 0; v < n; v++) {
    if (!Number.isFinite(pos.getX(v)) || !Number.isFinite(pos.getY(v)) || !Number.isFinite(pos.getZ(v))) {
      problems.push('v2 part non-finite position'); break;
    }
    const nx = nrm!.getX(v), ny = nrm!.getY(v), nz = nrm!.getZ(v);
    const nl2 = nx * nx + ny * ny + nz * nz;
    if (!Number.isFinite(nl2) || nl2 <= 1e-12) {
      problems.push('v2 part invalid or zero-length normal'); break;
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
    if (v < n && uv && (!Number.isFinite(uv.getX(v)) || !Number.isFinite(uv.getY(v)))) {
      problems.push('v2 part non-finite uv'); break;
    }
    if (v < n && tan) {
      const tx = tan.getX(v), ty = tan.getY(v), tz = tan.getZ(v), tw = tan.getW(v);
      const tl2 = tx * tx + ty * ty + tz * tz;
      if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz) || !Number.isFinite(tw)
        || !Number.isFinite(tl2) || tl2 <= 1e-12) {
        problems.push('v2 part invalid or non-finite tangent'); break;
      }
    }
  }
  return problems;
}

/**
 * Merges multiple normalized v2 parts (`body`, `face`, `eye-pair`, `oral`) into one unified `BufferGeometry`,
 * preserving `uv`, `tangent`, `aPart`, and returning exact per-part `[vertexStart, vertexCount)` ranges.
 */
function mergeNormalizedParts(
  entries: readonly { part: V2PartName; geo: THREE.BufferGeometry }[],
): { geometry: THREE.BufferGeometry; ranges: V2PartRange[] } {
  if (entries.length === 1) {
    const only = entries[0];
    return {
      geometry: only.geo,
      ranges: [{ part: only.part, vertexStart: 0, vertexCount: only.geo.getAttribute('position').count }],
    };
  }
  let totalVerts = 0, totalIdx = 0;
  let allHaveUv = true, anyHaveTan = false;
  const ranges: V2PartRange[] = [];
  for (const { part, geo } of entries) {
    const count = geo.getAttribute('position').count;
    ranges.push({ part, vertexStart: totalVerts, vertexCount: count });
    totalVerts += count;
    totalIdx += geo.getIndex()!.count;
    if (!geo.getAttribute('uv')) allHaveUv = false;
    if (geo.getAttribute('tangent')) anyHaveTan = true;
  }
  const merged = new THREE.BufferGeometry();
  for (const [name, size] of UNIFIED_ATTRS) {
    const out = new Float32Array(totalVerts * size);
    let vo = 0;
    for (const { geo } of entries) {
      const a = geo.getAttribute(name);
      for (let v = 0; v < a.count; v++) for (let k = 0; k < size; k++) out[(vo + v) * size + k] = a.getComponent(v, k);
      vo += a.count;
    }
    merged.setAttribute(name, new THREE.BufferAttribute(out, size));
  }
  if (allHaveUv) {
    const out = new Float32Array(totalVerts * 2);
    let vo = 0;
    for (const { geo } of entries) {
      const a = geo.getAttribute('uv');
      for (let v = 0; v < a.count; v++) { out[(vo + v) * 2] = a.getX(v); out[(vo + v) * 2 + 1] = a.getY(v); }
      vo += a.count;
    }
    merged.setAttribute('uv', new THREE.BufferAttribute(out, 2));
  }
  if (anyHaveTan) {
    const out = new Float32Array(totalVerts * 4);
    let vo = 0;
    for (const { geo } of entries) {
      const a = geo.getAttribute('tangent');
      const count = geo.getAttribute('position').count;
      if (a && a.itemSize === 4) {
        for (let v = 0; v < count; v++) for (let k = 0; k < 4; k++) out[(vo + v) * 4 + k] = a.getComponent(v, k);
      } else {
        for (let v = 0; v < count; v++) { out[(vo + v) * 4] = 1; out[(vo + v) * 4 + 3] = 1; }
      }
      vo += count;
    }
    merged.setAttribute('tangent', new THREE.BufferAttribute(out, 4));
  }
  {
    const out = new Float32Array(totalVerts);
    let vo = 0;
    for (const { geo } of entries) {
      const a = geo.getAttribute('aPart');
      const count = geo.getAttribute('position').count;
      if (a) for (let v = 0; v < count; v++) out[vo + v] = a.getX(v);
      vo += count;
    }
    merged.setAttribute('aPart', new THREE.BufferAttribute(out, 1));
  }
  const indices = totalVerts > 65535 ? new Uint32Array(totalIdx) : new Uint16Array(totalIdx);
  let io = 0, vo = 0;
  for (const { geo } of entries) {
    const idx = geo.getIndex()!;
    for (let i = 0; i < idx.count; i++) indices[io + i] = idx.getX(i) + vo;
    io += idx.count;
    vo += geo.getAttribute('position').count;
  }
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.computeBoundingSphere();
  return { geometry: merged, ranges };
}

const DEFAULT_PART_ID: Readonly<Record<V2PartName, number>> = {
  body: 0, face: 2, 'eye-pair': 3, oral: 5, groom: 9,
};

/**
 * Parses a loaded glTF scene (either ABI v2 4-family / standalone bust asset or ABI v1 legacy hero) into a
 * validated `ResolvedHeroAsset`. Reconstructs canonical metres from `extras.quant`, reads real mesh morph names
 * (`mesh.userData.targetNames` / `mesh.morphTargetDictionary`), packs all morphed part ranges (`body` swelling,
 * `face` expressions, `oral` `AU19`) with exact part-local vertex offsets, and validates normals and `<6,000` busts.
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

  const quant = parseQuant(extras.quant);
  const zones = parseZones(extras.zones);
  const posDeltaScale = quant ? quant.scale : 1;

  const assetKeyMatch = /^chimp\/([^/]+)\/lod[03]$/.exec(id);
  const expectedFromAssetKey: ChimpFamily | null =
    assetKeyMatch && (CHIMP_FAMILIES as readonly string[]).includes(assetKeyMatch[1])
      ? (assetKeyMatch[1] as ChimpFamily)
      : null;

  let nameFamily: ChimpFamily | null = null;
  if (extras.family?.name !== undefined) {
    if (typeof extras.family.name !== 'string' || !(CHIMP_FAMILIES as readonly string[]).includes(extras.family.name)) {
      throw new Error(`v2 hero asset rejected: invalid extras.family.name ${String(extras.family.name)}`);
    }
    nameFamily = extras.family.name as ChimpFamily;
  }
  let idFamily: ChimpFamily | null = null;
  if (extras.family?.id !== undefined) {
    const rawId = extras.family.id;
    if (typeof rawId !== 'number' || !Number.isInteger(rawId) || rawId < 0 || rawId >= CHIMP_FAMILIES.length) {
      throw new Error(`v2 hero asset rejected: invalid extras.family.id ${String(rawId)}`);
    }
    idFamily = CHIMP_FAMILIES[rawId];
  }
  if (nameFamily !== null && idFamily !== null && nameFamily !== idFamily) {
    throw new Error(`v2 hero asset rejected: extras.family.name (${nameFamily}) disagrees with extras.family.id (${idFamily})`);
  }
  const resolvedFamily: ChimpFamily = nameFamily ?? idFamily ?? expectedFromAssetKey ?? family;
  if (expectedFromAssetKey !== null && resolvedFamily !== expectedFromAssetKey) {
    throw new Error(`v2 hero asset rejected: resolved family ${resolvedFamily} mismatches fetched asset ${id} (expected ${expectedFromAssetKey})`);
  }
  const sculptMaxRad = typeof extras.jawOpenMaxRad === 'number' && extras.jawOpenMaxRad > 0 ? extras.jawOpenMaxRad : AU26_SCULPT_MAX;

  const parts: Partial<Record<V2PartName, THREE.BufferGeometry>> = {};
  const skinnedParts: { part: V2PartName; geo: THREE.BufferGeometry; mesh: THREE.Mesh }[] = [];
  let vertexCount = 0, triangleCount = 0;

  for (const mesh of meshes) {
    const partName = (V2_PART_NAMES as readonly string[]).includes(mesh.name) ? (mesh.name as V2PartName) : 'body';
    const morphPosAttrs = mesh.geometry.morphAttributes.position;
    if (morphPosAttrs) {
      for (let t = 0; t < morphPosAttrs.length; t++) {
        assertValidPositionEncoding(morphPosAttrs[t], quant, `v2 part ${partName} morph[${t}]`);
      }
    }
    const norm = normalizeV2Geometry(mesh.geometry, quant, zones, DEFAULT_PART_ID[partName]);
    const partProblems = validateV2Geometry(norm, abi.boneCount);
    if (partProblems.length) {
      norm.dispose();
      throw new Error(`v2 part ${partName} rejected: ${partProblems.join('; ')}`);
    }
    const vCount = norm.getAttribute('position').count;
    const tCount = (norm.getIndex()?.count ?? 0) / 3;
    if (partName === 'groom') {
      if (vCount > abi.maxCardVertices) {
        norm.dispose();
        throw new Error(`v2 groom exceeds ${abi.maxCardVertices} vertices (${vCount})`);
      }
    } else {
      vertexCount += vCount;
      triangleCount += tCount;
      skinnedParts.push({ part: partName, geo: norm, mesh });
    }
    parts[partName] = norm;
    if (Array.isArray(mesh.material)) for (const m of mesh.material) m.dispose();
    else (mesh.material as THREE.Material | undefined)?.dispose();
  }

  if (skinnedParts.length === 0) throw new Error('v2 hero asset holds no skinned part');
  if (vertexCount > V2_HERO_MAX_VERTICES) throw new Error(`v2 hero has ${vertexCount} vertices (cap ${V2_HERO_MAX_VERTICES})`);
  if (triangleCount > V2_HERO_MAX_TRIANGLES) throw new Error(`v2 hero has ${triangleCount} triangles (cap ${V2_HERO_MAX_TRIANGLES})`);

  const merged = mergeNormalizedParts(skinnedParts);

  // Build multi-part morph bank covering ALL morphed skinned parts (`body`, `face`, `oral`) with exact merged offsets.
  const morphSpecs: MorphPartBuildSpec[] = [];
  for (let i = 0; i < skinnedParts.length; i++) {
    const { part, mesh } = skinnedParts[i];
    const posAttrs = mesh.geometry.morphAttributes.position;
    if (!posAttrs || posAttrs.length === 0) continue;
    const targetNames = resolveMeshMorphTargetNames(mesh, posAttrs.length);
    const range = merged.ranges[i];
    const prefixCount = readMorphPrefixCount(extras, part, range.vertexCount);
    const deltas = extractMorphDeltas(mesh.geometry, prefixCount, posDeltaScale);
    if (!deltas) continue;
    morphSpecs.push({
      part,
      vertexStart: range.vertexStart,
      vertexCount: prefixCount,
      deltaPos: deltas.deltaPos,
      deltaNrm: deltas.deltaNrm,
      targetNames,
    });
  }
  const morphs = morphSpecs.length > 0 ? buildMultiPartMorphBank(morphSpecs, sculptMaxRad) : null;

  const bustRange = readBustRange(extras);
  // Note: `parts.body` is already dequantized to canonical metres, so pass `quant = null` here.
  const bust = bustRange && parts.body ? extractPortraitBust(parts.body, bustRange, null) : null;
  const owned = new Set<THREE.BufferGeometry>([merged.geometry, ...Object.values(parts).filter((g): g is THREE.BufferGeometry => !!g)]);
  if (bust) owned.add(bust);

  return {
    kind: 'v2', id, family: resolvedFamily, familyId: FAMILY_ID[resolvedFamily],
    geometry: merged.geometry, parts, partRanges: merged.ranges, morphs, bust, bustRange, quant, vertexCount, triangleCount,
    dispose() { morphs?.dispose(); for (const g of owned) g.dispose(); },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// 4-family runtime hero + detail texture + portrait bust binder (zero-pop crossfade, ref-counted retirement).

export interface HeroFamilyBinderOptions {
  readonly assets: ArtAssetManager;
  readonly compression: Compression;
  /** Asset request priority (default 100). */
  readonly priority?: number;
  /** Optional listener for silent diagnostic reasons (never throws or logs). */
  readonly onFallback?: (family: ChimpFamily, reason: string) => void;
}

export interface HeroFamilyBinder {
  /** Requests a family's hero GLB (v2 family -> v2 adult-male -> LEGACY_HERO_ID) and optional LOD0/standalone bust + detail maps. */
  requestFamily(family: ChimpFamily): void;
  /** Explicitly requests the standalone `chimp/portrait-bust` GLB when listed in the manifest. */
  requestPortraitBust(): void;
  /** Active promoted hero asset for `family` (or `adult-male`/v1 fallback), or null while still procedural. */
  active(family: ChimpFamily): ResolvedHeroAsset | null;
  /** Outgoing hero asset still dissolving out for `family` during a tier crossfade, or null when steady. */
  outgoing(family: ChimpFamily): ResolvedHeroAsset | null;
  /** Complementary outgoing coverage weight (`1 - familyMix(family)`) during crossfade, 0 when steady. */
  outgoingMix(family: ChimpFamily): number;
  /** Per-family 0..1 incoming dissolve factor (1 when steady). */
  familyMix(family: ChimpFamily): number;
  /** True when a newer tier/family asset is ready to promote on the next non-busy frame. */
  hasPending(family: ChimpFamily): boolean;
  /**
   * Promotes any pending asset for `family` when `!busy` (zero mid-transition swaps) and starts the 0.25 s
   * tier dissolve (`tierMix`), keeping the outgoing geometry alive until the dissolve finishes.
   */
  promote(family: ChimpFamily, busy: boolean): boolean;
  /** Advances per-family dissolve timers by `dt` seconds and retires completed outgoing assets. Zero allocations. */
  step(dt: number): void;
  /** Aggregate 0..1 cross-fade uniform holder for `tsl-chimp.ts` `ChimpV2Bindings.tierMix` (min active family mix). */
  readonly tierMix: { value: number };
  /** Dedicated `<6,000`-vertex portrait bust for `family`, or null (portrait falls back silently to hero mesh). */
  portraitBust(family: ChimpFamily): THREE.BufferGeometry | null;
  /** Standalone `chimp/portrait-bust` geometry when loaded and validated, or null. */
  standalonePortraitBust(): THREE.BufferGeometry | null;
  /** Register an externally built `<6,000`-vertex portrait bust for a family (validated; ignored if invalid). */
  setPortraitBust(family: ChimpFamily, bust: THREE.BufferGeometry | null): boolean;
  /** Currently resident shared v2 detail texture arrays + diffusion LUT (null entries when absent/streaming). */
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
 * Coordinates 4-family v2 hero GLBs, published P1 shared detail texture arrays (`chimp/shared/*` + `chimp/shared/diffusion`),
 * and `<6,000`-vertex portrait busts (both LOD0 `ranges.bust` and standalone `chimp/portrait-bust`) over `ArtAssetManager`,
 * falling back silently to `LEGACY_HERO_ID` when v2 packs are absent or fail validation.
 */
export function createHeroFamilyBinder(options: HeroFamilyBinderOptions): HeroFamilyBinder {
  const { assets, compression, onFallback } = options;
  const priority = options.priority ?? 100;
  const activeMap = new Map<ChimpFamily, ResolvedHeroAsset>();
  const outgoingMap = new Map<ChimpFamily, ResolvedHeroAsset>();
  const pendingMap = new Map<ChimpFamily, ResolvedHeroAsset>();
  const dissolveTime = new Map<ChimpFamily, number>();
  const refCounts = new Map<ResolvedHeroAsset, number>();
  const bustMap = new Map<ChimpFamily, THREE.BufferGeometry>();
  let standaloneBustAsset: V2FamilyAsset | null = null;
  let standaloneBustRequested = false;
  const lod0Assets: V2FamilyAsset[] = [];
  const requested = new Set<ChimpFamily>();
  const requestedAssetIds = new Set<string>();
  const stops: (() => void)[] = [];
  const tierMix = { value: 1 };
  let disposed = false;
  let texturesStarted = false;

  let hAlbedo: AssetHandle<ArrayTex> | null = null;
  let hNormal: AssetHandle<ArrayTex> | null = null;
  let hMaterial: AssetHandle<ArrayTex> | null = null;
  let hFlow: AssetHandle<ArrayTex> | null = null;
  let hDiffusion: AssetHandle<THREE.DataTexture | THREE.Texture> | null = null;

  const texSnapshot: {
    albedo: ArrayTex | null; normal: ArrayTex | null; material: ArrayTex | null;
    flow: ArrayTex | null; diffusion: THREE.DataTexture | THREE.Texture | null; readyCount: number;
  } = {
    albedo: null, normal: null, material: null, flow: null, diffusion: null, readyCount: 0,
  };

  function retain(asset: ResolvedHeroAsset) {
    refCounts.set(asset, (refCounts.get(asset) ?? 0) + 1);
  }
  function releaseAsset(asset: ResolvedHeroAsset | undefined) {
    if (!asset) return;
    const n = (refCounts.get(asset) ?? 1) - 1;
    if (n <= 0) {
      refCounts.delete(asset);
      asset.dispose();
    } else {
      refCounts.set(asset, n);
    }
  }
  function reqId<T>(id: string, prio: number): AssetHandle<T> {
    requestedAssetIds.add(id);
    return assets.request<T>(id, prio);
  }

  /**
   * Requests a P1 shared texture array by its published primary constituent IDs (`chimp/shared/*`), NEVER by the
   * array group name and NEVER requesting duplicate `cw/*` entries or unlinked `cw/8`. On devices where layer 0
   * selects a WebP fallback (no block compression or ASTC-only ETC1S), omits any tier-2 layer lacking a matching
   * WebP fallback (e.g. `face-detail`) so `buildArrayTexture` layer format/size agreement stays intact.
   */
  function requestSharedArray(arrayName: keyof typeof CHIMP_SHARED_TEXTURE_IDS): AssetHandle<ArrayTex> | null {
    const lookup = (id: string) => assets.entry(id) ?? undefined;
    const ids = CHIMP_SHARED_TEXTURE_IDS[arrayName];
    const present: AssetEntry[] = [];
    for (const id of ids) {
      const e = assets.entry(id);
      if (e && e.array?.name === arrayName) present.push(e);
    }
    if (present.length === 0) return null;
    present.sort((a, b) => a.array!.layer - b.array!.layer);
    const layer0 = present[0];
    if (layer0.array!.layer !== 0) return null;
    const baseSource = pickSource(layer0, compression, lookup);
    const chosen: AssetEntry[] = [];
    for (let i = 0; i < present.length; i++) {
      const e = present[i];
      if (e.array!.layer !== chosen.length) break; // array layers must stay contiguous 0..n-1
      const src = pickSource(e, compression, lookup);
      if (src.fallback !== baseSource.fallback) continue;
      chosen.push(e);
    }
    if (chosen.length === 0) return null;
    const handle = assets.array(arrayName);
    for (const e of chosen) reqId(e.id, priority - 5);
    return handle;
  }

  function startSharedTextures() {
    if (texturesStarted || disposed) return;
    texturesStarted = true;
    hAlbedo = requestSharedArray('chimp-albedo');
    hNormal = requestSharedArray('chimp-normal');
    hMaterial = requestSharedArray('chimp-material');
    hFlow = requestSharedArray('chimp-flow');
    if (assets.entry(CHIMP_TEXTURE_ARRAYS.diffusion)) {
      hDiffusion = reqId<THREE.DataTexture | THREE.Texture>(CHIMP_TEXTURE_ARRAYS.diffusion, priority - 5);
    }
  }

  function requestPortraitBust() {
    if (disposed || standaloneBustRequested) return;
    standaloneBustRequested = true;
    stops.push(assets.onManifest(() => {
      if (disposed) return;
      const entry = assets.entry(PORTRAIT_BUST_ASSET_ID);
      if (!entry || entry.kind !== 'glb') return;
      stops.push(assets.onReady(PORTRAIT_BUST_ASSET_ID, value => {
        if (disposed) return;
        const wrapped = asScene(value);
        if (!wrapped) return;
        try {
          const parsed = parseHeroFamilyScene(wrapped.scene, 'adult-male', PORTRAIT_BUST_ASSET_ID, wrapped.byteLength);
          if (parsed.kind === 'v2' && (parsed.bust || validatePortraitBust(parsed.geometry).length === 0)) {
            standaloneBustAsset?.dispose();
            standaloneBustAsset = parsed;
          } else {
            parsed.dispose();
          }
        } catch {
          // Silent fallback: hero mesh serves portraits if standalone bust fails validation.
        }
      }));
      reqId(PORTRAIT_BUST_ASSET_ID, priority - 8);
    }));
  }

  function queueAsset(family: ChimpFamily, asset: ResolvedHeroAsset) {
    if (disposed) { asset.dispose(); return; }
    const oldPending = pendingMap.get(family);
    if (oldPending === asset) return;
    retain(asset);
    if (oldPending) releaseAsset(oldPending);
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
    reqId(id, priority - 10);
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
    reqId(LEGACY_HERO_ID, priority);
  }

  function requestV2Id(family: ChimpFamily, id: string, nextStep: (why: string) => void) {
    let fellBack = false;
    const fallBack = (why: string) => {
      if (fellBack || disposed) return;
      fellBack = true;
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
    reqId(id, priority);
  }

  function requestFamily(family: ChimpFamily) {
    if (disposed || requested.has(family)) return;
    requested.add(family);
    stops.push(assets.onManifest(() => {
      if (disposed) return;
      startSharedTextures();
      tryRequestLod0Bust(family);
      requestPortraitBust();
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

  function smoothMix(tSec: number): number {
    if (tSec >= V2_TIER_DISSOLVE_S) return 1;
    const t = Math.max(0, tSec / V2_TIER_DISSOLVE_S);
    return t * t * (3 - 2 * t);
  }

  function syncAggregateTierMix() {
    let minMix = 1;
    for (const tSec of dissolveTime.values()) {
      const m = smoothMix(tSec);
      if (m < minMix) minMix = m;
    }
    tierMix.value = minMix;
  }

  return {
    au26RigScale: AU26_RIG_SCALE,
    tierMix,
    requestFamily,
    requestPortraitBust,
    active(family) {
      return activeMap.get(family) ?? activeMap.get('adult-male') ?? null;
    },
    outgoing(family) {
      return outgoingMap.get(family) ?? null;
    },
    familyMix(family) {
      const t = dissolveTime.get(family);
      return t === undefined ? 1 : smoothMix(t);
    },
    outgoingMix(family) {
      if (!outgoingMap.has(family)) return 0;
      const t = dissolveTime.get(family);
      return t === undefined ? 0 : 1 - smoothMix(t);
    },
    hasPending(family) {
      return pendingMap.has(family);
    },
    promote(family, busy) {
      if (busy || disposed) return false;
      const next = pendingMap.get(family);
      if (!next) return false;
      pendingMap.delete(family);
      // Capture both the family's own slot and the effective rendered asset (including borrowed adult-male fallback)
      // BEFORE updating activeMap, so a family's first promotion cross-fades cleanly from the previously drawn asset.
      const exactPrev = activeMap.get(family);
      const effectivePrev = activeMap.get(family) ?? activeMap.get('adult-male');
      const oldOutgoing = outgoingMap.get(family);
      if (effectivePrev && effectivePrev !== next) {
        if (effectivePrev !== exactPrev) {
          // Borrowed from adult-male: take an independent reference for outgoingMap so retiring the dissolve never
          // consumes adult-male's active reference (retain BEFORE releasing oldOutgoing to keep refCount > 0).
          retain(effectivePrev);
        }
        if (oldOutgoing) releaseAsset(oldOutgoing);
        outgoingMap.set(family, effectivePrev); // kept alive with complementary coverage until dissolve finishes
      } else {
        outgoingMap.delete(family);
        if (oldOutgoing) releaseAsset(oldOutgoing);
        if (exactPrev) releaseAsset(exactPrev);
      }
      activeMap.set(family, next);
      dissolveTime.set(family, 0);
      syncAggregateTierMix();
      return true;
    },
    step(dt) {
      if (dissolveTime.size === 0) return;
      const delta = Math.max(0, dt);
      for (const [family, cur] of dissolveTime) {
        const nextT = Math.min(V2_TIER_DISSOLVE_S, cur + delta);
        if (nextT >= V2_TIER_DISSOLVE_S) {
          dissolveTime.delete(family);
          const out = outgoingMap.get(family);
          if (out) {
            outgoingMap.delete(family);
            releaseAsset(out);
          }
        } else {
          dissolveTime.set(family, nextT);
        }
      }
      syncAggregateTierMix();
    },
    portraitBust(family) {
      const exact = bustMap.get(family);
      if (exact) return exact;
      const activeAsset = activeMap.get(family);
      if (activeAsset?.bust) return activeAsset.bust;
      const standalone = standaloneBustAsset?.bust ?? (standaloneBustAsset ? standaloneBustAsset.geometry : null);
      if (standalone) return standalone;
      return bustMap.get('adult-male') ?? activeMap.get('adult-male')?.bust ?? null;
    },
    standalonePortraitBust() {
      return standaloneBustAsset?.bust ?? (standaloneBustAsset ? standaloneBustAsset.geometry : null);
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
      if (disposed) return;
      disposed = true;
      for (const stop of stops) stop();
      stops.length = 0;
      for (const a of activeMap.values()) releaseAsset(a);
      for (const a of outgoingMap.values()) releaseAsset(a);
      for (const a of pendingMap.values()) releaseAsset(a);
      for (const a of lod0Assets) a.dispose();
      standaloneBustAsset?.dispose();
      standaloneBustAsset = null;
      activeMap.clear();
      outgoingMap.clear();
      pendingMap.clear();
      dissolveTime.clear();
      refCounts.clear();
      lod0Assets.length = 0;
      bustMap.clear();
      for (const id of requestedAssetIds) assets.release(id);
      requestedAssetIds.clear();
    },
  };
}
