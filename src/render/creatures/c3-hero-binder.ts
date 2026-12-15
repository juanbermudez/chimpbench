// Wave 3 C3-E: Cohesive 4-family v2 chimpanzee hero binder unifying P1 GLBs (`adult-male`, `adult-female`,
// `juvenile`, `infant` LOD3/LOD0 + standalone `chimp/portrait-bust`), all 5/5 shared detail textures (KTX2 + WebP
// fallbacks with sRGB colorSpace discipline), MIT guard-hair/wet-coat/Specular AA lookdev reference evaluation,
// and zero-allocation AU26-calibrated ChimpFACS morph & row-texture updates (`GP-1`).
//
// Strictly read-only with respect to World.
import * as THREE from 'three';
import type * as T from 'three/webgpu';
import {
  CHIMP_FAMILIES, CHIMP_SHARED_TEXTURE_IDS, CHIMP_TEXTURE_ARRAYS, FAMILY_ID, PORTRAIT_BUST_ASSET_ID,
  PORTRAIT_BUST_MAX_VERTICES, V2_TIER_DISSOLVE_S, createHeroFamilyBinder, evaluateMultiPartMorphBankCPU,
  familyHeroAssetId, familyLod0AssetId, isPortraitBustValid, selectChimpFamily,
  type ChimpDetailTextures, type ChimpFamily, type HeroFamilyBinder, type HeroFamilyBinderOptions,
  type ResolvedHeroAsset,
} from './body-hero';
import {
  AU26_RIG_SCALE, AU26_SCULPT_MAX, FACS, FACE_DRIVE_SIZE, JAW_OPEN_MAX,
  createFACS, createFaceDrive, faceDriveFromPose, solveChimpFACS, writeFACS,
} from './face';
import { LOOKDEV, SPECULAR_AA_MOST } from './lookdev';
import { ROW, ROW_TEXELS } from './rig';
import type { ChimpV2Bindings } from '../webgpu/tsl-chimp';

export {
  AU26_RIG_SCALE, AU26_SCULPT_MAX, CHIMP_FAMILIES, CHIMP_SHARED_TEXTURE_IDS, CHIMP_TEXTURE_ARRAYS,
  JAW_OPEN_MAX, LOOKDEV, PORTRAIT_BUST_ASSET_ID, PORTRAIT_BUST_MAX_VERTICES, SPECULAR_AA_MOST,
  V2_TIER_DISSOLVE_S, familyHeroAssetId, familyLod0AssetId, selectChimpFamily,
};

/** Input layout for zero-allocation `evaluateC3LookdevAt(params, out)`. */
export const C3_LOOKDEV_IN = {
  wet: 0,
  nv: 1,
  ht: 2,
  coatR: 3,
  coatG: 4,
  coatB: 5,
  rough: 6,
  normalVar: 7,
  silWeight: 8,
} as const;
export const C3_LOOKDEV_IN_SIZE = 9;

/** Output layout for zero-allocation `evaluateC3LookdevAt(params, out)`. */
export const C3_LOOKDEV_OUT = {
  clumpAmt: 0,
  sheenAmt: 1,
  loftScale: 2,
  filmAlbedoScale: 3,
  beta: 4,
  wetFresnel: 5,
  broadLobe: 6,
  glintLobe: 7,
  sigmaR: 8,
  sigmaG: 9,
  sigmaB: 10,
  aaRough: 11,
} as const;
export const C3_LOOKDEV_OUT_SIZE = 12;

const SAFE_NORM_EPS2 = 1e-12;

/**
 * Zero-vector and non-finite safe 3D normalization in place on `buf[offset..offset+2]`, matching WGSL
 * `chimpSafeNorm` (`len2 > 1e-12`, else unit fallback `(fx, fy, fz)`). Zero heap allocations.
 */
