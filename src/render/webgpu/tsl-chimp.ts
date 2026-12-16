// Chimpanzee materials of the WebGPU scene: the look of creatures/material.ts (the WebGL2 body) in WGSL, lit through
// the environment's LightBridge instead of three's light list, upgraded for Wave C3 with:
//   - MIT dark eumelanin guard-hair Marschner/Chiang shading (`fibrePigment` + dual-lobe shifted cuticle sheen)
//   - Decoupled rain clumping / grazing clearcoat wet-pelage transition (16% loft compression, 1 - 0.63*film darkening)
//   - Forward screen-space derivative Geometric Specular AA (`SPECULAR_AA_MOST = 0.18` on alpha^4, 0 samplers)
//   - Optional v2 4-family detail texture arrays (<= 4 chimp samplers, <= 6 total) & load-only ChimpFACS morph banks
//     (with AU26_RIG_SCALE = 0.335 / 0.70 rig-binding calibration)
//
// Third-party shader equations adapted under the MIT License from @gokayfem:
//   - gokayfem/shader-skills (specular_aa.wgsl — Toksvig 2005; Kaplanyan et al. 2016)
//   - gokayfem/glsl-studies (07_wild_boar_shoulder.glsl, 08_sea_otter_coat.glsl — Chiang et al. 2016; Marschner et al. 2003)
// Copyright (c) 2026 gokayfem (MIT).
//
// One body, four kinds of pass:
//   body    LOD 0 to 3 and the portrait instance. Skinned from the row texture, then shaded by two native functions
//           (the surface, then its light) with the bridge's samples taken between them.
//   shell   the same shading on the coat's halo layers, with the strand tips cut by a dither.
//   shadow  position only, for the caster proxy.
//   x-ray   fill and outline of the animals the canopy hides.
//
// Limits that shape this file (WebGPU defaults, which is all the device is asked for):
//   8 vertex buffers   a body has seven per-vertex attributes, so they are packed into one buffer when a mesh is
//                      bound (packBody). With the per-instance ones a draw then uses three or four.
//   16 varyings        the per-animal parameter texels are read again in the fragment stage, by slot, instead of
//                      being passed down, and small values ride in the w of the vectors that are passed.
//   6 samplers         the row, morph and diffusion textures are read with textureLoad and need none; v2 detail
//                      arrays use at most 4 samplers (<= 5 total under stub bridge, <= 4 under real bridge).
//
// The two shading functions share a module-scope record (chimp) the way the GLSL shared its globals. The second takes
// the first one's result as an argument, so it can only be emitted after it.
import * as T from 'three/webgpu';
import {
  Fn, attribute, cameraPosition, cameraProjectionMatrix, cameraViewMatrix, float, int, mix, mrt, normalGeometry, normalLocal, positionGeometry,
  positionWorld, reference, screenCoordinate, smoothstep, step, texture, varyingProperty, vec2, vec3, vec4, vertexIndex, wgsl, wgslFn,
} from 'three/tsl';
import { EAR, EYE } from '../creatures/body';
import { MORPH_META_MAX_PARTS } from '../creatures/body-hero';
import { AU26_RIG_SCALE, FACS, MORPH_BIND_OP, MORPH_WEIGHT_EPS } from '../creatures/face';
import { lookdevWGSL } from '../creatures/lookdev';
import { BODY_STATE, EYE_FRONT, EYE_RIM, FINGERTIP, PALM, SHOULDER } from '../creatures/material';
import { ARM_ABDUCT, B, ROW } from '../creatures/rig';
import type { LightBridge } from './env-bridge-stub';
import { PARTIAL_COVER } from './traa';
import { REACTIVE, frameSeed, sceneOutputs } from './webgpu-post';

type Holder<V> = { value: V };
/** The creature layer's look values, written once a frame (creatures.ts setChimpLight) and read here where they live. */
export interface ChimpLook {
  uWet: Holder<number>; uFill: Holder<T.Color>; uRim: Holder<T.Color>; uExposure: Holder<number>; uSkyBounce: Holder<number>;
}
/** The creature layer's x-ray state. */
export interface XrayLook {
  uOpacity: Holder<number>; uViewport: Holder<T.Vector2>; uBias: Holder<number>; uLine: Holder<T.Color>; uFillK: Holder<number>;
  uLens: Holder<T.Vector4>; uLensAspect: Holder<number>;
}
/**
 * Optional Wave C3 v2 4-family texture & ChimpFACS morph bindings. All fields are optional: when omitted, the shader
 * adds 0 samplers and preserves exact Wave 1 resource counts while still running the MIT guard-hair, wet-coat, and
 * forward Specular AA upgrades.
 */
export interface ChimpV2Bindings {
  /** Shared P1 surface texture arrays (1 sampler each when bound; <= 4 samplers total). */
  albedo?: T.DataArrayTexture | T.CompressedArrayTexture | null;
  normal?: T.DataArrayTexture | T.CompressedArrayTexture | null;
  material?: T.DataArrayTexture | T.CompressedArrayTexture | null;
  flow?: T.DataArrayTexture | T.CompressedArrayTexture | null;
  /** Pre-integrated 128x64 skin diffusion LUT (read via textureLoad -> 0 samplers). */
  diffusion?: T.DataTexture | T.Texture | null;
  /** Load-only 128-wide morph delta array textures (read via textureLoad -> 0 samplers). */
  morphPos?: T.DataArrayTexture | null;
  morphNrm?: T.DataArrayTexture | null;
  /**
   * Load-only 5-row RGBA32F morph part & opcode metadata texture from `V2MorphBank.metaTexture` (0 samplers):
   * row 0 = 4 part descriptors `(vStart, vCount, texelOffset, layerCount)`;
   * rows 1..4 = per-layer `(op, channel, scale, 0)`.
   */
  morphMeta?: T.DataTexture | null;
  /** True when the bound morph bank drives female swelling (`SWELL_MID`/`SWELL_PEAK`), avoiding double displacement. */
  hasSwellMorph?: boolean;
  /** True when the bound mesh carries MikkTSpace `tangent` (vec4) attributes (LOD3). */
  hasTangent?: boolean;
  /** True when the bound mesh carries `aPart` surface-ID attributes (`0..9`) for surface-based array layer selection. */
  hasPart?: boolean;
  /** Fallback single-part morph target count when `morphMeta` is omitted. */
  morphCount?: number;
  /** Fallback sculpted `AU26_jawDrop` layer index (-1 if jaw is bone-only) when `morphMeta` is omitted. */
  au26MorphLayer?: number;
  /** Fallback `AU19_tongueProtrude` layer index (-1 if absent) when `morphMeta` is omitted. */
  tongueMorphLayer?: number;
  /** Fallback `AU26` rig-binding scale (`JAW_OPEN_MAX / sculptMaxRad`) when `morphMeta` is omitted. */
  au26Scale?: number;
  /** 0..1 cross-fade uniform for seamless v2 tier promotion (0.25 s dissolve, zero shader recompiles). */
  tierMix?: Holder<number>;
}
export interface ChimpMaterials {
  readonly body: T.NodeMaterial;
  readonly shell: T.NodeMaterial;
  readonly shadow: T.NodeMaterial;
  readonly xrayFill: T.NodeMaterial;
  readonly xrayLine: T.NodeMaterial;
  dispose(): void;
}

const f = (x: number) => x.toFixed(5); // a number as a WGSL float literal
const v3 = (v: readonly number[]) => `vec3f(${v.map(f).join(', ')})`;
const EYE_A = EYE.r + EYE_RIM[0], RIM_W = EYE_RIM[1] - EYE_RIM[0];
/** Single-source lookdev constants emitted from creatures/lookdev.ts. */
const LOOKDEV_CONSTS = wgsl(lookdevWGSL());

// ---------------------------------------------------------------------------------------------------------------
// Shared WGSL.

// Value noise of the bind position, zero-vector-safe normalization helpers, and a unit vector across a normal.
const NOISE = wgsl(/* wgsl */`
fn chimpSafeNorm(v: vec3f, fallback: vec3f) -> vec3f {
  let len2 = dot(v, v);
  if (len2 > 1.0e-12 && len2 < 1.0e30) { return v * inverseSqrt(len2); }
  return fallback;
}
fn chimpSafeNorm2(v: vec2f, fallback: vec2f) -> vec2f {
  let len2 = dot(v, v);
  if (len2 > 1.0e-12 && len2 < 1.0e30) { return v * inverseSqrt(len2); }
  return fallback;
}
fn chimpHash(q: vec3f) -> f32 {
  var p = fract(q * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
fn chimpNoise(x: vec3f) -> f32 {
  let i = floor(x);
  var w = fract(x);
  w = w * w * (3.0 - 2.0 * w);
  return mix(mix(mix(chimpHash(i), chimpHash(i + vec3f(1.0, 0.0, 0.0)), w.x), mix(chimpHash(i + vec3f(0.0, 1.0, 0.0)), chimpHash(i + vec3f(1.0, 1.0, 0.0)), w.x), w.y),
             mix(mix(chimpHash(i + vec3f(0.0, 0.0, 1.0)), chimpHash(i + vec3f(1.0, 0.0, 1.0)), w.x), mix(chimpHash(i + vec3f(0.0, 1.0, 1.0)), chimpHash(i + vec3f(1.0, 1.0, 1.0)), w.x), w.y), w.z);
}
fn chimpPerp(n: vec3f) -> vec3f {
  let nu = chimpSafeNorm(n, vec3f(0.0, 1.0, 0.0));
  let a = abs(nu);
  var basis = vec3f(0.0, 0.0, 1.0);
  if (a.x <= min(a.y, a.z)) { basis = vec3f(1.0, 0.0, 0.0); } else if (a.y < a.z) { basis = vec3f(0.0, 1.0, 0.0); }
  return chimpSafeNorm(cross(nu, basis), vec3f(1.0, 0.0, 0.0));
}
`);

const safeUnit3 = wgslFn(/* wgsl */`
fn chimpSafeUnit3(v: vec3f, fallback: vec3f) -> vec3f {
  return chimpSafeNorm(v, fallback);
}`, [NOISE]);

// One bone of one animal: four texels of its row.
const BONE = wgsl(/* wgsl */`
fn chimpBone(rows: texture_2d<f32>, slot: i32, index: f32) -> mat4x4f {
  let x = i32(index + 0.5) * 4;
  return mat4x4f(textureLoad(rows, vec2i(x, slot), 0), textureLoad(rows, vec2i(x + 1, slot), 0), textureLoad(rows, vec2i(x + 2, slot), 0), textureLoad(rows, vec2i(x + 3, slot), 0));
}
`);

// ChimpFACS row access (F0..F6, 28 weights in rig.ts FACS_NAMES order) and derived correctives (PLAN-FABLE §1.2).
// Uses load-only textureLoad (0 samplers). Full-range sculpted AU26_jawDrop targets carry their exact per-bank
// scale in morphMeta (defaulting to round-tripping IEEE-754 AU26_RIG_SCALE = 0.335 / 0.70).
const FACS_WGSL = wgsl(/* wgsl */`
const CHIMP_AU26_RIG_SCALE: f32 = ${AU26_RIG_SCALE};
const CHIMP_MORPH_EPS: f32 = ${MORPH_WEIGHT_EPS};

fn chimpFacsTexel(rows: texture_2d<f32>, slot: i32, grp: i32) -> vec4f {
  let fBase: i32 = ${ROW.F0};
  return textureLoad(rows, vec2i(fBase + grp, slot), 0);
}

fn chimpFacsWeight(rows: texture_2d<f32>, slot: i32, idx: i32) -> f32 {
  if (idx < 0 || idx >= 28) { return 0.0; }
  let t4 = chimpFacsTexel(rows, slot, idx >> 2u);
  let comp = idx & 3;
  if (comp == 0) { return clamp(t4.x, 0.0, 1.0); }
  if (comp == 1) { return clamp(t4.y, 0.0, 1.0); }
  if (comp == 2) { return clamp(t4.z, 0.0, 1.0); }
  return clamp(t4.w, 0.0, 1.0);
}

fn chimpFacsCorrectives(rows: texture_2d<f32>, slot: i32) -> vec3f {
  let w6 = chimpFacsWeight(rows, slot, ${FACS.cornerPullL});
  let w7 = chimpFacsWeight(rows, slot, ${FACS.cornerPullR});
  let w11 = chimpFacsWeight(rows, slot, ${FACS.lipFunnel});
  let w13 = chimpFacsWeight(rows, slot, ${FACS.lipsPart});
  let w14 = chimpFacsWeight(rows, slot, ${FACS.mouthStretch});
  let w22 = chimpFacsWeight(rows, slot, ${FACS.jawDrop});
  let cSeal = w22 * (1.0 - clamp(w13 + w14, 0.0, 1.0));
  let cFunnel = w11 * clamp(w22 + w14, 0.0, 1.0);
  let cScream = 0.5 * (w6 + w7) * w14;
  return vec3f(cSeal, cFunnel, cScream);
}

fn chimpAU26Weight(rows: texture_2d<f32>, slot: i32, scale: f32) -> f32 {
  return clamp(chimpFacsWeight(rows, slot, ${FACS.jawDrop}) * scale, 0.0, 1.0);
}

fn chimpMorphOpWeight(rows: texture_2d<f32>, slot: i32, op: i32, ch: i32, scale: f32, corrs: vec3f, p2y: f32) -> f32 {
  if (op == ${MORPH_BIND_OP.facs}) { return chimpFacsWeight(rows, slot, ch); }
  if (op == ${MORPH_BIND_OP.au26}) { return chimpAU26Weight(rows, slot, scale); }
  if (op == ${MORPH_BIND_OP.corrSeal}) { return corrs.x; }
  if (op == ${MORPH_BIND_OP.corrFunnel}) { return corrs.y; }
  if (op == ${MORPH_BIND_OP.corrScream}) { return corrs.z; }
  if (op == ${MORPH_BIND_OP.swellMid}) {
    let s = clamp(p2y, 0.0, 1.0);
    return select(2.0 - 2.0 * s, 2.0 * s, s <= 0.5);
  }
  if (op == ${MORPH_BIND_OP.swellPeak}) {
    let s = clamp(p2y, 0.0, 1.0);
    return select(2.0 * s - 1.0, 0.0, s <= 0.5);
  }
  return 0.0;
}
`);