export function safeNormalize3At(
  buf: Float32Array,
  offset: number,
  fallbackX = 0,
  fallbackY = 1,
  fallbackZ = 0,
): void {
  const x = buf[offset], y = buf[offset + 1], z = buf[offset + 2];
  const l2 = x * x + y * y + z * z;
  if (Number.isFinite(l2) && l2 > SAFE_NORM_EPS2) {
    const inv = 1 / Math.sqrt(l2);
    buf[offset] = x * inv;
    buf[offset + 1] = y * inv;
    buf[offset + 2] = z * inv;
  } else {
    buf[offset] = fallbackX;
    buf[offset + 1] = fallbackY;
    buf[offset + 2] = fallbackZ;
  }
}

/**
 * Zero-vector and non-finite safe 4D MikkTSpace tangent normalization in place on `buf[offset..offset+3]`.
 * Falls back to `(1, 0, 0, 1)` on zero/degenerate tangents and snaps handedness `w` to `-1` or `+1`. Zero allocations.
 */
export function safeNormalizeTangent4At(buf: Float32Array, offset: number): void {
  const x = buf[offset], y = buf[offset + 1], z = buf[offset + 2], w = buf[offset + 3];
  const l2 = x * x + y * y + z * z;
  if (Number.isFinite(l2) && l2 > SAFE_NORM_EPS2) {
    const inv = 1 / Math.sqrt(l2);
    buf[offset] = x * inv;
    buf[offset + 1] = y * inv;
    buf[offset + 2] = z * inv;
    buf[offset + 3] = Number.isFinite(w) && w < 0 ? -1 : 1;
  } else {
    buf[offset] = 1;
    buf[offset + 1] = 0;
    buf[offset + 2] = 0;
    buf[offset + 3] = 1;
  }
}

const GH = LOOKDEV.guardHair;
const AA = LOOKDEV.specularAA;

/**
 * Zero-allocation CPU reference evaluation combining MIT dark eumelanin guard-hair (`fibrePigment` + shifted cuticle
 * dual-lobe `guardHairSheen`), decoupled rain pelage transition (`wetPelageState`), and forward Geometric Specular AA
 * (`specularAARoughness`, `SPECULAR_AA_MOST`). All equations are inlined over the frozen `LOOKDEV` single source of
 * truth so zero float arguments cross module call boundaries (`GP-1`: exact 0 B per call in V8).
 */