// Multi-part vertex-stage ChimpFACS morph target evaluation from load-only 128-wide delta array textures + 5-row
// metadata table (0 samplers). Each part owns a disjoint [vertexStart, vertexStart + vertexCount) range so body
// vertex 0 never indexes face deltas and oral AU19 + female SWELL_MID/SWELL_PEAK evaluate cleanly alongside face.
const MORPH_STATE = wgsl(/* wgsl */`
var<private> chimpMorphNrm: vec3f;
`, [FACS_WGSL, NOISE]);

const morphVertex = wgslFn(/* wgsl */`
fn chimpApplyMorph(rows: texture_2d<f32>, morphPosTex: texture_2d_array<f32>, morphNrmTex: texture_2d_array<f32>,
    morphMeta: texture_2d<f32>, slotF: f32, vid: u32, pBase: vec3f, nBase: vec3f, p2y: f32) -> vec3f {
  let slot = i32(slotF + 0.5);
  let ivid = i32(vid);
  var partIdx: i32 = -1;
  var localV: i32 = 0;
  var texOff: i32 = 0;
  var layerCnt: i32 = 0;
  for (var p: i32 = 0; p < ${MORPH_META_MAX_PARTS}; p = p + 1) {
    let hdr = textureLoad(morphMeta, vec2i(p, 0), 0);
    let vStart = i32(hdr.x + 0.5);
    let vCount = i32(hdr.y + 0.5);
    if (vCount > 0 && ivid >= vStart && ivid < vStart + vCount) {
      partIdx = p;
      localV = ivid - vStart;
      texOff = i32(hdr.z + 0.5);
      layerCnt = i32(hdr.w + 0.5);
      break;
    }
  }
  let safeBaseN = chimpSafeNorm(nBase, vec3f(0.0, 1.0, 0.0));
  if (partIdx < 0 || layerCnt <= 0) {
    chimpMorphNrm = safeBaseN;
    return pBase;
  }
  let corrs = chimpFacsCorrectives(rows, slot);
  let tid = texOff + localV;
  let xy = vec2i(tid & 127, tid >> 7u);
  let dims = textureDimensions(morphPosTex, 0);
  var dpAcc = vec3f(0.0);
  var dnAcc = vec3f(0.0);
  if (xy.y >= 0 && xy.y < i32(dims.y)) {
    for (var k: i32 = 0; k < layerCnt; k = k + 1) {
      let mOp = textureLoad(morphMeta, vec2i(k, partIdx + 1), 0);
      let wt = chimpMorphOpWeight(rows, slot, i32(mOp.x + 0.5), i32(mOp.y + 0.5), mOp.z, corrs, p2y);
      if (wt > CHIMP_MORPH_EPS) {
        dpAcc += textureLoad(morphPosTex, xy, k, 0).xyz * wt;
        dnAcc += textureLoad(morphNrmTex, xy, k, 0).xyz * wt;
      }
    }
  }
  chimpMorphNrm = chimpSafeNorm(safeBaseN + dnAcc, safeBaseN);
  return pBase + dpAcc;
}`, [MORPH_STATE]);

const readMorphNormal = wgslFn(/* wgsl */`
fn chimpReadMorphNrm(posOrder: vec3f) -> vec3f {
  let keep = posOrder.x * 0.0;
  return chimpMorphNrm + vec3f(keep);
}`, [MORPH_STATE]);

const morphPositionOnly = wgslFn(/* wgsl */`
fn chimpApplyMorphPos(rows: texture_2d<f32>, morphPosTex: texture_2d_array<f32>, morphMeta: texture_2d<f32>,
    slotF: f32, vid: u32, pBase: vec3f, p2y: f32) -> vec3f {
  let slot = i32(slotF + 0.5);
  let ivid = i32(vid);
  var partIdx: i32 = -1;
  var localV: i32 = 0;
  var texOff: i32 = 0;
  var layerCnt: i32 = 0;
  for (var p: i32 = 0; p < ${MORPH_META_MAX_PARTS}; p = p + 1) {
    let hdr = textureLoad(morphMeta, vec2i(p, 0), 0);
    let vStart = i32(hdr.x + 0.5);
    let vCount = i32(hdr.y + 0.5);
    if (vCount > 0 && ivid >= vStart && ivid < vStart + vCount) {
      partIdx = p;
      localV = ivid - vStart;
      texOff = i32(hdr.z + 0.5);
      layerCnt = i32(hdr.w + 0.5);
      break;
    }
  }
  if (partIdx < 0 || layerCnt <= 0) { return pBase; }
  let corrs = chimpFacsCorrectives(rows, slot);
  let tid = texOff + localV;
  let xy = vec2i(tid & 127, tid >> 7u);
  let dims = textureDimensions(morphPosTex, 0);
  var dpAcc = vec3f(0.0);
  if (xy.y >= 0 && xy.y < i32(dims.y)) {
    for (var k: i32 = 0; k < layerCnt; k = k + 1) {
      let mOp = textureLoad(morphMeta, vec2i(k, partIdx + 1), 0);
      let wt = chimpMorphOpWeight(rows, slot, i32(mOp.x + 0.5), i32(mOp.y + 0.5), mOp.z, corrs, p2y);
      if (wt > CHIMP_MORPH_EPS) { dpAcc += textureLoad(morphPosTex, xy, k, 0).xyz * wt; }
    }
  }
  return pBase + dpAcc;
}`, [MORPH_STATE]);

// ---------------------------------------------------------------------------------------------------------------
// Vertex stage.

const rowTexel = wgslFn(/* wgsl */`
fn chimpRow(rows: texture_2d<f32>, slot: f32, texel: i32) -> vec4f {
  return textureLoad(rows, vec2i(texel, i32(slot + 0.5)), 0);
}`);

const skinMatrix = wgslFn(/* wgsl */`
fn chimpSkin(rows: texture_2d<f32>, slot: f32, indices: vec4f, weights: vec4f) -> mat4x4f {
  let s = i32(slot + 0.5);
  return chimpBone(rows, s, indices.x) * weights.x + chimpBone(rows, s, indices.y) * weights.y
       + chimpBone(rows, s, indices.z) * weights.z + chimpBone(rows, s, indices.w) * weights.w;
}`, [BONE]);

// The body's state on the bind surface (creatures/material.ts SKIN_VERTEX): x is how far the vertex moves along its
// bind normal, in bind metres, for the coat on end or sleek, the belly, the flanks, the breath, a swelling and the
// infant's tuft; y is the coat mask there (where hair can stand). Rain compresses raised coat loft by 16%
// (`LD_GUARD_HAIR_LOFT_COMPRESS`, 08_sea_otter_coat.glsl, MIT @gokayfem).
const bodyRaise = wgslFn(/* wgsl */`
fn chimpRaise(p: vec3f, regA: vec4f, regB: vec4f, regC: vec4f, p2: vec4f, p6: vec4f, wetV: f32, swellSkip: f32) -> vec2f {
  let furM = 1.0 - clamp(regA.x, 0.0, 1.0);
  let ax = abs(p.x);
  let armM = smoothstep(0.125, 0.165, ax) * smoothstep(0.5, 0.82, p.y) * (1.0 - smoothstep(1.03, 1.08, p.y));
  let lowM = (1.0 - smoothstep(-0.07, -0.01, p.z)) * smoothstep(0.55, 0.66, p.y) * (1.0 - smoothstep(0.72, 0.84, p.y)) * (1.0 - smoothstep(0.1, 0.15, ax));
  let crownM = smoothstep(1.15, 1.205, p.y) * (1.0 - smoothstep(0.015, 0.075, p.z)) * (1.0 - clamp(p2.w * regB.z, 0.0, 1.0));
  let coatM = furM * max(max(regC.y, lowM * 0.6), max(armM * 0.9, crownM * 0.5));
  let loftK = mix(1.0, 1.0 - LD_GUARD_HAIR_LOFT_COMPRESS, clamp(wetV, 0.0, 1.0));
  var coat = 0.0;
  if (p2.x > 0.004) {
    let tuft = smoothstep(0.25, 0.75, 0.65 * chimpNoise(p * vec3f(24.0, 10.0, 24.0)) + 0.35 * chimpNoise(p * vec3f(50.0, 22.0, 50.0) + 7.3));
    coat = p2.x * coatM * (0.7 + 0.3 * tuft) * ${f(BODY_STATE.COAT_RAISE)} * loftK;
  } else if (p2.x < -0.004) {
    coat = max(p2.x, -1.0) * coatM * ${f(BODY_STATE.COAT_SLEEK)};
  }
  let bellyM = 1.0 - smoothstep(0.55, 1.2, length(vec3f(p.x / 0.135, (p.y - 0.715) / 0.135, (p.z - 0.075) / 0.105)));
  let flankM = smoothstep(0.055, 0.105, ax) * (1.0 - smoothstep(0.135, 0.15, ax)) * (1.0 - smoothstep(0.6, 1.15, length(vec2f((p.y - 0.705) / 0.12, (p.z + 0.005) / 0.115))));
  let chestM = (1.0 - smoothstep(0.6, 1.2, length(vec3f(p.x / 0.15, (p.y - 0.88) / 0.14, (p.z - 0.01) / 0.14)))) * (1.0 - smoothstep(0.135, 0.155, ax));
  let body = bellyM * (max(p6.x, 0.0) * ${f(BODY_STATE.BELLY_FULL)} + min(p6.x, 0.0) * ${f(BODY_STATE.BELLY_EMPTY)}) + flankM * p6.y * ${f(BODY_STATE.FLANK)}
           + p6.z * (chestM * ${f(BODY_STATE.BREATH_CHEST)} + bellyM * ${f(BODY_STATE.BREATH_BELLY)});
  let procSwell = max(p2.y, 0.0) * regA.w * 0.05 * (0.6 + 0.4 * regA.w) * (1.0 - swellSkip);
  return vec2f(coat + body + procSwell + max(-p2.y, 0.0) * regB.x * 0.016, coatM);
}`, [NOISE, LOOKDEV_CONSTS]);

// Inverse transpose up to length. Blended rotations can collapse an axis at a folded joint; guards zero inputs too.
const skinNormal = wgslFn(/* wgsl */`
fn chimpSkinNormal(m: mat4x4f, n: vec3f) -> vec3f {
  let nu = chimpSafeNorm(n, vec3f(0.0, 1.0, 0.0));
  let a = m[0].xyz;
  let b = m[1].xyz;
  let c = m[2].xyz;
  let bc = cross(b, c);
  let det = dot(a, bc);
  if (abs(det) < 1e-6) {
    let plain = a * nu.x + b * nu.y + c * nu.z;
    return chimpSafeNorm(plain, nu);
  }
  let cof = bc * nu.x + cross(c, a) * nu.y + cross(a, b) * nu.z;
  let sgn = select(-1.0, 1.0, det >= 0.0);
  return chimpSafeNorm(cof * sgn, nu);
}`, [NOISE]);

// The direction hair lies in at rest: down the body, and back over the crown.
const restTangent = wgslFn(/* wgsl */`
fn chimpRestT(n: vec3f, y: f32) -> vec3f {
  let nu = chimpSafeNorm(n, vec3f(0.0, 1.0, 0.0));
  let down = nu * nu.y - vec3f(0.0, 1.0, 0.0);
  let len = length(down);
  var t = chimpPerp(nu);
  if (len > 1e-5) { t = down / len; }
  if (nu.y <= -0.5 || y <= 1.105) { return t; }
  let cap = vec3f(0.0, 0.0, -1.0) + nu.z * (nu + vec3f(0.0, 1.0, 0.0)) / (1.0 + nu.y);
  let w = smoothstep(1.105, 1.17, y);
  if (len <= 1e-5 || w >= 1.0) { return chimpSafeNorm(cap, t); }
  let angle = w * atan2(dot(cross(t, cap), nu), dot(t, cap));
  return chimpSafeNorm(t * cos(angle) + cross(nu, t) * sin(angle), t);
}`, [NOISE]);

// A groomer's hand on the coat: the drawn palm and fingertip of the animal in row (groomer - 1) press the hair they
// are over and comb it along the stroke (P7). Returns the hair direction with the stroke's sweep added, and in w how
// far the coat is pressed down here.
const groomStroke = wgslFn(/* wgsl */`
fn chimpStroke(rows: texture_2d<f32>, slot: f32, groomer: f32, moved: vec3f, normal: vec3f, tangent: vec3f, furM: f32) -> vec4f {
  if (groomer <= 0.0) { return vec4f(tangent, 0.0); }
  let other = i32(groomer) - 1;
  let left = chimpBone(rows, other, ${f(B.handL)});
  let right = chimpBone(rows, other, ${f(B.fingR2)});
  let stroke = textureLoad(rows, vec2i(${ROW.P7}, i32(slot + 0.5)), 0);
  let dl = moved - (left * vec4f(${v3(PALM)}, 1.0)).xyz;
  let dr = moved - (right * vec4f(${v3(FINGERTIP)}, 1.0)).xyz;
  let span = max(0.001, 0.09 * length(left[1].xyz));
  let hold = stroke.w * (1.0 - smoothstep(0.3 * span, span, length(dl)));
  let comb = 1.0 - smoothstep(0.24 * span, 0.90 * span, length(dr));
  let pressed = furM * max(0.55 * hold, comb * length(stroke.xyz));
  // Hair has an axis, not a directed arrow: bend toward the nearer orientation, so a downward stroke cannot cancel
  // an upward strand.
  let sweep = stroke.xyz - normal * dot(normal, stroke.xyz);
  var side = 1.0;
  if (dot(tangent, sweep) < 0.0) { side = -1.0; }
  return vec4f(tangent + sweep * side * (1.4 * length(tangent) * furM * comb), pressed);
}`, [BONE]);