export function evaluateC3LookdevAt(params: Float64Array, out: Float64Array): void {
  const wRaw = params[C3_LOOKDEV_IN.wet];
  const w = wRaw < 0 ? 0 : wRaw > 1 ? 1 : wRaw;
  const nvRaw = params[C3_LOOKDEV_IN.nv];
  const nv = nvRaw < 0 ? 0 : nvRaw > 1 ? 1 : nvRaw;
  const ht = params[C3_LOOKDEV_IN.ht];
  const coatR = params[C3_LOOKDEV_IN.coatR];
  const coatG = params[C3_LOOKDEV_IN.coatG];
  const coatB = params[C3_LOOKDEV_IN.coatB];
  const roughRaw = params[C3_LOOKDEV_IN.rough];
  const normalVar = params[C3_LOOKDEV_IN.normalVar];
  const silRaw = params[C3_LOOKDEV_IN.silWeight];

  // Decoupled wet pelage state (wetPelageState, 08_sea_otter_coat.glsl, MIT @gokayfem).
  const tClumpRaw = w / GH.clumpEnd;
  const tClump = tClumpRaw < 0 ? 0 : tClumpRaw > 1 ? 1 : tClumpRaw;
  const clumpAmt = tClump * tClump * (3 - 2 * tClump);
  const tSheenRaw = (w - GH.sheenStart) / (1 - GH.sheenStart);
  const tSheen = tSheenRaw < 0 ? 0 : tSheenRaw > 1 ? 1 : tSheenRaw;
  const sheenAmt = tSheen * tSheen * (3 - 2 * tSheen);
  const loftScale = 1 - GH.loftCompress * w;
  const filmAlbedoScale = 1 - GH.filmDarken * sheenAmt;
  const beta = GH.betaDry + (GH.betaWet - GH.betaDry) * sheenAmt;
  const wetFresnel = (GH.wetFresnelF0 + (1 - GH.wetFresnelF0) * Math.pow(1 - nv, GH.wetFresnelPow)) * sheenAmt;

  // Dual-lobe shifted cuticle sheen (guardHairSheen, 07_wild_boar_shoulder.glsl, MIT @gokayfem).
  const rCut = ht + GH.cuticleShift;
  const uBroad = rCut / (beta > 1e-3 ? beta : 1e-3);
  const uGlint = rCut / GH.secondaryGlint;
  const broadLobe = Math.exp(-0.5 * uBroad * uBroad);
  const glintLobe = Math.exp(-(uGlint * uGlint));

  // Chiang et al. 2016 eumelanin fibre pigment absorption (fibrePigment).
  const bt = beta < 0.05 ? 0.05 : beta > 1.0 ? 1.0 : beta;
  const b2 = bt * bt;
  const kPoly = 5.969 - 0.215 * bt + 2.532 * b2 - 10.73 * b2 * bt + 5.574 * b2 * b2;
  const invK = 1 / (kPoly > 0.1 ? kPoly : 0.1);
  const cr = coatR < 1e-4 ? 1e-4 : coatR > 0.999 ? 0.999 : coatR;
  const cg = coatG < 1e-4 ? 1e-4 : coatG > 0.999 ? 0.999 : coatG;
  const cb = coatB < 1e-4 ? 1e-4 : coatB > 0.999 ? 0.999 : coatB;
  const qr = Math.log(cr) * invK;
  const qg = Math.log(cg) * invK;
  const qb = Math.log(cb) * invK;

  // Forward Geometric Specular AA on alpha^4 (specularAARoughness, SPECULAR_AA_MOST = 0.18).
  const r = roughRaw < 0.04 ? 0.04 : roughRaw > 1.0 ? 1.0 : roughRaw;
  const alpha = r * r;
  const a4 = alpha * alpha;
  const sil = silRaw < 0 ? 0 : silRaw > 1 ? 1 : silRaw;
  const vRaw = AA.varianceScale * (normalVar > 0 ? normalVar : 0);
  const variance = (vRaw > 0.5 ? 0.5 : vRaw) * sil;
  const twoVar = 2 * variance;
  const aaRaw = Math.sqrt(Math.sqrt(a4 + (twoVar < AA.most ? twoVar : AA.most)));
  const aaRough = aaRaw < r ? r : aaRaw > 1.0 ? 1.0 : aaRaw;

  out[C3_LOOKDEV_OUT.clumpAmt] = clumpAmt;
  out[C3_LOOKDEV_OUT.sheenAmt] = sheenAmt;
  out[C3_LOOKDEV_OUT.loftScale] = loftScale;
  out[C3_LOOKDEV_OUT.filmAlbedoScale] = filmAlbedoScale;
  out[C3_LOOKDEV_OUT.beta] = beta;
  out[C3_LOOKDEV_OUT.wetFresnel] = wetFresnel;
  out[C3_LOOKDEV_OUT.broadLobe] = broadLobe;
  out[C3_LOOKDEV_OUT.glintLobe] = glintLobe;
  out[C3_LOOKDEV_OUT.sigmaR] = qr * qr;
  out[C3_LOOKDEV_OUT.sigmaG] = qg * qg;
  out[C3_LOOKDEV_OUT.sigmaB] = qb * qb;
  out[C3_LOOKDEV_OUT.aaRough] = aaRough;
}

export interface C3TextureColorSpaceReport {
  readonly ok: boolean;
  readonly readyCount: number;
  readonly problems: readonly string[];
}

export type C3HeroBinderOptions = HeroFamilyBinderOptions;

export interface C3HeroBinder {
  /** Underlying `HeroFamilyBinder` coordinating `ArtAssetManager` requests, dissolves, and ref-counted retirement. */
  readonly raw: HeroFamilyBinder;
  /** Shared 0..1 cross-fade uniform holder (`tsl-chimp.ts` `ChimpV2Bindings.tierMix`). */
  readonly tierMix: { value: number };
  /** Exact `AU26_jawDrop` rig-binding calibration scale (`JAW_OPEN_MAX / AU26_SCULPT_MAX = 0.335 / 0.70`). */
  readonly au26RigScale: number;
  /** Runtime 4-family selector (`infant` < 4, `juvenile` < 11, else `adult-female` / `adult-male`). */
  resolveFamily(age: number, sex: 'male' | 'female'): ChimpFamily;
  /** Requests one family's hero GLB, optional LOD0 bust, standalone `chimp/portrait-bust`, and 5/5 shared textures. */
  requestFamily(family: ChimpFamily): void;
  /** Resolves `(age, sex)` via `selectChimpFamily` and requests that family. */
  requestFor(age: number, sex: 'male' | 'female'): ChimpFamily;
  /** Requests all 4 families (`adult-male`, `adult-female`, `juvenile`, `infant`), standalone bust, and 5/5 textures. */
  requestAllFamilies(): void;
  /** Explicitly requests standalone `chimp/portrait-bust`. */
  requestPortraitBust(): void;
  active(family: ChimpFamily): ResolvedHeroAsset | null;
  outgoing(family: ChimpFamily): ResolvedHeroAsset | null;
  hasPending(family: ChimpFamily): boolean;
  familyMix(family: ChimpFamily): number;
  outgoingMix(family: ChimpFamily): number;
  promote(family: ChimpFamily, busy: boolean): boolean;
  /** Promotes every family with a pending asset when `!busy`, returning the count promoted. */
  promoteAll(busy: boolean): number;
  /** Advances dissolve timers and retires finished outgoing assets. Zero allocations. */
  step(dt: number): void;
  textures(): ChimpDetailTextures;
  /** Verifies resident P1 detail texture color spaces (`SRGBColorSpace` on albedo, `NoColorSpace` on all linear maps). */
  verifyTextureColorSpaces(): C3TextureColorSpaceReport;
  /**
   * Dedicated `<6,000`-vertex portrait bust for `family`, falling back to standalone `chimp/portrait-bust` or null.
   * Direct callers mutating a cached bust's attributes in place must set `attr.needsUpdate = true` (bumping
   * `.version`) so the attribute stamp invalidates; the paired `createGpuPortrait` path additionally rescans on draw.
   */
  portraitBust(family: ChimpFamily): THREE.BufferGeometry | null;
  /** Resolves `(age, sex)` and returns its dedicated `<6,000`-vertex portrait bust (or null). */
  portraitBustFor(age: number, sex: 'male' | 'female'): THREE.BufferGeometry | null;
  standalonePortraitBust(): THREE.BufferGeometry | null;
  setPortraitBust(family: ChimpFamily, bust: THREE.BufferGeometry | null): boolean;
  /**
   * Returns a pre-allocated, zero-allocation `ChimpV2Bindings` view for `family` (detail texture arrays + diffusion
   * LUT + multi-part morph bank + tangent/part flags + `tierMix`), or `undefined` when procedural / not yet ready.
   */
  v2Bindings(family: ChimpFamily): ChimpV2Bindings | undefined;
  /**
   * Returns a pre-allocated, bust-safe `ChimpV2Bindings` view (0 morph loads, `hasSwellMorph = false`, `hasTangent`
   * and `hasPart` derived from `bustGeometry`, preserving all 5/5 shared textures when `bustGeometry` has `uv`).
   */
  bustBindings(family: ChimpFamily, bustGeometry?: T.BufferGeometry | null): ChimpV2Bindings | undefined;
  /** Zero-allocation FACS solve + F0..F6 row write from a caller-owned `FACE_DRIVE_SIZE` buffer. */
  writeFaceFromDrive(drive: Float32Array, rowData: Float32Array, slot: number, outFacs?: Float32Array): void;
  /** Zero-allocation FACS solve + F0..F6 row write from pose channels (`rig.ts PI`) + optional extra drive channels. */
  writeFaceFromPose(poseValues: Float32Array, rowData: Float32Array, slot: number, extraDrive?: Float32Array): void;
  /** Zero-allocation calibrated `AU26_jawDrop` weight evaluation (`0.335 rad` clip jaw-open parity). */
  writeAU26WeightAt(facsWeights: Float32Array, outWeights: Float32Array, outIndex: number, family: ChimpFamily): void;
  /**
   * Zero-allocation multi-part CPU morph evaluation for `family`'s active `V2MorphBank`, reading `P2.y` directly
   * from `rowData` at `(slot * ROW_TEXELS + ROW.P2) * 4 + 1`. Returns false when no morph bank is active.
   */
  evaluateFamilyMorphs(
    family: ChimpFamily,
    facsWeights: Float32Array,
    rowData: Float32Array,
    slot: number,
    basePos: Float32Array,
    baseNrm: Float32Array,
    outPos: Float32Array,
    outNrm: Float32Array,
  ): boolean;
  /** Zero-allocation MIT guard-hair + wet-coat + forward SpecAA reference evaluation. */
  evaluateLookdevAt(params: Float64Array, out: Float64Array): void;
  dispose(): void;
}