const hairTangent = wgslFn(/* wgsl */`
fn chimpTangent(t: vec3f, n: vec3f) -> vec3f {
  let nu = chimpSafeNorm(n, vec3f(0.0, 1.0, 0.0));
  let across = t - nu * dot(nu, t);
  return chimpSafeNorm(across, chimpPerp(nu));
}`, [NOISE]);

// Uniform-flow groom mip LOD calculator: computes sample LOD from the actual bound flow texture dimensions
// (e.g. 256x256 WebP fallback vs 512x512 KTX2, clamped to <= min(5, maxLevel)) while keeping the 512-reference
// screen-space fade envelope cleanly separated so fallback resolution does not shift cutout fade distance.
const flowMipLod = wgslFn(/* wgsl */`
fn chimpFlowLod(uv: vec2f, isGroom: f32, texSize: vec2f) -> vec2f {
  let safeSize = max(texSize, vec2f(1.0, 1.0));
  let duvX = dpdx(uv);
  let duvY = dpdy(uv);
  let texDx = duvX * safeSize;
  let texDy = duvY * safeSize;
  let rho2 = max(dot(texDx, texDx), dot(texDy, texDy));
  let rawLod = max(0.0, 0.5 * log2(max(rho2, 1.0)));
  let maxLevel = max(0.0, floor(log2(max(safeSize.x, safeSize.y))));
  let groomCap = min(5.0, maxLevel);
  let clampedLod = select(clamp(rawLod, 0.0, maxLevel), clamp(rawLod, 0.0, groomCap), isGroom > 0.5);
  let refDx = duvX * 512.0;
  let refDy = duvY * 512.0;
  let refRho2 = max(dot(refDx, refDx), dot(refDy, refDy));
  let refLod = max(0.0, 0.5 * log2(max(refRho2, 1.0)));
  let groomFade = select(1.0, 1.0 - smoothstep(5.0, 6.8, refLod), isGroom > 0.5);
  return vec2f(clampedLod, groomFade);
}`);

// Safe silhouette canopy-lens attenuation and 2.6 px screen-space outline push (guards clip.w, viewport, 2D normal).
const xrayLensFn = wgslFn(/* wgsl */`
fn chimpXrayLens(clip: vec4f, lens: vec4f, lensAspect: f32) -> f32 {
  let wAbs = max(abs(clip.w), 1.0e-6);
  let wSafe = select(wAbs, -wAbs, clip.w < 0.0);
  let ndc = clip.xy / wSafe;
  let fromLens = length((ndc - lens.xy) * vec2f(lensAspect, 1.0)) / max(lens.z, 1.0e-4);
  return lens.w * (1.0 - smoothstep(0.7, 1.0, fromLens));
}`);

const xrayOutlineFn = wgslFn(/* wgsl */`
fn chimpXrayOutline(clip: vec4f, projNormalXY: vec2f, viewport: vec2f) -> vec4f {
  let across = chimpSafeNorm2(projNormalXY, vec2f(1.0, 0.0));
  let vpSafe = max(viewport, vec2f(1.0, 1.0));
  let wAbs = max(abs(clip.w), 1.0e-6);
  let wSafe = select(wAbs, -wAbs, clip.w < 0.0);
  return vec4f(clip.xy + (across * 5.2 / vpSafe) * wSafe, clip.zw);
}`, [NOISE]);

// How far a halo layer stands off the skinned surface, in world metres: shorter when wet (16% rain loft compression
// combined with pelage matting) or on bare skin, further out over a raised coat and lying in on a sleeked one.
const shellReach = wgslFn(/* wgsl */`
fn chimpShellReach(layer: f32, pressed: f32, regA: vec4f, p2: vec4f, coatM: f32, wetV: f32, bones: mat4x4f) -> f32 {
  let w = clamp(wetV, 0.0, 1.0);
  let loftK = mix(1.0, 1.0 - LD_GUARD_HAIR_LOFT_COMPRESS, w);
  let clumpK = smoothstep(0.0, LD_GUARD_HAIR_CLUMP_END, w);
  return layer * (1.0 - 0.65 * pressed) * (0.004 + 0.007 * (1.0 - clamp(regA.x, 0.0, 1.0))) * loftK * mix(1.0, 0.655, clumpK)
    * (1.0 + clamp(p2.x, 0.0, 1.0) * 1.2 * coatM + clamp(p2.x, -1.0, 0.0) * 0.7) * length(bones[1].xyz);
}`, [LOOKDEV_CONSTS]);

// ---------------------------------------------------------------------------------------------------------------
// Fragment stage.

const SURFACE = wgsl(/* wgsl */`
struct ChimpSurface {
  albedo: vec3f, roughness: f32,
  normal: vec3f, occlusion: f32,
  hairN: vec3f, hairK: f32,
  hairT: vec3f, hairShift: f32,
  hairTint: vec3f, wet: f32,
  sheenAmt: f32, aaVar: f32,
  corneaN: vec3f, cornea: f32,
  coat: vec3f, fur: f32,
  skin: f32, eye: f32, vent: f32, limbSkin: f32,
  lum: f32, dim: f32, strand: f32, raised: f32,
  sleek: f32, apex: f32, ear: f32, eyePx: f32,
  bindY: f32, shell: f32, reactive: f32,
  curvature: f32, thickness: f32,
}
var<private> chimp: ChimpSurface;

// 1 where a pattern with this footprint (the screen-space change of its coordinate) can still be drawn, falling to 0
// before it aliases.
fn chimpSeen(footprint: vec3f, lo: f32, hi: f32) -> f32 {
  return 1.0 - smoothstep(lo, hi, max(footprint.x, max(footprint.y, footprint.z)));
}
fn chimpFiltered(p: vec3f, footprint: vec3f) -> f32 { return 0.5 + (chimpNoise(p) - 0.5) * chimpSeen(footprint, 0.2, 0.5); }
// Interleaved gradient noise that moves from frame to frame: any 3x3 block holds an even spread of thresholds, so the
// temporal resolve averages a fade into a blend instead of showing a screen-door. A surface cut by it says so in
// place of a reactivity (traa.ts PARTIAL_COVER): the pattern needs its history to average out.
fn chimpDither(p: vec2f, frame: f32) -> f32 {
  return fract(52.9829189 * fract(dot(floor(p) + 5.588238 * frame, vec2f(0.06711056, 0.00583715))));
}

// Forward screen-space derivative normal variance (Toksvig 2005; Kaplanyan et al. 2016;
// adapted from gokayfem/shader-skills specular_aa.wgsl, MIT). 0 extra textures / 0 extra samplers.
// Must be invoked in uniform control flow (before any discard).
fn chimpNormalVariance(nWorld: vec3f, worldPos: vec3f, camPos: vec3f) -> f32 {
  let dnx = dpdx(nWorld);
  let dny = dpdy(nWorld);
  let viewDist = max(length(worldPos - camPos), 0.05);
  let depthGrad = (abs(dpdx(viewDist)) + abs(dpdy(viewDist))) / viewDist;
  let silGate = 1.0 - smoothstep(LD_SPECULAR_AA_DEPTH_SHARE * 0.35, LD_SPECULAR_AA_DEPTH_SHARE * 1.7, depthGrad);
  return clamp(LD_SPECULAR_AA_VARIANCE_SCALE * (dot(dnx, dnx) + dot(dny, dny)), 0.0, 0.5) * silGate;
}

// Geometric Specular AA on alpha^4 (LD_SPECULAR_AA_MOST = 0.18). Stabilizes glossy skin, lips, cornea and wet coat.
fn chimpSpecularAA(roughIn: f32, varNorm: f32) -> f32 {
  let r = clamp(roughIn, 0.04, 1.0);
  let alpha = r * r;
  let a4 = alpha * alpha;
  return clamp(sqrt(sqrt(a4 + min(2.0 * varNorm, LD_SPECULAR_AA_MOST))), r, 1.0);
}
`, [NOISE, LOOKDEV_CONSTS, FACS_WGSL]);

/**
 * The surface at this fragment (creatures/material.ts, from color_fragment to the dither): coat and skin colour with
 * every individual difference, the eye, the mouth, roughness, the shading normal and the hair frame, upgraded with
 * decoupled MIT rain clumping/film darkening, ABI v2 P10/P12/P13/FACS channels, and forward Geometric Specular AA.
 * Fills `chimp` and returns the shading normal (world) and the AA-filtered roughness. All derivatives run before discard.
 */