type MutableV2Bindings = {
  albedo: T.DataArrayTexture | T.CompressedArrayTexture | null;
  normal: T.DataArrayTexture | T.CompressedArrayTexture | null;
  material: T.DataArrayTexture | T.CompressedArrayTexture | null;
  flow: T.DataArrayTexture | T.CompressedArrayTexture | null;
  diffusion: T.DataTexture | T.Texture | null;
  morphPos: T.DataArrayTexture | null;
  morphNrm: T.DataArrayTexture | null;
  morphMeta: T.DataTexture | null;
  hasSwellMorph: boolean;
  hasTangent: boolean;
  hasPart: boolean;
  morphCount: number;
  au26MorphLayer: number;
  tongueMorphLayer: number;
  au26Scale: number;
  tierMix: { value: number };
};

function makeMutableBindings(tierMix: { value: number }): MutableV2Bindings {
  return {
    albedo: null,
    normal: null,
    material: null,
    flow: null,
    diffusion: null,
    morphPos: null,
    morphNrm: null,
    morphMeta: null,
    hasSwellMorph: false,
    hasTangent: false,
    hasPart: false,
    morphCount: 0,
    au26MorphLayer: -1,
    tongueMorphLayer: -1,
    au26Scale: AU26_RIG_SCALE,
    tierMix,
  };
}

/**
 * Creates a cohesive Wave 3 C3-E 4-family hero binder connecting P1 GLBs, 5/5 shared textures (KTX2 + WebP sRGB),
 * `body-hero.ts`, `face.ts`, `lookdev.ts`, and `tsl-chimp.ts` with zero steady-state heap allocations.
 */