function surfaceFn(shell: boolean, hasDetail: boolean) {
  const tag = `${shell ? 'Shell' : 'Body'}${hasDetail ? 'V2' : ''}`;
  const detailParams = hasDetail
    ? ', detAlbedo: vec3f, detNrm: vec3f, detMat: vec4f, detFace: vec4f, detFlow: vec4f, detTan: vec4f, partIdF: f32, groomFade: f32, detMix: f32'
    : '';
  return wgslFn(/* wgsl */`
fn chimp${tag}Surface(rows: texture_2d<f32>, regA: vec4f, regB: vec4f, regC: vec4f, bindFade: vec4f, hair: vec4f, eyeShell: vec4f,
    normalSlot: vec4f, world: vec3f, camPos: vec3f, pixel: vec2f, frame: f32, wetAll: f32${detailParams}) -> vec4f {
  let slot = i32(normalSlot.w + 0.5);
  let p0 = textureLoad(rows, vec2i(${ROW.P0}, slot), 0);
  let p1 = textureLoad(rows, vec2i(${ROW.P1}, slot), 0);
  let p2 = textureLoad(rows, vec2i(${ROW.P2}, slot), 0);
  let p3 = textureLoad(rows, vec2i(${ROW.P3}, slot), 0);
  let p4 = textureLoad(rows, vec2i(${ROW.P4}, slot), 0);
  let p5 = textureLoad(rows, vec2i(${ROW.P5}, slot), 0);
  let p10 = textureLoad(rows, vec2i(${ROW.P10}, slot), 0);
  let p12 = textureLoad(rows, vec2i(${ROW.P12}, slot), 0);
  let p13 = textureLoad(rows, vec2i(${ROW.P13}, slot), 0);
  let familyId = clamp(floor(p13.w + 0.5), 0.0, 3.0);
  let elderGain = 1.0 + 0.6 * clamp(p13.z, 0.0, 1.0);
  let bind = bindFade.xyz;
  let bw = fwidth(bind);
  let shellK = eyeShell.w;
${hasDetail ? /* wgsl */`
  let partId = i32(partIdF + 0.5);
  let isFacePart = partId == 2;
  let isEyePart = partId == 3 || partId == 4;
  let isOralPart = partId >= 5 && partId <= 8;
  let isGroomPart = partId == 9;
` : ''}

  // Coat with decoupled MIT rain clumping (0..0.90) & wet clearcoat film (0.10..1.0) from 08_sea_otter_coat.glsl.
  let skinM = clamp(regA.x + p2.w * regB.z, 0.0, 1.0);
  let fur = 1.0 - skinM;
  let wetAmt = clamp(max(wetAll, p10.x), 0.0, 1.0);
  let clumpAmt = smoothstep(0.0, LD_GUARD_HAIR_CLUMP_END, wetAmt);
  let sheenAmt = smoothstep(LD_GUARD_HAIR_SHEEN_START, 1.0, wetAmt);
  let wet = wetAmt * fur;
  let wetClump = clumpAmt * fur;
  let wetFilm = sheenAmt * fur;
  let crown = smoothstep(1.105, 1.17, bind.y) * fur;
  let clumpP = bind * vec3f(60.0, 9.0, 60.0);
  let rawClump = chimpNoise(clumpP);
  let clumpK = chimpSeen(bw * vec3f(60.0, 9.0, 60.0), 0.18, 0.5);
  let clump = mix(0.5, rawClump, clumpK);
  let strandP = bind * vec3f(300.0, 22.0, 300.0) + vec3f(3.0 * rawClump, 0.0, 0.0);
  let rawStrand = chimpNoise(strandP);
  let strandK = chimpSeen(fwidth(strandP), 0.18, 0.5);
  let strand = mix(0.5, rawStrand, strandK);
  // Wet hair clumps into dark wicks with lighter partings (clumpAmt decoupled from sheenAmt).
  let strandV = mix(strand, smoothstep(0.35, 0.65, clump), wetClump * 0.6);
  var furCol = p0.rgb * (0.7 + 0.5 * strandV) * (0.82 + 0.36 * clump);
  // Ventral chest and belly: sparse hair over dark skin, not a furred sheen.
  let vent = smoothstep(0.035, 0.085, bind.z) * smoothstep(0.6, 0.68, bind.y) * (1.0 - smoothstep(0.96, 1.02, bind.y)) * (1.0 - smoothstep(0.085, 0.125, abs(bind.x)));
  furCol = mix(furCol, mix(p1.rgb * 0.5, p0.rgb * 0.9, 0.35 + 0.35 * strandV), vent * 0.85);
  // Keep the individual coat value and strand detail; pull red and blue extremes toward umber.
  furCol = mix(furCol, dot(furCol, vec3f(0.2126, 0.7152, 0.0722)) * vec3f(1.14, 0.98, 0.78), 0.46);
  // Graying: soft grizzled patches, strongest on the lower back, thighs and chin.
  let grizzle = chimpFiltered(bind * 5.0, bw * 5.0) * 0.6 + chimpFiltered(bind * 11.0, bw * 11.0) * 0.4;
  var gray = p0.a * clamp(regB.y * 0.7 + 0.25, 0.0, 1.0) * smoothstep(0.42, 0.72, grizzle + regB.y * 0.15) * (0.85 + 0.3 * clump);
  gray = clamp(gray * (1.0 - vent * 0.6), 0.0, 0.6);
  furCol = mix(furCol, vec3f(0.15, 0.14, 0.125), gray);
  // P2.y is the swelling (above 0) or the infant's tail tuft (below 0); P2.z is the pale chin beard.
  let tuft = max(-p2.y, 0.0) * smoothstep(0.3, 0.75, regB.x * (0.55 + 0.9 * strandV) + 0.25 * (clump - 0.5));
  furCol = mix(furCol, vec3f(0.78, 0.76, 0.70) * (0.8 + 0.3 * strand), clamp(tuft, 0.0, 1.0));
  furCol = mix(furCol, vec3f(0.46, 0.44, 0.40) * (0.75 + 0.5 * strand), clamp(p2.z * regC.z * (0.4 + 0.8 * strand), 0.0, 0.85));

  // Skin.
  let pores = vec2f(chimpNoise(bind * 90.0), chimpNoise(bind * 260.0)) - 0.5;
  let poreK = vec2f(0.6 * chimpSeen(bw * 90.0, 0.2, 0.5), 0.4 * chimpSeen(bw * 260.0, 0.2, 0.5));
  let mot = fract(p1.a);
  let grin = floor(p1.a) / 15.0;
  var skinCol = p1.rgb * (0.86 + 0.28 * mix(0.5, 0.5 + dot(pores, poreK), mot));
  // Age freckling: dark spots on the face, faded out before they alias.
  skinCol *= 1.0 - 0.5 * smoothstep(0.66, 0.8, chimpNoise(bind * 320.0)) * mot * chimpSeen(bw * 320.0, 0.3, 0.8);
  // Palms, soles, fingers and toes: thicker, darker skin than the face in juveniles and adults (P5.x).
  let limbSkin = 1.0 - smoothstep(0.45, 0.55, bind.y);
  let adultSkin = p5.x;
  skinCol *= mix(1.0, 0.62, limbSkin * adultSkin);
  skinCol = mix(skinCol, dot(skinCol, vec3f(0.2126, 0.7152, 0.0722)) * vec3f(1.22, 0.97, 0.70), 0.68 * limbSkin);
  // Skin transitions ride the same bind-space landmarks as the iris and muzzle.
  let eyeD = vec3f(abs(bind.x) - ${f(EYE.c[0])}, bind.y - ${f(EYE.c[1])}, bind.z - ${f(EYE.c[2])});
  let face = smoothstep(0.078, 0.105, bind.z) * skinM;
  let socket = face * (1.0 - smoothstep(0.52, 1.0, length(eyeD.xy / vec2f(0.027, 0.021))));
  let bridge = face * (1.0 - smoothstep(0.3, 1.0, length(vec2f(bind.x, bind.y - 1.148) / vec2f(0.016, 0.025))));
  let apex = face * (1.0 - smoothstep(0.4, 1.0, length(vec2f(eyeD.x, bind.y - 1.189) / vec2f(0.033, 0.014))));
  let pigment = mix(0.55, 1.0, adultSkin);
  skinCol *= 1.0 + pigment * (0.08 * bridge + 0.10 * apex - vec3f(0.17, 0.23, 0.25) * socket);
  var col = mix(furCol, skinCol, skinM);
${hasDetail ? /* wgsl */`
  // Blend v2 shared detail albedo: body/face use 0.5-neutral * 2 modulation; oral parts use direct albedo;
  // closed eyelids inherit skinCol before open-eye shading runs (never paint raw pale sclera over closed lids).
  if (isOralPart) {
    col = mix(col, clamp(detAlbedo, vec3f(0.01), vec3f(1.0)), clamp(detMix, 0.0, 1.0));
  } else if (!isEyePart) {
    let detailTint = clamp(detAlbedo * 2.0, vec3f(0.25), vec3f(1.85));
    col = mix(col, col * detailTint, clamp(detMix, 0.0, 1.0));
  }
  if (isFacePart) {
    // face-detail cavity (A) darkens fine expression creases, scaled by elderGain (1 + 0.6 * P13.z).
    let faceCav = mix(1.0, clamp(detFace.a, 0.4, 1.0), clamp(detMix, 0.0, 1.0) * clamp(0.35 * elderGain, 0.0, 0.7));
    col *= faceCav;
  }
` : ''}
  col = mix(col, p1.rgb * vec3f(0.78, 0.66, 0.66), regA.z * 0.8);
  let nose = vec2f(abs(bind.x) - 0.0085, (bind.y - 1.1285) * 1.6);
  let nostril = (1.0 - smoothstep(0.0028, 0.0048, length(nose))) * smoothstep(0.136, 0.14, bind.z) * skinM;
  col *= 1.0 - 0.8 * nostril;
  // Fingers and toes are one slab in the mesh, so the gaps between them are dark grooves in bind space, faded before
  // they alias. The arm's bind abduction is undone first so the grooves run along the fingers.
  let hp = vec2f(abs(bind.x) - ${f(SHOULDER[0])}, bind.y - ${f(SHOULDER[1])});
  let hu = vec2f(hp.x * ${f(Math.cos(ARM_ABDUCT))} + hp.y * ${f(Math.sin(ARM_ABDUCT))} + ${f(SHOULDER[0])}, -hp.x * ${f(Math.sin(ARM_ABDUCT))} + hp.y * ${f(Math.cos(ARM_ABDUCT))} + ${f(SHOULDER[1])});
  let fx = hu.x - 0.244;
  let fg = min(abs(fx), min(abs(fx - 0.01475), abs(fx + 0.01475)));
  let fingers = (1.0 - smoothstep(0.0007, 0.0024, fg)) * (1.0 - smoothstep(0.35, 0.366, hu.y)) * step(0.24, hu.y) * step(abs(fx), 0.03) * (1.0 - smoothstep(0.35, 0.9, fwidth(fx) / 0.0024));
  let tx = abs(bind.x);
  let tg = min(abs(tx - 0.0885), min(abs(tx - 0.0995), abs(tx - 0.11)));
  let toes = (1.0 - smoothstep(0.0006, 0.0022, tg)) * smoothstep(0.106, 0.118, bind.z);
  let ha = vec2f(tx - 0.0775, bind.z - 0.086);
  let hb = vec2f(-0.0075, 0.036);
  let hall = 1.0 - smoothstep(0.0007, 0.0024, length(ha - hb * clamp(dot(ha, hb) / dot(hb, hb), 0.0, 1.0)));
  let feet = max(toes, hall) * step(bind.y, 0.07) * (1.0 - smoothstep(0.35, 0.9, fwidth(tx) / 0.0022));
  col *= 1.0 - 0.72 * max(fingers, feet) * smoothstep(0.3, 0.7, skinM);
  // Ear hollow: painted on the outer face of the solid ear plate, darker toward its middle.
  let eq = vec3f(abs(bind.x) - ${f(EAR.c[0])}, bind.y - ${f(EAR.c[1])}, bind.z - ${f(EAR.c[2])});
  let elx = eq.x * ${f(Math.cos(EAR.rotY))} - eq.z * ${f(Math.sin(EAR.rotY))};
  let elz = eq.x * ${f(Math.sin(EAR.rotY))} + eq.z * ${f(Math.cos(EAR.rotY))};
  let concha = (1.0 - smoothstep(0.45, 1.0, length(vec2f((eq.y - ${f(EAR.concha.c[0])}) / ${f(EAR.concha.r[0])}, (elz - ${f(EAR.concha.c[1])}) / ${f(EAR.concha.r[1])})))) * smoothstep(0.0015, 0.005, elx) * step(length(eq), 0.045);
  col = mix(col, col * vec3f(0.3, 0.19, 0.19), concha * (0.7 + 0.25 * smoothstep(-0.012, 0.012, elz)) * skinM);

  // Eye: the eyeball's own sphere in bind space with a rim of 1 to 2 mm, deeper straight in front of the iris.
  let eyeA = ${f(EYE_A)} + ${f(EYE_FRONT[0])} * (1.0 - smoothstep(${f(EYE_FRONT[1])}, ${f(EYE_FRONT[2])}, length(eyeD.xy)));
  let blink = clamp(p3.z, 0.0, 1.0);
  var eye = (1.0 - smoothstep(eyeA, eyeA + ${f(RIM_W)}, length(eyeD))) * (1.0 - blink);
  // P5.z: the upper lid of a sleepy animal, the face's own skin drawn down to a line across the eyeball.
  let lidY = ${f(EYE_A)} * (1.0 - 2.0 * p5.z);
  var lid = 0.0;
  if (p5.z > 0.004) { lid = smoothstep(lidY - 0.0011, lidY + 0.0011, eyeD.y); }
  col *= 1.0 - 0.45 * eye * lid * (1.0 - smoothstep(0.0, 0.0034, eyeD.y - lidY));
  eye *= 1.0 - lid;
  // The largest footprint is conservative on a foreshortened eye.
  let eyePx = ${f(EYE.r)} / max(1e-6, max(length(dpdx(bind)), length(dpdy(bind))));
  let cornea = eye * smoothstep(8.0, 12.0, eyePx) * smoothstep(0.0, 0.006, eyeD.z);
  // A wet tear line just outside the eye along the lid margins, fullest along the lower lid (boosted by P12.z tear film).
  let tearD = length(eyeD) - (eyeA + ${f(RIM_W + 0.0007)});
  let tear = clamp((1.0 - smoothstep(0.0, 0.0011, abs(tearD))) * mix(0.4, 1.0, 1.0 - smoothstep(-0.004, 0.002, eyeD.y))
    * smoothstep(-0.004, 0.002, eyeD.z) * (1.0 - blink) * (1.0 - p5.z) * skinM * (1.0 - eye) * smoothstep(5.0, 9.0, eyePx)
    * (1.0 + p12.z * LD_EYE_TEAR_SPEC), 0.0, 1.0);
  col *= 1.0 - 0.22 * tear;
  // Iris and pupil around each eye's forward axis. P4.xy is the gaze in the head frame; P5.y the young animal's
  // larger, darker iris; P12.xy per-eye pupil ratio (neutral when 0); P13.xy iris tone and sclera lightness cap.
  let gaze = p4.xy * 0.0078;
  let e = vec2f(abs(bind.x) - ${f(EYE.c[0])} - gaze.x * sign(bind.x), bind.y - ${f(EYE.c[1])} - gaze.y);
  let r = length(e) / (1.0 + p5.y);
  let fwd = smoothstep(0.108, 0.121, bind.z);
  var angle = 0.0;
  if (r > 1.0e-6) { angle = atan2(e.y, e.x); }
  let irisP = vec3f(angle * 6.0, r * 900.0, 3.0);
  let fibres = mix(0.5, chimpFiltered(irisP, fwidth(irisP)), smoothstep(0.0, 0.001, r) * (1.0 - smoothstep(3.0, 3.14, abs(angle))));
  let irisBase = mix(vec3f(0.043, 0.022, 0.009), LD_EYE_IRIS_LIGHT * 0.35, clamp(p13.x, 0.0, 1.0));
  var iris = mix(irisBase, vec3f(0.10, 0.053, 0.019) + LD_EYE_IRIS_LIGHT * 0.22 * clamp(p13.x, 0.0, 1.0), fibres) * (0.8 + 0.35 * (1.0 - smoothstep(0.004, 0.009, r)));
${hasDetail ? `  let irisTexK = select(1.0, clamp(dot(detAlbedo, vec3f(0.3, 0.59, 0.11)) * 1.35, 0.75, 1.2), partId == 3);
  iris *= mix(1.0, irisTexK, clamp(detMix, 0.0, 1.0) * 0.45);
` : ''}
  iris *= (1.0 - 0.45 * smoothstep(0.0065, 0.0096, r)) * (1.0 - 1.6 * p5.y);
  let scleraScale = 1.0 + clamp(p13.y, 0.0, 1.0) * (LD_EYE_SCLERA_MAX / 0.028 - 1.0) * 0.06;
  let scleraCol = min(vec3f(0.028, 0.02, 0.016) * scleraScale, vec3f(LD_EYE_SCLERA_MAX));
  var eyeCol = mix(scleraCol, iris, (1.0 - smoothstep(0.0082, 0.0098, r)) * fwd);
  let p12Side = select(p12.y, p12.x, bind.x >= 0.0);
  let pupilRatio = select(LD_EYE_PUPIL_DEFAULT, clamp(p12Side, LD_EYE_PUPIL_MIN, LD_EYE_PUPIL_MAX), p12Side > 0.0);
  let pupilR = 0.009 * pupilRatio;
  eyeCol = mix(eyeCol, vec3f(0.004), (1.0 - smoothstep(pupilR * 0.90, pupilR * 1.12, r)) * fwd);
  eyeCol *= 1.0 - 0.55 * smoothstep(-0.002, 0.009, e.y + gaze.y);
  col = mix(col, eyeCol, eye);
  let swell = clamp(max(p2.y, 0.0) * 1.6, 0.0, 1.0) * regA.w;
  col = mix(col, vec3f(0.62, 0.25, 0.27), swell);

  // Open mouth: dark interior along the lip seam; driven by legacy P3.y and ChimpFACS AU26/AU25 aperture.
  let w22 = chimpFacsWeight(rows, slot, ${FACS.jawDrop});
  let w13 = chimpFacsWeight(rows, slot, ${FACS.lipsPart});
  let mouthFacs = clamp(LD_MOUTH_JAW_WEIGHT * w22 + LD_MOUTH_LIPS_WEIGHT * w13, 0.0, 1.0);
  let mouthOpen = max(clamp(p3.y * 2.2, 0.0, 1.0), mouthFacs);
  let seam = smoothstep(0.15, 0.6, regC.x) * mouthOpen;
  let lips = abs(regC.w * 2.0 - 1.0);
  let teeth = vec3f(0.5, 0.46, 0.36) * (0.78 + 0.22 * smoothstep(0.15, 0.55, abs(sin(bind.x * 560.0))));
  let cover = clamp(p5.w, 0.0, 1.0);
  let exposed = clamp(grin * 1.3, 0.0, 1.0);
  let teethM = smoothstep(0.5, 0.78, lips) * (1.0 - 0.5 * smoothstep(0.95, 1.0, lips)) * mix(max(exposed, 0.24 * cover), exposed * (1.0 - cover), smoothstep(0.5, 0.65, regC.w));
  let mouthCav = select(0.0, pow(max(mouthOpen, 1.0e-4), LD_MOUTH_APERTURE_EXPONENT), mouthOpen > 0.0);
  col = mix(col, mix(vec3f(0.045, 0.012, 0.014), teeth * max(mouthCav, 0.25), teethM), seam);
  col *= 1.0 - 0.35 * smoothstep(0.6, 1.0, regC.x) * (1.0 - seam);

  // Mud and dust from P10.yz (height-masked from feet up through cavity; exactly neutral when 0).
  let mudAmt = clamp(p10.y, 0.0, 1.0);
  let dustAmt = clamp(p10.z, 0.0, 1.0);
  if (mudAmt > 0.001 || dustAmt > 0.001) {
    let hRatio = clamp(bind.y / 1.25, 0.0, 1.0);
    let concave = clamp((1.0 - regB.w) * 1.4, 0.0, 1.0);
    let mudM = select(0.0, mudAmt * (1.0 - smoothstep(LD_SOIL_MUD_HEIGHT * mudAmt - LD_SOIL_FEATHER, LD_SOIL_MUD_HEIGHT * mudAmt + LD_SOIL_FEATHER, hRatio)) * (1.0 - LD_SOIL_MUD_CURVATURE_GAIN + LD_SOIL_MUD_CURVATURE_GAIN * concave), mudAmt > 0.001);
    let dustM = select(0.0, dustAmt * (1.0 - smoothstep(LD_SOIL_DUST_HEIGHT * dustAmt - LD_SOIL_FEATHER, LD_SOIL_DUST_HEIGHT * dustAmt + LD_SOIL_FEATHER, hRatio)) * (1.0 - LD_SOIL_DUST_CURVATURE_GAIN + LD_SOIL_DUST_CURVATURE_GAIN * concave), dustAmt > 0.001);
    col = mix(col, LD_SOIL_DUST_ALBEDO, dustM * 0.55);
    col = mix(col, LD_SOIL_MUD_ALBEDO, mudM * 0.78);
  }

  // MIT wet-fur film albedo darkening: 1 - 0.63 * film (08_sea_otter_coat.glsl, MIT @gokayfem).
  col *= 1.0 - LD_GUARD_HAIR_FILM_DARKEN * wetFilm;
  let lum = dot(col, vec3f(0.3, 0.59, 0.11));
  col = mix(col, vec3f(lum) * 0.55, p3.x);

  // Hair highlight inputs: fur only, broken up by clumps and strands (a smooth band reads as leather, not hair).
  let fineP = bind * vec3f(640.0, 18.0, 640.0);
  let hairMask = min(1.2, mix(0.55, 1.1, smoothstep(0.35, 0.7, clump)) * mix(1.0, 0.45 + rawStrand, strandK)
    * mix(1.0, 0.5 + chimpNoise(fineP), chimpSeen(bw * vec3f(640.0, 18.0, 640.0), 0.2, 0.5)));
  // Hair on end scatters light and shows darker between its locks; a sleeked coat lies flat and shines a little more.
  let up = clamp(hair.w, 0.0, 1.0);
  let sleek = clamp(-hair.w, 0.0, 1.0);
  let locks = 0.65 * chimpFiltered(bind * vec3f(24.0, 10.0, 24.0), bw * vec3f(24.0, 10.0, 24.0)) + 0.35 * chimpFiltered(bind * vec3f(50.0, 22.0, 50.0) + 7.3, bw * vec3f(50.0, 22.0, 50.0));
  if (up > 0.01) { col *= 1.0 - 0.35 * up * fur * (1.0 - smoothstep(0.25, 0.75, locks)); }
  var hairK = fur * (1.0 - vent * 0.7) * (1.0 - gray * 0.5) * (1.0 - p3.x * 0.6) * hairMask * (1.0 - 0.8 * up) * (1.0 + 0.5 * sleek);
  let wickK = wetClump * 0.6 * (1.0 - crown);
  let hairShift = (mix(strand, smoothstep(0.35, 0.65, clump), wickK) - 0.5) * 0.3 + (clump - 0.5) * mix(0.2, 0.04, crown);
${shell ? /* wgsl */`
  // Strand tips of a halo layer: finer toward the outer layers, a mean cover where the strands are too small to draw.
  let tipP = bind * vec3f(520.0, 34.0, 520.0) + vec3f(0.0, 2.0 * rawClump, 0.0);
  let tipCut = 0.55 + 0.33 * shellK;
  let tipMean = mix(0.35, 0.20, clamp(3.0 * shellK - 1.0, 0.0, 1.0)) - 0.12 * max(3.0 * shellK - 2.0, 0.0);
  let cover2 = mix(tipMean * (0.6 + 0.8 * clump), smoothstep(tipCut, tipCut + 0.12, chimpNoise(tipP)), chimpSeen(fwidth(tipP), 0.18, 0.5)) * fur * (1.0 - eye) * (1.0 - vent);
` : ''}
  // Roughness: matte skin over the forehead, brow and cheeks, moist at the lips, nostril rims and tear line.
  var rough = mix(0.86, 0.58, skinM) + pigment * (0.09 * socket - 0.06 * bridge - 0.05 * apex + 0.2 * nostril);
  rough += 0.16 * limbSkin * skinM;
  let nostrilRim = (1.0 - smoothstep(0.0046, 0.0078, length(nose))) * (1.0 - nostril) * smoothstep(0.134, 0.14, bind.z) * skinM;
  let moist = clamp(max(max(tear, 0.85 * regA.z), nostrilRim), 0.0, 1.0) * skinM;
  rough += 0.08 * face * (1.0 - moist) * (1.0 - eye) * step(1.05, bind.y);
  rough = mix(rough, 0.36, moist);
  rough = mix(rough, 0.2, tear);
  rough = mix(rough, mix(0.48, LD_GUARD_HAIR_BETA_WET * 2.2, sheenAmt), wetFilm);
  rough = mix(rough, 0.4, swell);
  rough = mix(rough, 0.48, eye);
  rough = mix(rough, 0.16, cornea);
${hasDetail ? /* wgsl */`
  let faceMicroRough = select(0.0, (detFace.b - 0.5) * 0.4 * elderGain, isFacePart);
  let matRoughK = select(0.45, 0.45 * eye, isEyePart);
  rough = mix(rough, clamp(detMat.g + faceMicroRough, 0.08, 1.0), clamp(detMix, 0.0, 1.0) * matRoughK);
` : ''}

  // Normal: the height of the clumps, strands, wrinkles and pores, as a perturbation of the surface normal.
  let n0 = chimpSafeNorm(normalSlot.xyz, vec3f(0.0, 1.0, 0.0));
  var across = hair.xyz - n0 * dot(n0, hair.xyz);
  let acrossLen = length(across);
  hairK *= smoothstep(0.0, 0.001, acrossLen);
  across = chimpSafeNorm(across, chimpPerp(n0));
  let wph = bind.y * 700.0 + 4.0 * chimpNoise(bind * 120.0);
  let brow = 1.0 - 0.5 * smoothstep(1.09, 1.11, bind.y);
  let wrinkleK = 0.025 * skinM * (1.0 - eye) * step(1.05, bind.y) * brow * (1.0 - smoothstep(0.25, 1.0, fwidth(wph))) * chimpSeen(bw * 120.0, 0.2, 0.5) * (1.0 + 0.0 * familyId);
  let rawHeight = vec4f(rawClump, rawStrand, smoothstep(0.35, 0.65, rawClump), sin(wph)) - vec4f(0.5, 0.5, 0.5, 0.0);
  let heightK = vec4f(vec3f(mix(0.75, 0.15, crown) * clumpK, 0.25 * (1.0 - wickK) * strandK, 0.25 * wickK * clumpK) * fur, wrinkleK);
  let poreW = poreK * 0.2 * skinM * brow;
  let dhx = dot(dpdx(rawHeight), heightK) + dot(dpdx(pores), poreW);
  let dhy = dot(dpdy(rawHeight), heightK) + dot(dpdy(pores), poreW);
  let dpx = dpdx(world);
  let dpy = dpdy(world);
  let r1 = cross(dpy, n0);
  let r2 = cross(n0, dpx);
  let det = dot(dpx, r1);
  var n = n0;
  if (abs(det) >= 1e-14) {
    let sgnDet = select(-1.0, 1.0, det >= 0.0);
    n = chimpSafeNorm(abs(det) * n0 - sgnDet * (dhx * r1 + dhy * r2) * 0.0045 * (1.0 - wet * 0.6) * (1.0 - 0.6 * sleek), n0);
  }
${hasDetail ? /* wgsl */`
  // Perturb shading normal with v2 tangent-space detail normal map using MikkTSpace tangent when available.
  var tFrame = across;
  var tSign = 1.0;
  let tanProj = detTan.xyz - n0 * dot(n0, detTan.xyz);
  let tanLen2 = dot(tanProj, tanProj);
  if (tanLen2 > 1.0e-8 && tanLen2 < 1.0e30) {
    tFrame = tanProj * inverseSqrt(tanLen2);
    tSign = select(1.0, -1.0, detTan.w < 0.0);
  }
  let bFrame = chimpSafeNorm(cross(n0, tFrame) * tSign, chimpPerp(n0));
  var detWorldN = chimpSafeNorm(tFrame * detNrm.x + bFrame * detNrm.y + n0 * max(detNrm.z, 0.05), n0);
  if (dot(n, detWorldN) < 0.0) { detWorldN = -detWorldN; }
  n = chimpSafeNorm(mix(n, detWorldN, clamp(detMix, 0.0, 1.0) * 0.65), n);
` : ''}
  var corneaN = vec3f(0.0);
  if (cornea > 0.0 && dot(eyeShell.xyz, eyeShell.xyz) > 1e-10) {
    corneaN = chimpSafeNorm(eyeShell.xyz, n);
    n = chimpSafeNorm(mix(n, corneaN, cornea * smoothstep(-0.5, 0.0, dot(n, corneaN))), n);
  }
  let hairN = chimpSafeNorm(mix(n0, n, 1.0 - 0.85 * crown), n0);
  across -= hairN * dot(across, hairN);
  var hairT = chimpSafeNorm(across, chimpPerp(hairN));
${hasDetail ? /* wgsl */`
  // Blend baked flow-map strand tangent when v2 flow array is bound; align hemispheres to prevent opposite-vector cancellation.
  let flowXY = detFlow.xy * 2.0 - vec2f(1.0);
  let flowTanRaw = across * flowXY.x + cross(hairN, across) * flowXY.y;
  let flowLen2 = dot(flowTanRaw, flowTanRaw);
  if (!isGroomPart && flowLen2 > 1.0e-6 && flowLen2 < 1.0e30) {
    var flowDir = flowTanRaw * inverseSqrt(flowLen2);
    if (dot(flowDir, hairT) < 0.0) { flowDir = -flowDir; }
    hairT = chimpSafeNorm(mix(hairT, flowDir, clamp(detMix, 0.0, 1.0) * 0.7), hairT);
  }
` : ''}

  // Forward Geometric Specular AA computed BEFORE discard (uniform control flow, 0 extra textures/samplers).
  let aaVar = chimpNormalVariance(n, world, camPos);
  let aaRough = chimpSpecularAA(max(rough, 0.0525), aaVar);

  // Fades: an animal arriving or leaving (P3.w) and the overlap of two levels of detail (the instance's fade weight,
  // whose sign says which of the two this is).
  let threshold = chimpDither(pixel, frame);
  var cut = threshold < p3.w;
  if (bindFade.w > 0.0) { cut = cut || threshold >= bindFade.w; } else { cut = cut || threshold < -bindFade.w; }
${shell ? `  cut = cut || cover2 < chimpDither(pixel.yx + vec2f(1.0, 2.0), frame);` : ''}
${hasDetail ? `  if (isGroomPart && detFlow.a * groomFade < threshold) { cut = true; }` : ''}
  if (cut) { discard; }

  chimp.albedo = col;
  chimp.roughness = aaRough;
  chimp.normal = n;
${hasDetail
    ? `  chimp.occlusion = mix(mix(regB.w, detMat.r, clamp(detMix, 0.0, 1.0) * 0.65), 1.0, eye * 0.7);
  chimp.curvature = mix(0.5, detMat.b, clamp(detMix, 0.0, 1.0));
  chimp.thickness = mix(0.015, detMat.a * 0.03, clamp(detMix, 0.0, 1.0));`
    : `  chimp.occlusion = mix(regB.w, 1.0, eye * 0.7);
  chimp.curvature = 0.5;
  chimp.thickness = 0.015;`}
  chimp.hairN = hairN;
  chimp.hairK = hairK;
  chimp.hairT = hairT;
  chimp.hairShift = hairShift;
  chimp.hairTint = chimpSafeNorm(furCol + vec3f(1.0e-4), vec3f(0.57735)) * 0.9 + 0.1;
  chimp.wet = wet;
  chimp.sheenAmt = sheenAmt * fur;
  chimp.aaVar = aaVar;
  chimp.corneaN = corneaN;
  chimp.cornea = cornea;
  chimp.coat = p0.rgb;
  chimp.fur = fur;
  chimp.skin = skinM;
  chimp.eye = eye;
  chimp.vent = vent;
  chimp.limbSkin = limbSkin;
  chimp.lum = lum;
  chimp.dim = p3.x;
  chimp.strand = strandV;
  chimp.raised = up;
  chimp.sleek = sleek;
  chimp.apex = apex;
  chimp.ear = 1.0 - smoothstep(0.022, 0.041, length(eq));
  chimp.eyePx = eyePx;
  chimp.bindY = bind.y;
  chimp.shell = shellK;
  chimp.reactive = max(cornea * ${f(REACTIVE.eyeHighlight)}, tear * ${f(REACTIVE.tearLine)});
  // Cut by the dither (a halo layer, a fade, a change of level): partial cover, which the resolve averages.
${shell ? `  chimp.reactive = ${f(PARTIAL_COVER)};` : `  if (p3.w > 0.0 || bindFade.w < 1.0) { chimp.reactive = ${f(PARTIAL_COVER)}; }`}
  return vec4f(n, chimp.roughness);
}`, [SURFACE]);
}

export const BRDF = wgsl(/* wgsl */`
// The specular lobe of a dielectric (F0 0.04), as three's physical material evaluates it.
fn chimpGGX(l: vec3f, v: vec3f, n: vec3f, roughness: f32) -> f32 {
  var h = l + v;
  let h2 = dot(h, h);
  if (!(h2 >= 1e-8 && h2 < 1.0e30)) { return 0.0; }
  h = h * inverseSqrt(h2);
  let alpha = roughness * roughness;
  let a2 = alpha * alpha;
  let nl = clamp(dot(n, l), 0.0, 1.0);
  let nv = clamp(dot(n, v), 0.0, 1.0);
  let nh = clamp(dot(n, h), 0.0, 1.0);
  let vh = clamp(dot(v, h), 0.0, 1.0);
  let fresnel = exp2((-5.55473 * vh - 6.98316) * vh);
  let visible = 0.5 / max(nl * sqrt(a2 + (1.0 - a2) * nv * nv) + nv * sqrt(a2 + (1.0 - a2) * nl * nl), 1e-6);
  let denom = nh * nh * (a2 - 1.0) + 1.0;
  return (0.04 * (1.0 - fresnel) + fresnel) * visible * a2 / (3.14159265 * denom * denom);
}
// Scale and bias of the specular reflectance integrated over the hemisphere (an analytic fit, so no lookup texture).
fn chimpDFG(nv: f32, roughness: f32) -> vec2f {
  let r = roughness * vec4f(-1.0, -0.0275, -0.572, 0.022) + vec4f(1.0, 0.0425, 1.04, -0.04);
  let a004 = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  return vec2f(-1.04, 1.04) * a004 + r.zw;
}
// Chiang et al. 2016 eumelanin fibre pigment absorption mapping (07_wild_boar_shoulder.glsl, MIT @gokayfem).
fn chimpFibrePigment(albedo: vec3f, beta: f32) -> vec3f {
  let bt = clamp(beta, 0.05, 1.0);
  let b2 = bt * bt;
  let kPoly = 5.969 - 0.215 * bt + 2.532 * b2 - 10.73 * b2 * bt + 5.574 * b2 * b2;
  let lnC = log(clamp(albedo, vec3f(1.0e-4), vec3f(0.999)));
  let qSig = lnC / max(kPoly, 0.1);
  return qSig * qSig;
}
`);