export function createC3HeroBinder(options: C3HeroBinderOptions): C3HeroBinder {
  const raw = createHeroFamilyBinder(options);
  const { tierMix } = raw;

  // Pre-allocated per-family binding views & hot-loop typed arrays (zero per-frame allocations).
  const familyBindings: Record<ChimpFamily, MutableV2Bindings> = {
    'adult-male': makeMutableBindings(tierMix),
    'adult-female': makeMutableBindings(tierMix),
    juvenile: makeMutableBindings(tierMix),
    infant: makeMutableBindings(tierMix),
  };
  const bustBindingSlot: MutableV2Bindings = makeMutableBindings(tierMix);
  const driveScratch = createFaceDrive();
  const facsScratch = createFACS();
  const bustStamps = new WeakMap<THREE.BufferGeometry, { refs: (object | null)[]; vers: Int32Array }>();
  const familyAu26Scale = new Float64Array(CHIMP_FAMILIES.length).fill(AU26_RIG_SCALE);
  let morphScratch = new Float32Array(32);

  const BUST_STAMP_ATTRS = [
    'position', 'normal', 'aSkinIndex', 'aSkinWeight', 'aRegA', 'aRegB', 'aRegC', 'uv', 'aPart', 'tangent',
  ] as const;

  function bustStampMatches(b: THREE.BufferGeometry): boolean {
    const stamp = bustStamps.get(b);
    if (!stamp) return false;
    const idx = b.getIndex();
    if ((idx ?? null) !== stamp.refs[BUST_STAMP_ATTRS.length] || (idx ? idx.version : -1) !== stamp.vers[BUST_STAMP_ATTRS.length]) {
      return false;
    }
    for (let i = 0; i < BUST_STAMP_ATTRS.length; i++) {
      const a = b.getAttribute(BUST_STAMP_ATTRS[i]) as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
      const v = !a ? -1 : (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute
        ? (a as THREE.InterleavedBufferAttribute).data.version
        : (a as THREE.BufferAttribute).version;
      if ((a ?? null) !== stamp.refs[i] || v !== stamp.vers[i]) return false;
    }
    return true;
  }

  function recordBustStamp(b: THREE.BufferGeometry): void {
    let stamp = bustStamps.get(b);
    if (!stamp) {
      stamp = { refs: new Array(BUST_STAMP_ATTRS.length + 1), vers: new Int32Array(BUST_STAMP_ATTRS.length + 1) };
      bustStamps.set(b, stamp);
    }
    for (let i = 0; i < BUST_STAMP_ATTRS.length; i++) {
      const a = b.getAttribute(BUST_STAMP_ATTRS[i]) as THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined;
      stamp.refs[i] = a ?? null;
      stamp.vers[i] = !a ? -1 : (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute
        ? (a as THREE.InterleavedBufferAttribute).data.version
        : (a as THREE.BufferAttribute).version;
    }
    const idx = b.getIndex();
    stamp.refs[BUST_STAMP_ATTRS.length] = idx ?? null;
    stamp.vers[BUST_STAMP_ATTRS.length] = idx ? idx.version : -1;
  }

  function syncFamilyAu26Scale(family: ChimpFamily): void {
    const active = raw.active(family);
    familyAu26Scale[FAMILY_ID[family]] = active?.kind === 'v2' && active.morphs
      ? active.morphs.binding.au26Scale
      : AU26_RIG_SCALE;
  }

  function v2Bindings(family: ChimpFamily): ChimpV2Bindings | undefined {
    const active = raw.active(family);
    const tex = raw.textures();
    const isV2 = active?.kind === 'v2';
    const hasUv = !!(active?.geometry.getAttribute('uv'));
    const hasMaps = hasUv && tex.readyCount > 0;
    const morphs = isV2 ? active.morphs : null;
    if (!hasMaps && !morphs) return undefined;

    const slot = familyBindings[family];
    slot.albedo = hasMaps ? (tex.albedo as T.DataArrayTexture | T.CompressedArrayTexture | null) : null;
    slot.normal = hasMaps ? (tex.normal as T.DataArrayTexture | T.CompressedArrayTexture | null) : null;
    slot.material = hasMaps ? (tex.material as T.DataArrayTexture | T.CompressedArrayTexture | null) : null;
    slot.flow = hasMaps ? (tex.flow as T.DataArrayTexture | T.CompressedArrayTexture | null) : null;
    slot.diffusion = hasMaps ? (tex.diffusion as T.DataTexture | T.Texture | null) : null;

    if (morphs) {
      slot.morphPos = morphs.posTexture as unknown as T.DataArrayTexture;
      slot.morphNrm = morphs.nrmTexture as unknown as T.DataArrayTexture;
      slot.morphMeta = morphs.metaTexture as unknown as T.DataTexture;
      slot.hasSwellMorph = morphs.hasSwellMorph;
      slot.morphCount = morphs.targetCount;
      slot.au26MorphLayer = morphs.binding.au26Index;
      slot.au26Scale = morphs.binding.au26Scale;
      slot.tongueMorphLayer = -1;
    } else {
      slot.morphPos = null;
      slot.morphNrm = null;
      slot.morphMeta = null;
      slot.hasSwellMorph = false;
      slot.morphCount = 0;
      slot.au26MorphLayer = -1;
      slot.tongueMorphLayer = -1;
      slot.au26Scale = AU26_RIG_SCALE;
    }

    slot.hasTangent = hasMaps && !!(active?.geometry.getAttribute('tangent'));
    slot.hasPart = hasMaps && !!(active?.geometry.getAttribute('aPart'));
    return slot;
  }

  function bustBindings(family: ChimpFamily, bustGeometry?: T.BufferGeometry | null): ChimpV2Bindings | undefined {
    const bust = bustGeometry ?? (raw.portraitBust(family) as unknown as T.BufferGeometry | null);
    if (!bust || !bust.getAttribute('uv')) return undefined;
    const tex = raw.textures();
    if (tex.readyCount === 0) return undefined;
    bustBindingSlot.albedo = tex.albedo as T.DataArrayTexture | T.CompressedArrayTexture | null;
    bustBindingSlot.normal = tex.normal as T.DataArrayTexture | T.CompressedArrayTexture | null;
    bustBindingSlot.material = tex.material as T.DataArrayTexture | T.CompressedArrayTexture | null;
    bustBindingSlot.flow = tex.flow as T.DataArrayTexture | T.CompressedArrayTexture | null;
    bustBindingSlot.diffusion = tex.diffusion as T.DataTexture | T.Texture | null;
    bustBindingSlot.morphPos = null;
    bustBindingSlot.morphNrm = null;
    bustBindingSlot.morphMeta = null;
    bustBindingSlot.hasSwellMorph = false;
    bustBindingSlot.hasTangent = !!bust.getAttribute('tangent');
    bustBindingSlot.hasPart = !!bust.getAttribute('aPart');
    bustBindingSlot.morphCount = 0;
    bustBindingSlot.au26MorphLayer = -1;
    bustBindingSlot.tongueMorphLayer = -1;
    bustBindingSlot.au26Scale = AU26_RIG_SCALE;
    return bustBindingSlot;
  }

  return {
    raw,
    tierMix,
    au26RigScale: raw.au26RigScale,
    resolveFamily: selectChimpFamily,
    requestFamily(family) { raw.requestFamily(family); },
    requestFor(age, sex) {
      const fam = selectChimpFamily(age, sex);
      raw.requestFamily(fam);
      return fam;
    },
    requestAllFamilies() {
      raw.requestPortraitBust();
      for (let i = 0; i < CHIMP_FAMILIES.length; i++) raw.requestFamily(CHIMP_FAMILIES[i]);
    },
    requestPortraitBust() { raw.requestPortraitBust(); },
    active(family) { return raw.active(family); },
    outgoing(family) { return raw.outgoing(family); },
    hasPending(family) { return raw.hasPending(family); },
    familyMix(family) { return raw.familyMix(family); },
    outgoingMix(family) { return raw.outgoingMix(family); },
    promote(family, busy) {
      const ok = raw.promote(family, busy);
      if (ok) syncFamilyAu26Scale(family);
      return ok;
    },
    promoteAll(busy) {
      if (busy) return 0;
      let count = 0;
      for (let i = 0; i < CHIMP_FAMILIES.length; i++) {
        const fam = CHIMP_FAMILIES[i];
        if (raw.promote(fam, false)) {
          syncFamilyAu26Scale(fam);
          count++;
        }
      }
      return count;
    },
    step(dt) { raw.step(dt); },
    textures() { return raw.textures(); },
    verifyTextureColorSpaces() {
      const tex = raw.textures();
      const problems: string[] = [];
      if (tex.albedo && tex.albedo.colorSpace !== THREE.SRGBColorSpace) {
        problems.push(`chimp-albedo colorSpace is ${String(tex.albedo.colorSpace)}, expected ${THREE.SRGBColorSpace}`);
      }
      if (tex.normal && tex.normal.colorSpace !== THREE.NoColorSpace) {
        problems.push(`chimp-normal colorSpace is ${String(tex.normal.colorSpace)}, expected linear (NoColorSpace)`);
      }
      if (tex.material && tex.material.colorSpace !== THREE.NoColorSpace) {
        problems.push(`chimp-material colorSpace is ${String(tex.material.colorSpace)}, expected linear (NoColorSpace)`);
      }
      if (tex.flow && tex.flow.colorSpace !== THREE.NoColorSpace) {
        problems.push(`chimp-flow colorSpace is ${String(tex.flow.colorSpace)}, expected linear (NoColorSpace)`);
      }
      if (tex.diffusion && tex.diffusion.colorSpace !== THREE.NoColorSpace) {
        problems.push(`chimp/shared/diffusion colorSpace is ${String(tex.diffusion.colorSpace)}, expected linear (NoColorSpace)`);
      }
      return { ok: problems.length === 0, readyCount: tex.readyCount, problems };
    },
    portraitBust(family) {
      const b = raw.portraitBust(family);
      if (!b) return null;
      const pos = b.getAttribute('position');
      if (!pos || pos.count <= 0 || pos.count >= PORTRAIT_BUST_MAX_VERTICES) return null;
      if (!bustStampMatches(b)) {
        if (!isPortraitBustValid(b)) {
          bustStamps.delete(b);
          return null;
        }
        recordBustStamp(b);
      }
      return b;
    },
    portraitBustFor(age, sex) {
      return this.portraitBust(selectChimpFamily(age, sex));
    },
    standalonePortraitBust() { return raw.standalonePortraitBust(); },
    setPortraitBust(family, bust) { return raw.setPortraitBust(family, bust); },
    v2Bindings,
    bustBindings,
    writeFaceFromDrive(drive, rowData, slot, outFacs) {
      const dst = outFacs ?? facsScratch;
      solveChimpFACS(drive, dst);
      writeFACS(rowData, slot, dst);
    },
    writeFaceFromPose(poseValues, rowData, slot, extraDrive) {
      if (extraDrive) {
        for (let i = 0; i < FACE_DRIVE_SIZE; i++) driveScratch[i] = extraDrive[i];
      } else {
        driveScratch.fill(0);
      }
      faceDriveFromPose(poseValues, driveScratch);
      solveChimpFACS(driveScratch, facsScratch);
      writeFACS(rowData, slot, facsScratch);
    },
    writeAU26WeightAt(facsWeights, outWeights, outIndex, family) {
      const scale = familyAu26Scale[FAMILY_ID[family]];
      const w = facsWeights[FACS.jawDrop];
      const cw = w > 0 ? (w < 1 ? w : 1) : 0;
      const scaled = cw * scale;
      outWeights[outIndex] = scaled > 0 ? (scaled < 1 ? scaled : 1) : 0;
    },
    evaluateFamilyMorphs(family, facsWeights, rowData, slot, basePos, baseNrm, outPos, outNrm) {
      const active = raw.active(family);
      if (!active || active.kind !== 'v2' || !active.morphs) return false;
      const bank = active.morphs;
      if (morphScratch.length < bank.maxLayers) morphScratch = new Float32Array(bank.maxLayers);
      const p2yIndex = (slot * ROW_TEXELS + ROW.P2) * 4 + 1;
      evaluateMultiPartMorphBankCPU(bank, facsWeights, rowData, p2yIndex, basePos, baseNrm, morphScratch, outPos, outNrm);
      return true;
    },
    evaluateLookdevAt: evaluateC3LookdevAt,
    dispose() { raw.dispose(); },
  };
}