/**
 * Light on the surface in `chimp` (creatures/material.ts from the physical lighting to the end), upgraded with MIT
 * coarse dark eumelanin guard-hair dual-lobe cuticle sheen (`fibrePigment`, `r = dot(H, T) + 0.04`, broad `beta` +
 * sharp `0.053` glint), decoupled wet-fur clearcoat transition (`betaDry = 0.28 -> betaWet = 0.095` + grazing Fresnel
 * `0.035 + 0.965*(1 - N·V)^3.6`), and Specular-AA-stabilized cornea & wet-coat highlights.
 */
function shadeFn(shell: boolean, hasDiffusion: boolean) {
  const tag = `${shell ? 'Shell' : 'Body'}${hasDiffusion ? 'Diff' : ''}`;
  const diffParam = hasDiffusion ? ', diffTex: texture_2d<f32>' : '';
  return wgslFn(/* wgsl */`
fn chimp${tag}Shade(surface: vec4f, view: vec3f, keyDir: vec3f, keyLight: vec3f, occlusion: vec4f, irradiance: vec3f, skyLight: vec3f,
    reflection: vec3f, fill: vec3f, rim: vec3f, skyBounce: f32, exposure: f32, wetAll: f32${diffParam}) -> vec4f {
  let s = chimp;
  let n = surface.xyz;
  let albedo = s.albedo;
  let nv = clamp(dot(n, view), 0.0, 1.0);
  let nl = clamp(dot(n, keyDir), 0.0, 1.0);
  let key = keyLight * occlusion.w;
  let ao = s.occlusion;

  // The physical terms: a Lambert (or pre-integrated skin diffusion on v2) and a Specular-AA GGX lobe from the key,
  // and the environment through the split sum with its multiple-scattering share.
${hasDiffusion ? /* wgsl */`
  let nlSigned = dot(n, keyDir);
  let diffDims = vec2f(textureDimensions(diffTex, 0));
  let diffUV = vec2f(clamp(nlSigned * 0.5 + 0.5, 0.0, 1.0), clamp(abs(s.curvature - 0.5) * 2.0, 0.0, 1.0));
  let diffLut = textureLoad(diffTex, vec2i(clamp(diffUV * (diffDims - vec2f(1.0)), vec2f(0.0), diffDims - vec2f(1.0))), 0).rgb;
  let skinDiffTerm = mix(vec3f(nl), diffLut, s.skin * (1.0 - s.eye));
  var directDiffuse = key * skinDiffTerm * albedo * 0.31830989;
` : `  var directDiffuse = key * nl * albedo * 0.31830989;`}
  var directSpecular = key * nl * chimpGGX(keyDir, view, n, s.roughness);
  let fab = chimpDFG(nv, s.roughness);
  let single = 0.04 * fab.x + fab.y;
  let lost = 1.0 - (fab.x + fab.y);
  let multi = single * 0.08571 / (1.0 - lost * 0.08571) * lost;
  let ambient = irradiance * 0.31830989;
  var indirectDiffuse = albedo * (1.0 - (single + multi)) * ambient * ao * occlusion.z;
  var indirectSpecular = (reflection * single + multi * ambient) * ao * occlusion.z;
  directDiffuse *= mix(1.0, ao, 0.55);
  // Dry hair scatters rather than mirrors: damp and warm-tint the lobe on fur (a white lobe turns black fur grey);
  // wet fur gets its gloss back. At a grazing angle the Fresnel and both strand lobes can stack into a silver band.
  var specK = mix(mix(0.055, 0.19, s.sheenAmt), 1.0 - 0.56 * s.limbSkin, s.skin);
  let facing = smoothstep(0.0, 0.5, abs(dot(n, view)));
  specK *= mix(0.25, 1.0, max(facing, s.eye));
  let specTint = mix(s.coat * 6.0 + vec3f(0.1), vec3f(1.0), clamp(s.skin + s.sheenAmt * 0.5, 0.0, 1.0));
  directSpecular *= specK * specTint * (1.0 - s.eye);
  specK *= 1.0 - s.eye + s.cornea;
  indirectSpecular *= specK * specTint * (1.0 - 0.25 * wetAll * (1.0 - s.eye));
  var color = directDiffuse + indirectDiffuse + directSpecular + indirectSpecular;

  // MIT coarse dark eumelanin guard-hair shading (07_wild_boar_shoulder.glsl + 08_sea_otter_coat.glsl, MIT @gokayfem;
  // Chiang et al. 2016): shifted cuticle R-lobe r = dot(H, T) + 0.04 combining broad longitudinal beta
  // (betaDry = 0.28 -> betaWet = 0.095) + sharp secondary 0.053 glint + pigment-absorbed TRT + wet clearcoat Fresnel.
  let wetFresnel = (LD_GUARD_HAIR_WET_FRESNEL_F0 + (1.0 - LD_GUARD_HAIR_WET_FRESNEL_F0) * pow(max(0.0, 1.0 - nv), LD_GUARD_HAIR_WET_FRESNEL_POW)) * s.sheenAmt;
  var hairSpec = vec3f(0.0);
  var h = keyDir + view;
  let h2 = dot(h, h);
  if (s.hairK >= 0.01 && h2 >= 1e-8 && h2 < 1.0e30) {
    h = h * inverseSqrt(h2);
    let betaHair = mix(LD_GUARD_HAIR_BETA_DRY, LD_GUARD_HAIR_BETA_WET, s.sheenAmt);
    // Specular AA stabilization of wet coat & guard-hair longitudinal width so TAAU never shimmers.
    let betaAA = chimpSpecularAA(betaHair, s.aaVar * 0.5);
    let sigma = chimpFibrePigment(s.coat, betaHair);
    let trtTrans = exp(-sigma * 1.6);
    let rCuticle = dot(h, s.hairT) + LD_GUARD_HAIR_CUTICLE_SHIFT + s.hairShift * 0.2;
    let uBroad = rCuticle / max(betaAA, 0.04);
    let broadLobe = exp(-0.5 * uBroad * uBroad);
    let glintBeta = sqrt(LD_GUARD_HAIR_SECONDARY_GLINT * LD_GUARD_HAIR_SECONDARY_GLINT + min(s.aaVar * 0.08, LD_SPECULAR_AA_MOST * 0.04));
    let uGlint = rCuticle / max(glintBeta, 0.03);
    let glintLobe = exp(-(uGlint * uGlint));
    let rTrt = dot(h, s.hairT) - LD_GUARD_HAIR_CUTICLE_SHIFT * 2.0 + s.hairShift * 0.2;
    let uTrt = rTrt / max(LD_FUR_SECONDARY_ROUGHNESS, 0.1);
    let trtLobe = exp(-0.5 * uTrt * uTrt);
    let hairVis = smoothstep(-0.15, 0.5, dot(s.hairN, keyDir));
    let cuticleR = broadLobe * mix(LD_GUARD_HAIR_BROAD_WEIGHT, LD_GUARD_HAIR_CLEARCOAT_WEIGHT, s.sheenAmt)
      + glintLobe * LD_GUARD_HAIR_GLINT_WEIGHT * (0.45 + 0.55 * wetFresnel + 0.35 * (1.0 - s.sheenAmt));
    let trtTerm = trtLobe * trtTrans * s.hairTint * 0.009 * (1.0 - 0.35 * s.sheenAmt);
    hairSpec = key * hairVis * (vec3f(cuticleR) + trtTerm);
  }

  let received = (directDiffuse + indirectDiffuse) / max(albedo, vec3f(0.02));
  let dimK = 1.0 - s.dim * 0.6;
  // The sky's own colour where the coat opens to the upper hemisphere. The remaining view fill is diffuse, strongest
  // on faces and only in shade.
  let opening = smoothstep(-0.35, 0.65, n.y) * ao;
  let shadeK = 1.0 - smoothstep(0.12, 0.9, dot(received, vec3f(0.3, 0.59, 0.11)));
  color += (albedo * fill * mix(0.35, 1.0, nv) * ao + 0.65 * opening * indirectDiffuse) * dimK * shadeK * (1.0 - 0.6 * wetAll);
  // A broad skylight through canopy gaps, strongest on upward-facing dark planes. Bounded under bright domes and
  // flashes, keeping the sky's chromaticity.
  let skyLum = max(0.001, dot(skyLight, vec3f(0.3, 0.59, 0.11)));
  let unlit = 1.0 - smoothstep(0.05, 0.7, dot(directDiffuse, vec3f(0.3, 0.59, 0.11)) / max(s.lum, 0.01));
  let scatter = mix(albedo, 0.16 * sqrt(max(albedo, vec3f(0.0))), 0.55 * s.fur);
  color += scatter * skyLight * min(1.0, 0.55 / skyLum) * (0.32 + 0.68 * opening) * skyBounce * unlit * dimK * (1.0 - s.eye);
  // A wet coat holds a tight grazing clearcoat sheen of the overcast sky (08_sea_otter_coat.glsl grazing Fresnel).
  let film = wetFresnel * (1.0 - s.eye) * smoothstep(-0.1, 0.8, n.y);
  color += skyLight * min(1.0, 0.6 / skyLum) * film * LD_GUARD_HAIR_CLEARCOAT_WEIGHT * ao * dimK;
  if (s.cornea > 0.0) {
    // A small key lobe integrated over a pixel, stabilized by Specular AA variance, and the sky in the cornea.
    let variance = 0.0025 + 0.25 / (s.eyePx * s.eyePx) + min(s.aaVar * 0.5, LD_SPECULAR_AA_MOST * 0.25);
    let halfKey = chimpSafeNorm(view + keyDir, vec3f(0.0, 0.0, 1.0));
    let miss = max(0.0, 1.0 - dot(s.corneaN, halfKey));
    color += key * (0.0015 / variance) * exp(-miss / variance) * s.cornea * dimK;
    color += skyLight * (0.030 * s.cornea * dimK) * smoothstep(0.88, 1.0, reflect(-view, s.corneaN).y);
  }
  // Grazing scatter in proportion to the lit coat, even on black or wet fur.
  let back = pow(clamp(dot(-view, keyDir), 0.0, 1.0), 3.0);
  let edge = rim * opening * albedo * shadeK
    + key * back * s.fur * (0.55 + 0.35 * s.strand) * mix(1.0, 0.62, s.wet) * s.coat * (1.0 + 0.5 * s.raised - 0.4 * s.sleek);
  color += min(edge, 0.32 * color) * pow(1.0 - nv, 2.4) * (1.0 - s.vent * 0.8) * dimK;
  // Warm subsurface scatter on the bare face and ears (hands and feet barely): wrap light and backlit transmission.
  let sss = s.skin * (1.0 - s.eye) * mix(0.12, 1.0, step(1.0, s.bindY));
  color += sss * albedo * vec3f(0.55, 0.3, 0.24) * (received * 0.15 + fill * 0.4 * shadeK) * dimK;
  color += sss * back * key * albedo * vec3f(0.9, 0.3, 0.2) * 0.25;
  color += albedo * key * vec3f(0.11, 0.042, 0.023) * sss * dimK * (s.ear + 0.55 * s.apex) * smoothstep(-0.6, 0.55, dot(n, keyDir));
  color += hairSpec * s.hairK * ao * mix(0.2, 1.0, facing) * (1.0 - 0.2 * s.sheenAmt);
${shell ? `  color *= mix(0.85, 0.6, s.shell); // tips sit in their neighbours' shadow` : ''}
  return vec4f(color * exposure, s.reactive);
}`, [SURFACE, BRDF]);
}

// ---------------------------------------------------------------------------------------------------------------
// Materials.

type V3 = T.Node<'vec3'>;
type V4 = T.Node<'vec4'>;
type F1 = T.Node<'float'>;
type M4 = T.Node<'mat4'>;

function buildFallbackMorphMeta(v2: ChimpV2Bindings): T.DataTexture {
  const count = Math.max(1, v2.morphCount ?? 0);
  const metaW = Math.max(32, count);
  const metaH = MORPH_META_MAX_PARTS + 1;
  const data = new Float32Array(metaW * metaH * 4);
  const posDims = v2.morphPos?.image as { width?: number; height?: number } | undefined;
  const maxVerts = (posDims?.width ?? 128) * (posDims?.height ?? 1);
  data[0] = 0; data[1] = maxVerts; data[2] = 0; data[3] = count;
  const au26Layer = v2.au26MorphLayer ?? -1;
  const tongueLayer = v2.tongueMorphLayer ?? -1;
  const au26Scale = v2.au26Scale ?? AU26_RIG_SCALE;
  const row1 = metaW * 4;
  for (let k = 0; k < count; k++) {
    const o = row1 + k * 4;
    if (k === au26Layer) { data[o] = MORPH_BIND_OP.au26; data[o + 1] = FACS.jawDrop; data[o + 2] = au26Scale; }
    else if (k === tongueLayer) { data[o] = MORPH_BIND_OP.facs; data[o + 1] = FACS.tongueProtrude; data[o + 2] = 1; }
    else if (k < 21) { data[o] = MORPH_BIND_OP.facs; data[o + 1] = k; data[o + 2] = 1; }
    else if (k === 21) { data[o] = MORPH_BIND_OP.corrSeal; data[o + 1] = -1; data[o + 2] = 1; }
    else if (k === 22) { data[o] = MORPH_BIND_OP.corrFunnel; data[o + 1] = -1; data[o + 2] = 1; }
    else if (k === 23) { data[o] = MORPH_BIND_OP.corrScream; data[o + 1] = -1; data[o + 2] = 1; }
  }
  const tex = new T.DataTexture(data, metaW, metaH, T.RGBAFormat, T.FloatType);
  tex.magFilter = T.NearestFilter;
  tex.minFilter = T.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function resolveMorphMeta(v2?: ChimpV2Bindings): { tex: T.DataTexture | null; owned: T.DataTexture | null } {
  if (!v2?.morphPos || !v2?.morphNrm) return { tex: null, owned: null };
  if (v2.morphMeta) return { tex: v2.morphMeta, owned: null };
  if ((v2.morphCount ?? 0) > 0) {
    const owned = buildFallbackMorphMeta(v2);
    return { tex: owned, owned };
  }
  return { tex: null, owned: null };
}

function arrayDepth(tex: T.DataArrayTexture | T.CompressedArrayTexture | null | undefined): number {
  const d = (tex?.image as { depth?: number } | undefined)?.depth;
  return typeof d === 'number' && d > 0 ? d : 1;
}

/** The skinned vertex every pass starts from. Call inside a node function. */
function skinned(rows: T.Texture, wetGlobal: F1 = float(0), v2?: ChimpV2Bindings, morphMeta: T.DataTexture | null = null) {
  const map = texture(rows);
  const slot = attribute('aSlot', 'float');
  const regA = attribute('aRegA', 'vec4'), regB = attribute('aRegB', 'vec4'), regC = attribute('aRegC', 'vec4');
  const indices = attribute('aSkinIndex', 'vec4'), weights = attribute('aSkinWeight', 'vec4');
  const bones = (skinMatrix(map, slot, indices, weights) as unknown as M4).toVar();
  const texel = (index: number) => (rowTexel(map, slot, int(index)) as unknown as V4).toVar();
  const p2 = texel(ROW.P2), p3 = texel(ROW.P3), p6 = texel(ROW.P6), p10 = texel(ROW.P10);
  const wetV = wetGlobal.max(p10.x).clamp().toVar();
  // Optional multi-part ChimpFACS morph target evaluation before bodyRaise and skinning (load-only, 0 samplers).
  const hasMorphs = !!(v2?.morphPos && v2?.morphNrm && morphMeta);
  let basePos: V3 = positionGeometry;
  let baseNrm: V3 = normalGeometry;
  if (hasMorphs) {
    basePos = (morphVertex(map, texture(v2!.morphPos!), texture(v2!.morphNrm!), texture(morphMeta!), slot, vertexIndex, positionGeometry, normalGeometry, p2.y) as unknown as V3).toVar();
    baseNrm = (readMorphNormal(basePos) as unknown as V3).toVar();
  }
  // x: metres along the bind normal, y: the coat mask.
  const swellSkip = float(hasMorphs && v2?.hasSwellMorph ? 1 : 0);
  const raise = (bodyRaise(basePos, regA, regB, regC, p2, p6, wetV, swellSkip) as unknown as T.Node<'vec2'>).toVar();
  const bind = basePos.add(baseNrm.mul(raise.x)).toVar();
  const world = bones.mul(vec4(bind, 1)).xyz.toVar();
  const normal = (skinNormal(bones, baseNrm) as unknown as V3).toVar();
  return { map, slot, regA, regB, regC, indices, weights, bones, p2, p3, p6, p10, wetV, raise, basePos, baseNrm, bind, world, normal };
}

/** `previous` null: a still, for a target that keeps no motion (the portrait). The vertex stage then skins once. */
function shaded(rows: T.Texture, previous: T.Texture | null, light: LightBridge, look: ChimpLook, shell: boolean, smooth: boolean, v2?: ChimpV2Bindings, morphMeta: T.DataTexture | null = null) {
  const m = new T.NodeMaterial();
  const hasDetail = !!(v2 && (v2.albedo || v2.normal || v2.material || v2.flow));
  const hasDiffusion = !!v2?.diffusion;
  const hasMorphs = !!(v2?.morphPos && v2?.morphNrm && morphMeta);
  const hasTangent = hasDetail && !!v2?.hasTangent;
  const hasPart = hasDetail && !!v2?.hasPart;
  m.name = shell ? 'chimp-shell' : previous ? 'chimp-body' : 'chimp-still';
  m.fog = false; // the bridge's air() below is the only fog
  const tag = `${shell ? 'Shell' : 'Body'}${hasDetail ? 'V2' : ''}`;
  const vA = varyingProperty('vec4', `vChimp${tag}A`), vB = varyingProperty('vec4', `vChimp${tag}B`), vC = varyingProperty('vec4', `vChimp${tag}C`);
  const vBind = varyingProperty('vec4', `vChimp${tag}Bind`), vHair = varyingProperty('vec4', `vChimp${tag}Hair`);
  const vEye = varyingProperty('vec4', `vChimp${tag}Eye`), vNormal = varyingProperty('vec4', `vChimp${tag}Normal`);
  const vOld = varyingProperty('vec3', `vChimp${tag}Old`);
  const vUvPart = hasDetail ? varyingProperty('vec3', `vChimp${tag}UvPart`) : null;
  const vTan = hasTangent ? varyingProperty('vec4', `vChimp${tag}Tan`) : null;
  const wet = reference('value', 'float', look.uWet) as unknown as F1;
  const detMixNode = v2?.tierMix ? (reference('value', 'float', v2.tierMix) as unknown as F1) : float(1);

  m.positionNode = Fn(() => {
    const s = skinned(rows, wet, v2, morphMeta);
    const furM = s.regA.x.clamp().oneMinus();
    const rest = s.bones.mul(vec4(restTangent(s.baseNrm, s.basePos.y) as unknown as V3, 0)).xyz;
    // xyz: the hair direction with a groomer's stroke in it, w: how far a hand presses the coat down here.
    const stroke = (groomStroke(s.map, s.slot, s.p6.w, s.world, s.normal, rest, furM) as unknown as V4).toVar();
    let world: V3 = s.world, layer: F1 = float(0);
    if (shell) {
      layer = attribute('aShell', 'float');
      world = s.world.add(s.normal.mul(shellReach(layer, stroke.w, s.regA, s.p2, s.raise.y, s.wetV, s.bones) as unknown as F1)).toVar();
    }
    if (previous) {
      // Where this vertex was last frame: last frame's bones (and multi-part morphs when active) on this frame's raised bind position.
      const prevMap = texture(previous);
      const before = skinMatrix(prevMap, s.slot, s.indices, s.weights) as unknown as M4;
      const prevP2 = (rowTexel(prevMap, s.slot, int(ROW.P2)) as unknown as V4).toVar();
      const prevBase = hasMorphs
        ? (morphPositionOnly(prevMap, texture(v2!.morphPos!), texture(morphMeta!), s.slot, vertexIndex, positionGeometry, prevP2.y) as unknown as V3)
        : s.basePos;
      const prevBind = prevBase.add(s.baseNrm.mul(s.raise.x));
      vOld.assign(before.mul(vec4(prevBind, 1)).xyz.add(world.sub(s.world)));
    }
    normalLocal.assign(s.normal);
    vA.assign(s.regA); vB.assign(s.regB); vC.assign(s.regC);
    vBind.assign(vec4(s.basePos, attribute('aLodFade', 'float')));
    vHair.assign(vec4(hairTangent(stroke.xyz, s.normal) as unknown as V3, mix(s.p2.x.mul(s.raise.y), -0.65, stroke.w)));
    // The radius vector of the eyeball is interpolated, not unit normals on the polygonal eyelids.
    const eyeCentre = vec3(s.basePos.x.sign().mul(EYE.c[0]), EYE.c[1], EYE.c[2]);
    vEye.assign(vec4(s.bones.mul(vec4(s.basePos.sub(eyeCentre), 0)).xyz, layer));
    vNormal.assign(vec4(s.normal, s.slot));
    if (vUvPart) {
      const partAttr = hasPart ? (attribute('aPart', 'float') as unknown as F1) : float(0);
      vUvPart.assign(vec3(attribute('uv', 'vec2'), partAttr));
    }
    if (vTan) {
      const tAttr = attribute('tangent', 'vec4');
      const tSafe = safeUnit3(tAttr.xyz, vec3(1, 0, 0)) as unknown as V3;
      const tWorld = safeUnit3(s.bones.mul(vec4(tSafe, 0)).xyz, vec3(1, 0, 0)) as unknown as V3;
      const tSign = step(float(0), tAttr.w).mul(2).sub(1);
      vTan.assign(vec4(tWorld, tSign));
    }
    return world;
  })();

  const lit = (Fn(() => {
    let surface: V4;
    if (hasDetail && vUvPart) {
      const uv = vUvPart.xy;
      const partF = vUvPart.z;
      // Surface-based array layer selection (ASSET-SPECS-CHAR-FABLE §2.3 & §2.5):
      //   partId 3..8 (eye-pair, oral) -> layer 1 of chimp-albedo & chimp-material
      //   partId 2    (face)           -> optional layer 2 of chimp-material (face-detail, UV*2)
      //   partId 9    (groom cards)    -> layer 1 of chimp-flow (clamped <= mip 5, faded before L7)
      const isOcularOral = step(2.5, partF).mul(step(partF, 8.5));
      const isGroom = step(8.5, partF);
      const albMax = Math.max(0, arrayDepth(v2!.albedo) - 1);
      const matMax = Math.max(0, arrayDepth(v2!.material) - 1);
      const flowMax = Math.max(0, arrayDepth(v2!.flow) - 1);
      const albLayer = isOcularOral.mul(Math.min(1, albMax)).toInt();
      const matLayer = isOcularOral.mul(Math.min(1, matMax)).toInt();
      const flowLayer = isGroom.mul(Math.min(1, flowMax)).toInt();
      const detAlbedo = v2!.albedo ? texture(v2!.albedo, uv).depth(albLayer).rgb : vec3(0.5, 0.5, 0.5);
      // body-normal packs nx in R and ny in A on layer 0; rebuild nz = sqrt(max(0, 1 - nx^2 - ny^2)).
      const nRaw = v2!.normal ? texture(v2!.normal, uv).depth(int(0)) : vec4(0.5, 0.5, 1, 0.5);
      const nx = nRaw.r.mul(2).sub(1), ny = nRaw.a.mul(2).sub(1);
      const nz = nx.mul(nx).add(ny.mul(ny)).oneMinus().max(0.01).sqrt();
      const detNrm = v2!.normal ? vec3(nx, ny, nz) : vec3(0, 0, 1);
      const detMat = v2!.material ? texture(v2!.material, uv).depth(matLayer) : vec4(1, 0.7, 0.5, 0.5);
      // Sample layer 2 (face-detail) only when the 3-layer compressed array is resident (shares the same sampler).
      const detFace = v2!.material && arrayDepth(v2!.material) > 2
        ? texture(v2!.material, uv.mul(2).clamp()).depth(int(2))
        : vec4(0.5, 0.5, 0.5, 1);
      // Uniform-flow groom mip clamp (bound flow texture width for sample LOD; 512-ref envelope for fade).
      const flowImg = v2!.flow?.image as { width?: number; height?: number } | undefined;
      const flowW = typeof flowImg?.width === 'number' && flowImg.width > 0 ? flowImg.width : 512;
      const flowH = typeof flowImg?.height === 'number' && flowImg.height > 0 ? flowImg.height : flowW;
      const flowLod = (flowMipLod(uv, isGroom, vec2(flowW, flowH)) as unknown as T.Node<'vec2'>).toVar();
      const detFlow = v2!.flow ? texture(v2!.flow, uv).depth(flowLayer).level(flowLod.x) : vec4(0.5, 0.5, 0.5, 0.5);
      const detTan = vTan ? vTan : vec4(0, 0, 0, 1);
      surface = (surfaceFn(shell, true)(
        texture(rows), vA, vB, vC, vBind, vHair, vEye, vNormal, positionWorld, cameraPosition, screenCoordinate.xy,
        frameSeed, wet, detAlbedo, detNrm, detMat, detFace, detFlow, detTan, partF, flowLod.y, detMixNode,
      ) as unknown as V4).toVar();
    } else {
      surface = (surfaceFn(shell, false)(texture(rows), vA, vB, vC, vBind, vHair, vEye, vNormal, positionWorld, cameraPosition, screenCoordinate.xy, frameSeed, wet) as unknown as V4).toVar();
    }
    const view = (safeUnit3(cameraPosition.sub(positionWorld), vec3(0, 0, 1)) as unknown as V3).toVar();
    const geomNormal = safeUnit3(vNormal.xyz, vec3(0, 1, 0)) as unknown as V3;
    const key = light.keyRadiance.mul(light.keyVisibility(positionWorld, geomNormal));
    const toward = light.irradiance(positionWorld, surface.xyz).toVar();
    // Smooth takes one irradiance sample: the sky terms weigh upward planes, where the two directions agree.
    const sky = smooth ? toward : light.irradiance(positionWorld, vec3(0, 1, 0));
    const mirror = light.reflection(view.negate().reflect(surface.xyz), surface.w);
    if (hasDiffusion) {
      return shadeFn(shell, true)(surface, view, light.keyDir, key, light.occlusion(), toward, sky, mirror,
        reference('value', 'color', look.uFill), reference('value', 'color', look.uRim),
        reference('value', 'float', look.uSkyBounce), reference('value', 'float', look.uExposure), wet, texture(v2!.diffusion!));
    }
    return shadeFn(shell, false)(surface, view, light.keyDir, key, light.occlusion(), toward, sky, mirror,
      reference('value', 'color', look.uFill), reference('value', 'color', look.uRim),
      reference('value', 'float', look.uSkyBounce), reference('value', 'float', look.uExposure), wet);
  })() as unknown as V4).toVar();
  const air = light.air(positionWorld);
  m.outputNode = vec4(lit.rgb.mul(air.a.oneMinus()).add(air.rgb), 1);
  if (previous) m.mrtNode = mrt({ motionDepth: sceneOutputs({ previousWorldPosition: vOld, reactive: lit.a }) });
  return m;
}

/** The caster proxy: position only. An animal more than half faded casts nothing (its triangles collapse to a point). */
function caster(rows: T.Texture, v2?: ChimpV2Bindings, morphMeta: T.DataTexture | null = null) {
  const m = new T.NodeMaterial();
  m.name = 'chimp-shadow';
  m.fog = false;
  m.positionNode = Fn(() => {
    const s = skinned(rows, float(0), v2, morphMeta);
    normalLocal.assign(s.normal);
    return s.world.mul(step(s.p3.w, 0.5));
  })();
  return m;
}

/**
 * Occluded-silhouette materials: drawn only where the animal is hidden (a depth test that passes behind), so chimps
 * under the canopy stay legible from the strategy camera. The fill is the community colour; the outline pass expands
 * the same skinned mesh a few pixels on screen and draws it dark first. A view-space bias keeps an animal's own limbs
 * and its neighbours from triggering it.
 */
function silhouette(rows: T.Texture, look: XrayLook, outline: boolean) {
  const m = new T.NodeMaterial();
  m.name = outline ? 'chimp-xray-outline' : 'chimp-xray';
  m.transparent = true; m.depthWrite = false; m.depthFunc = T.GreaterDepth; m.fog = false;
  const vRim = varyingProperty('float', outline ? 'vChimpLineRim' : 'vChimpFillRim');
  const vLens = varyingProperty('float', outline ? 'vChimpLineLens' : 'vChimpFillLens');
  const vTint = varyingProperty('vec3', outline ? 'vChimpLineTint' : 'vChimpFillTint');
  const opacity = reference('value', 'float', look.uOpacity) as unknown as F1, fillK = reference('value', 'float', look.uFillK) as unknown as F1;
  const lens = reference('value', 'vec4', look.uLens) as unknown as V4;
  m.vertexNode = Fn(() => {
    const s = skinned(rows);
    const view = cameraViewMatrix.mul(vec4(s.world, 1)).xyz.toVar();
    const vn = (safeUnit3(cameraViewMatrix.mul(vec4(s.normal, 0)).xyz, vec3(0, 0, 1)) as unknown as V3).toVar();
    vRim.assign(vn.z.abs().oneMinus());
    vTint.assign(attribute('aTint', 'vec3'));
    // Only occluders well in front count (canopy, nests), not neighbours or the animal's own limbs.
    const clip = cameraProjectionMatrix.mul(vec4(view.xy, view.z.add(reference('value', 'float', look.uBias)), 1)).toVar();
    // Inside the canopy lens the animal is seen directly: no fill, the outline alone marks what is still covered.
    vLens.assign(xrayLensFn(clip, lens, reference('value', 'float', look.uLensAspect)) as unknown as F1);
    if (!outline) return clip;
    // The outline is the same mesh pushed 2.6 px outward along its screen-space normal (guarded clip.w & viewport).
    const projN = cameraProjectionMatrix.mul(vec4(vn, 0)).xy;
    return xrayOutlineFn(clip, projN, reference('value', 'vec2', look.uViewport)) as unknown as V4;
  })();
  m.outputNode = outline
    ? vec4(reference('value', 'color', look.uLine), opacity.mul(0.9).mul(mix(smoothstep(0.6, 0.92, vRim), 1, step(0.99, fillK))))
    : vec4(vTint.mul(vRim.mul(0.35).add(0.85)), opacity.mul(fillK).mul(vLens.mul(0.86).oneMinus()));
  // Blended into the colour only: the motion attachment keeps what is behind (alpha 0 under the material's blend).
  m.mrtNode = mrt({ motionDepth: vec4(0) });
  return m;
}

/**
 * The chimpanzee materials over one row texture. `previous` is last frame's copy of it, for motion. `smooth` builds
 * the tier that takes one irradiance sample per fragment instead of two. Optional `v2` binds P1 shared surface texture
 * arrays (<= 4 chimp samplers) and/or load-only multi-part ChimpFACS morph banks (0 samplers).
 */
export function createChimpMaterials(rows: T.Texture, previous: T.Texture, light: LightBridge, look: ChimpLook, xray: XrayLook, smooth = false, v2?: ChimpV2Bindings): ChimpMaterials {
  const meta = resolveMorphMeta(v2);
  const body = shaded(rows, previous, light, look, false, smooth, v2, meta.tex), shell = shaded(rows, previous, light, look, true, smooth, v2, meta.tex);
  const shadow = caster(rows, v2, meta.tex), xrayFill = silhouette(rows, xray, false), xrayLine = silhouette(rows, xray, true);
  return {
    body, shell, shadow, xrayFill, xrayLine,
    dispose() { for (const m of [body, shell, shadow, xrayFill, xrayLine]) m.dispose(); meta.owned?.dispose(); },
  };
}

/** The body as a still: the same surface with no motion output, for the UI's picture (webgpu-portrait.ts). */
export function createChimpStill(rows: T.Texture, light: LightBridge, look: ChimpLook, v2?: ChimpV2Bindings): T.NodeMaterial {
  const meta = resolveMorphMeta(v2);
  const m = shaded(rows, null, light, look, false, false, v2, meta.tex);
  if (meta.owned) {
    const ownedMeta = meta.owned;
    const origDispose = m.dispose.bind(m);
    m.dispose = () => { ownedMeta.dispose(); origDispose(); };
  }
  return m;
}

/**
 * Produces portrait-bust-safe v2 bindings from a hero's `ChimpV2Bindings`: strips morph position/normal/metadata
 * textures and swelling flags so an unmorphed `<6,000`-vertex bust never indexes a hero LOD3 morph bank, derives
 * `hasTangent` and `hasPart` from the bust geometry itself, and preserves shared detail maps (`albedo`, `normal`,
 * `material`, `flow`, `diffusion`, `tierMix`).
 */
export function bustBindingsFor(
  v2: ChimpV2Bindings | undefined,
  bustGeometry?: T.BufferGeometry | null,
): ChimpV2Bindings | undefined {
  if (!v2) return undefined;
  const hasTangent = bustGeometry ? !!bustGeometry.getAttribute('tangent') : false;
  const hasPart = bustGeometry ? !!bustGeometry.getAttribute('aPart') : !!v2.hasPart;
  return {
    albedo: v2.albedo ?? null,
    normal: v2.normal ?? null,
    material: v2.material ?? null,
    flow: v2.flow ?? null,
    diffusion: v2.diffusion ?? null,
    morphPos: null,
    morphNrm: null,
    morphMeta: null,
    hasSwellMorph: false,
    hasTangent,
    hasPart,
    morphCount: 0,
    au26MorphLayer: -1,
    tongueMorphLayer: -1,
    tierMix: v2.tierMix,
  };
}

/**
 * Dedicated `<6,000`-vertex portrait bust still material: keeps shared surface detail maps while clearing hero morph
 * bindings and deriving tangent/part availability from the bust geometry so bust vertices are never displaced by a
 * hero LOD3 morph bank. Hero fallback portraits continue using `createChimpStill`.
 */
export function createChimpBustStill(
  rows: T.Texture,
  light: LightBridge,
  look: ChimpLook,
  v2?: ChimpV2Bindings,
  bustGeometry?: T.BufferGeometry | null,
): T.NodeMaterial {
  return createChimpStill(rows, light, look, bustBindingsFor(v2, bustGeometry));
}

// ---------------------------------------------------------------------------------------------------------------
// Vertex layout.

/** The per-vertex attributes of a body mesh and their float counts: 26 floats, 104 B a vertex. */
export const BODY_ATTRIBUTES = [['position', 3], ['normal', 3], ['aSkinIndex', 4], ['aSkinWeight', 4], ['aRegA', 4], ['aRegB', 4], ['aRegC', 4]] as const;
export const BODY_STRIDE = 26;
export type PackedBody = { buffer: T.InterleavedBuffer; views: Map<string, T.InterleavedBufferAttribute> };

/**
 * Moves a body geometry's seven per-vertex attributes into one interleaved buffer, in place, so a draw fits the eight
 * vertex buffers a WebGPU pipeline may bind. Geometries that share their attributes (the shells, the caster and the
 * x-ray meshes borrow a level's; so does the portrait) share the packed buffer through `cache`. Returns the packed
 * buffer when this call created it, null when the geometry was already packed or shares one made earlier.
 */
export function packBody(geometry: T.BufferGeometry, cache: WeakMap<object, PackedBody>): PackedBody | null {
  const position = geometry.getAttribute('position');
  if (!position || (position as unknown as T.InterleavedBufferAttribute).isInterleavedBufferAttribute) return null;
  let packed = cache.get(position), created = false;
  if (!packed) {
    const count = position.count, data = new Float32Array(count * BODY_STRIDE);
    let offset = 0;
    for (const [name, size] of BODY_ATTRIBUTES) {
      const source = geometry.getAttribute(name);
      if (!source || source.itemSize !== size || source.count !== count) throw new Error(`Body mesh attribute ${name} is missing or has an unexpected shape`);
      for (let i = 0; i < count; i++) for (let k = 0; k < size; k++) data[i * BODY_STRIDE + offset + k] = source.getComponent(i, k);
      offset += size;
    }
    const buffer = new T.InterleavedBuffer(data, BODY_STRIDE), views = new Map<string, T.InterleavedBufferAttribute>();
    offset = 0;
    for (const [name, size] of BODY_ATTRIBUTES) { views.set(name, new T.InterleavedBufferAttribute(buffer, size, offset)); offset += size; }
    packed = { buffer, views };
    cache.set(position, packed);
    created = true;
  }
  for (const [name] of BODY_ATTRIBUTES) geometry.setAttribute(name, packed.views.get(name)!);
  return created ? packed : null;
}

/** A packed body buffer as the device will see it: the buffer, the index it is drawn with, and the attributes it stands in for. */
export interface PackedRow { buffer: T.InterleavedBuffer; index: T.BufferAttribute | null; replaced: readonly (T.BufferAttribute | T.InterleavedBufferAttribute)[] }
/**
 * Packs the body meshes of one scene and counts the packed buffers. `reserve` hears of a buffer (its vertex and index
 * bytes, and what the device will hold them for) before the first mesh draws from it and may refuse it; `release`
 * hears when its last geometry is gone.
 * A wrapper geometry that borrows a level's attributes is taken to belong to one mesh.
 */
export function createBodyPacker(reserve: (id: number, bytes: number, row: PackedRow) => boolean, release: (id: number) => void) {
  type Row = PackedRow & { id: number; held: boolean; bytes: number; geometries: Set<T.BufferGeometry> };
  const none: PackedRow['replaced'] = [];
  const cache = new WeakMap<object, PackedBody>();
  const rows = new Map<T.InterleavedBuffer, Row>();
  const bufferOf = new WeakMap<T.BufferGeometry, T.InterleavedBuffer>(), geometryOf = new WeakMap<T.Object3D, T.BufferGeometry>();
  let next = 0;
  function leave(geometry: T.BufferGeometry) {
    const buffer = bufferOf.get(geometry), row = buffer && rows.get(buffer);
    bufferOf.delete(geometry);
    if (!buffer || !row) return;
    row.geometries.delete(geometry);
    if (row.geometries.size > 0) return;
    rows.delete(buffer);
    if (row.held) release(row.id);
  }
  const gone = (event: { target: T.BufferGeometry }) => { event.target.removeEventListener('dispose', gone); leave(event.target); };
  return {
    /** Before a body mesh is drawn, every frame: cheap when nothing changed. False: its buffer was refused, do not draw it. */
    bind(mesh: T.Mesh): boolean {
      const geometry = mesh.geometry, last = geometryOf.get(mesh);
      if (last !== geometry) {
        if (last) leave(last);
        geometryOf.set(mesh, geometry);
      }
      // The attributes the packed buffer is about to stand in for: they stay off the device from here on.
      const position = geometry.getAttribute('position') as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
      const replaced = position && !(position as T.InterleavedBufferAttribute).isInterleavedBufferAttribute
        ? BODY_ATTRIBUTES.map(([name]) => geometry.getAttribute(name)).filter(a => !!a) : none;
      packBody(geometry, cache);
      const buffer = (geometry.getAttribute('position') as T.InterleavedBufferAttribute).data;
      let row = rows.get(buffer);
      if (bufferOf.get(geometry) !== buffer) {
        // New to this buffer: a level that has just arrived, or a shell that now borrows a finer level.
        leave(geometry);
        if (!geometry.hasEventListener('dispose', gone)) geometry.addEventListener('dispose', gone);
        if (!row) rows.set(buffer, row = { id: next++, held: false, bytes: (buffer.array as Float32Array).byteLength + ((geometry.index?.array as ArrayBufferView | undefined)?.byteLength ?? 0), index: geometry.index, geometries: new Set(), buffer, replaced });
        row.geometries.add(geometry);
        bufferOf.set(geometry, buffer);
      }
      if (row && !row.held) row.held = reserve(row.id, row.bytes, row);
      return row?.held === true;
    },
  };
}
