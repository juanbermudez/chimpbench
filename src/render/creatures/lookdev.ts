// Shared look constants and reference math for the chimpanzee surfaces (plan section 2.3, lane C3-C).
//
// One truth for both shader front ends: the WebGL2 builders in creatures/material.ts and the WebGPU TSL nodes in
// webgpu/tsl-chimp.ts read the numbers in LOOKDEV (or the GLSL / WGSL constant blocks generated from it) and repeat
// none. The functions below are the CPU reference those shaders are checked against: the same formulas in f64,
// writing into caller-owned out objects so a test or a CPU probe can call them every frame without allocating.
//
// Conventions: unit vectors, N·L style cosines in [-1, 1], colours scene-linear in [0, 1]. Every input that comes
// from a row block added in ABI 2 (P10 wet/mud/dust, P12 pupils, P13 iris tone) is exactly neutral at 0. The look
// adds no light of its own: dry and wet coats are lit by the same LightBridge terms, and every function here returns
// a reflectance, transmittance or mask, never radiance.
//
// Third-party shader equations adapted under the MIT License from @gokayfem:
//   - gokayfem/shader-skills (specular_aa.wgsl — Toksvig 2005; Kaplanyan et al. 2016)
//   - gokayfem/glsl-studies (07_wild_boar_shoulder.glsl, 08_sea_otter_coat.glsl — Chiang et al. 2016; Marschner et al. 2003)
// Copyright (c) 2026 gokayfem (MIT).

const deepFreeze = <T>(o: T): T => {
  for (const v of Object.values(o as object)) if (v && typeof v === 'object') deepFreeze(v);
  return Object.freeze(o);
};

export const LOOKDEV = deepFreeze({
  fur: {
    /**
     * Kajiya–Kay tangent shift, T' = normalize(T + shift · N) with T pointing root to tip. The lobe peaks where H ⟂ T',
     * at H·T ≈ −shift, so a positive shift moves the white primary (R) highlight toward the root (as the cuticle tilt
     * does in Marschner's model) and a negative one moves the coat-tinted secondary (TRT) toward the tip.
     */
    primaryShift: 0.08,
    secondaryShift: -0.12,
    primaryRoughness: 0.25,
    secondaryRoughness: 0.45,
    /** Lobe weights. The diffuse weight is what is left, so R + TRT + TT + diffuse never exceeds 1. */
    weightR: 0.06,
    weightTRT: 0.05,
    weightTT: 0.10,
    /** How far the TRT tint moves from white toward the coat albedo. */
    trtTint: 0.8,
    /** Forward transmission (rim) exponent on −L·V. */
    ttExponent: 6,
    /** Wrapped diffuse: N·L is lifted by this much before clamping. */
    wrap: 0.35,
    /** An on-end coat (P2.x = 1) loses this fraction of its specular lobes; a sleek coat keeps them. */
    coatSpecLoss: 0.3,
    /** Wet fur (P10.x): albedo × (1 − 0.35·wet), primary roughness × (1 − 0.5·wet), clump contrast × (1 + 0.8·wet). */
    wetAlbedo: 0.35,
    wetRoughness: 0.5,
    wetClump: 0.8,
    /** Cavity from AO darkens clump roots only: full at the root, fading to exactly none by this fraction of length. */
    cavityStrength: 0.55,
    cavityRootEnd: 0.45,
    /** Roughness to Kajiya–Kay exponent: 2 / r² − 2, clamped. */
    exponentMin: 1,
    exponentMax: 1024,
    /** No actor-only light, per E/1. Kept as a constant so both shader front ends can assert it. */
    actorAdditiveLight: 0,
  },
  soil: {
    /** Mud line at P10.y = 1, as a fraction of morph.size measured up from the feet. */
    mudHeight: 0.42,
    /** Dust reaches further up the body at P10.z = 1. */
    dustHeight: 0.85,
    /** Soft edge of the line, as a fraction of morph.size. */
    feather: 0.06,
    /** Weight of concave curvature (crevices hold soil); convex surfaces keep (1 − gain). */
    mudCurvatureGain: 0.6,
    dustCurvatureGain: 0.35,
    /** Baked curvature channel: 0.5 is flat, below concave, above convex. */
    curvatureFlat: 0.5,
    mudAlbedo: [0.16, 0.12, 0.085] as const,
    dustAlbedo: [0.46, 0.39, 0.31] as const,
  },
  skin: {
    /** Pre-integrated diffusion table: u = N·L · 0.5 + 0.5, v = curvature (1/m) × curvatureScale, clamped. */
    curvatureScale: 0.012,
    /** Analytic stand-in for the table: per-channel wrap at full curvature (red scatters furthest). */
    scatterWrap: [0.42, 0.16, 0.09] as const,
    /** Thin-part transmission (ears, nostrils, fingers): mean free path per channel in metres, and its strength. */
    meanFreePath: [0.0026, 0.0011, 0.0007] as const,
    transmission: 0.55,
    /** Transmission wrap past the terminator, so a back-lit ear glows before the light is fully behind it. */
    transmissionWrap: 0.3,
    /** Two specular lobes: GGX roughness and weight, Fresnel F0 of skin. */
    specRoughness: [0.38, 0.62] as const,
    specWeight: [0.85, 0.15] as const,
    f0: 0.028,
    /** Face detail layer: height-derivative bump scale for pores and expression wrinkles. */
    microBump: 0.35,
  },
  eye: {
    /** Corneal index of refraction. */
    ior: 1.376,
    /** Eye geometry at real scale in metres: iris radius, corneal radius of curvature, apex height above the iris. */
    irisRadius: 0.0055,
    corneaRadius: 0.0072,
    chamberDepth: 0.0026,
    /** Limbal ring: darkening at the iris edge, over this fraction of the radius. */
    limbalDarkening: 0.6,
    limbalWidth: 0.18,
    /** Pupil as a ratio of the iris radius (P12): clamped to [min, max], and the default when the row holds 0. */
    pupilMin: 0.25,
    pupilMax: 0.60,
    pupilDefault: 0.38,
    /** Iris tone P13.x: 0 dark brown, 1 amber. */
    irisDark: [0.055, 0.028, 0.012] as const,
    irisLight: [0.36, 0.20, 0.07] as const,
    /** Sclera albedo ceiling (GV-6) and its floor for P13.y = 0. */
    scleraMax: 0.75,
    scleraMin: 0.28,
    /** Corneal highlight and tear film reactive mask. */
    reactive: 0.35,
    /** Tear film (P12.z): extra specular on the lower lid line. */
    tearSpec: 0.5,
  },
  mouth: {
    /** Aperture from the jaw drop (w22, AU26) and the lips parting (w13, AU25). Both 0: the mouth is closed. */
    jawWeight: 1.0,
    lipsWeight: 0.35,
    /** Aperture curve exponent and how fast light dies with depth into the cavity when the mouth is only ajar. */
    apertureExponent: 0.75,
    depthFalloff: 0.85,
  },
  reactive: {
    cardInterior: 0.12,
    cardEdge: 0.55,
    eyeHighlight: 0.35,
  },
  /**
   * Coarse dark eumelanin guard-hair & decoupled wet-pelage transition.
   * Adapted from @gokayfem (gokayfem/glsl-studies: 07_wild_boar_shoulder.glsl & 08_sea_otter_coat.glsl, MIT;
   * Chiang et al. 2016; Marschner et al. 2003).
   */
  guardHair: {
    /** Shifted cuticle R-lobe offset: r = dot(H, T) + 0.04. */
    cuticleShift: 0.04,
    /** Crisp secondary narrow glint longitudinal width: exp(-(r / 0.053)^2). */
    secondaryGlint: 0.053,
    /** Decoupled rain clumping ramp end: clumpAmt = smoothstep(0.0, 0.90, wet). */
    clumpEnd: 0.90,
    /** Decoupled clearcoat sheen ramp start: sheenAmt = smoothstep(0.10, 1.0, wet). */
    sheenStart: 0.10,
    /** Rain loft compression fraction: 16% compression (mix(1.0, 0.84, wet)). */
    loftCompress: 0.16,
    /** Wet film albedo darkening factor: 1 - 0.63 * film. */
    filmDarken: 0.63,
    /** Dry broad velvet cuticle longitudinal width. */
    betaDry: 0.28,
    /** Wet tight grazing clearcoat longitudinal width. */
    betaWet: 0.095,
    /** Grazing clearcoat Fresnel base reflectance: 0.035 + 0.965 * (1 - N·V)^3.6. */
    wetFresnelF0: 0.035,
    wetFresnelPow: 3.6,
    /** Closed-form dual-lobe cuticle broad & sharp glint reflectance scales. */
    broadWeight: 0.012,
    glintWeight: 0.018,
    /** Grazing wet clearcoat sheen weight. */
    clearcoatWeight: 0.035,
  },
  /**
   * Forward screen-space derivative Geometric Specular AA (0 extra textures / 0 extra samplers).
   * Adapted from @gokayfem (gokayfem/shader-skills: specular_aa.wgsl, MIT; Toksvig 2005; Kaplanyan et al. 2016).
   */
  specularAA: {
    /** Upper variance cap added to alpha^4 so rough materials never wash out into flat diffuse. */
    most: 0.18,
    /** Relative view-depth gradient gate to suppress silhouette derivative spikes. */
    depthShare: 0.03,
    /** Multiplier on (|dFdx(n)|^2 + |dFdy(n)|^2) mapping 2x2 quad spread to 2 * variance. */
    varianceScale: 0.5,
  },
});

export type Lookdev = typeof LOOKDEV;

/** Cap on Geometric Specular AA alpha^4 variance (Toksvig 2005; Kaplanyan et al. 2016; gokayfem/shader-skills, MIT). */
export const SPECULAR_AA_MOST = LOOKDEV.specularAA.most;

const F = LOOKDEV.fur, S = LOOKDEV.soil, K = LOOKDEV.skin, E = LOOKDEV.eye, M = LOOKDEV.mouth;
const GH = LOOKDEV.guardHair, AA = LOOKDEV.specularAA;
const clamp = (x: number, a: number, b: number) => x < a ? a : x > b ? b : x;
const sat = (x: number) => clamp(x, 0, 1);
export function smoothstep(a: number, b: number, x: number): number { const t = sat((x - a) / (b - a)); return t * t * (3 - 2 * t); }

// ---------------------------------------------------------------------------------------------------------------
// Fur

/** Inputs to evaluateFurLobes. Reuse one object. Directions are unit and in one frame. */
export interface FurInput {
  /** Flow tangent, root to tip. */
  tx: number; ty: number; tz: number;
  nx: number; ny: number; nz: number;
  /** Toward the light and toward the eye. */
  lx: number; ly: number; lz: number;
  vx: number; vy: number; vz: number;
  /** Position along the strand: 0 root, 1 tip. */
  along: number;
  /** Baked ambient occlusion, 1 open. */
  ao: number;
  /** Coat albedo, P0.rgb. */
  r: number; g: number; b: number;
  /** P2.x: −1 sleek .. 1 on end. */
  coat: number;
  /** P10.x, 0..1. */
  wet: number;
}
export interface FurLobes {
  /** Albedo after wetting. */
  albedoR: number; albedoG: number; albedoB: number;
  primaryRoughness: number; secondaryRoughness: number;
  clumpContrast: number;
  /** Multiplier from the cavity term: 1 means no darkening. Exactly 1 at the tip. */
  cavity: number;
  /** Reflectance per channel of each term, cavity applied. R is white, so one number. */
  R: number;
  trtR: number; trtG: number; trtB: number;
  ttR: number; ttG: number; ttB: number;
  diffR: number; diffG: number; diffB: number;
  totalR: number; totalG: number; totalB: number;
}
export function createFurInput(): FurInput {
  return { tx: 0, ty: 1, tz: 0, nx: 0, ny: 0, nz: 1, lx: 0, ly: 0, lz: 1, vx: 0, vy: 0, vz: 1, along: 0.5, ao: 1, r: 0.1, g: 0.08, b: 0.06, coat: 0, wet: 0 };
}
export function createFurLobes(): FurLobes {
  return {
    albedoR: 0, albedoG: 0, albedoB: 0, primaryRoughness: 0, secondaryRoughness: 0, clumpContrast: 1, cavity: 1,
    R: 0, trtR: 0, trtG: 0, trtB: 0, ttR: 0, ttG: 0, ttB: 0, diffR: 0, diffG: 0, diffB: 0, totalR: 0, totalG: 0, totalB: 0,
  };
}

/** Kajiya–Kay exponent for a lobe roughness. */
export function furExponent(roughness: number): number {
  const r = Math.max(roughness, 1e-3);
  return clamp(2 / (r * r) - 2, F.exponentMin, F.exponentMax);
}
/** Wet fur scalars: albedo factor, primary roughness factor, clump contrast. */
export function wetFactors(wet: number, out: Float64Array): Float64Array {
  const w = sat(wet);
  out[0] = 1 - F.wetAlbedo * w; out[1] = 1 - F.wetRoughness * w; out[2] = 1 + F.wetClump * w;
  return out;
}
/**
 * Root-only cavity multiplier: 1 − strength · clumpContrast · (1 − ao) · rootMask, where rootMask falls from 1 at
 * the root to exactly 0 at cavityRootEnd and stays 0 to the tip.
 */
export function furCavity(along: number, ao: number, wet: number): number {
  const rootMask = 1 - smoothstep(0, F.cavityRootEnd, sat(along));
  if (rootMask === 0) return 1;
  return sat(1 - F.cavityStrength * (1 + F.wetClump * sat(wet)) * (1 - sat(ao)) * rootMask);
}

/**
 * Reference fur reflectance. Each lobe shape is in [0, 1] and the weights sum to 1, so R + TRT + TT + diffuse ≤ 1 per
 * channel for any input. Kajiya–Kay form (WebGL2 and Smooth); the WebGPU High Marschner split uses the same weights,
 * shifts and wet rules.
 */
export function evaluateFurLobes(f: FurInput, out: FurLobes): FurLobes {
  const wet = sat(f.wet), dark = 1 - F.wetAlbedo * wet;
  const ar = sat(f.r) * dark, ag = sat(f.g) * dark, ab = sat(f.b) * dark;
  out.albedoR = ar; out.albedoG = ag; out.albedoB = ab;
  const pRough = F.primaryRoughness * (1 - F.wetRoughness * wet);
  const sRough = F.secondaryRoughness;
  out.primaryRoughness = pRough;
  out.secondaryRoughness = sRough;
  out.clumpContrast = 1 + F.wetClump * wet;
  const rootMask = 1 - smoothstep(0, F.cavityRootEnd, sat(f.along));
  const cavity = out.cavity = rootMask === 0 ? 1 : sat(1 - F.cavityStrength * (1 + F.wetClump * wet) * (1 - sat(f.ao)) * rootMask);

  let hx = f.lx + f.vx, hy = f.ly + f.vy, hz = f.lz + f.vz;
  const hl = Math.sqrt(hx * hx + hy * hy + hz * hz) || 1;
  hx /= hl; hy /= hl; hz /= hl;
  const nl = f.nx * f.lx + f.ny * f.ly + f.nz * f.lz;
  const lit = sat((nl + F.wrap) / (1 + F.wrap));
  const spec = 1 - F.coatSpecLoss * sat(f.coat);

  // Inlined Kajiya-Kay lobes avoid float-argument boxing across calls in V8 hot loops.
  const pr = pRough > 1e-3 ? pRough : 1e-3;
  const pExp = clamp(2 / (pr * pr) - 2, F.exponentMin, F.exponentMax);
  const ptx = f.tx + F.primaryShift * f.nx, pty = f.ty + F.primaryShift * f.ny, ptz = f.tz + F.primaryShift * f.nz;
  const pLen = Math.sqrt(ptx * ptx + pty * pty + ptz * ptz) || 1;
  const pTh = (ptx * hx + pty * hy + ptz * hz) / pLen;
  const primary = Math.pow(Math.sqrt(Math.max(0, 1 - pTh * pTh)), pExp);

  const sr = sRough > 1e-3 ? sRough : 1e-3;
  const sExp = clamp(2 / (sr * sr) - 2, F.exponentMin, F.exponentMax);
  const stx = f.tx + F.secondaryShift * f.nx, sty = f.ty + F.secondaryShift * f.ny, stz = f.tz + F.secondaryShift * f.nz;
  const sLen = Math.sqrt(stx * stx + sty * sty + stz * stz) || 1;
  const sTh = (stx * hx + sty * hy + stz * hz) / sLen;
  const secondary = Math.pow(Math.sqrt(Math.max(0, 1 - sTh * sTh)), sExp);

  const tintR = 1 + F.trtTint * (ar - 1), tintG = 1 + F.trtTint * (ag - 1), tintB = 1 + F.trtTint * (ab - 1);
  // Forward transmission: light from behind the strand toward the eye, strongest at the silhouette.
  const back = Math.max(0, -(f.lx * f.vx + f.ly * f.vy + f.lz * f.vz));
  const nv = Math.abs(f.nx * f.vx + f.ny * f.vy + f.nz * f.vz);
  const tt = F.weightTT * Math.pow(back, F.ttExponent) * (1 - nv);
  const wd = 1 - F.weightR - F.weightTRT - F.weightTT;

  out.R = F.weightR * spec * primary * lit * cavity;
  const trt = F.weightTRT * spec * secondary * lit * cavity;
  out.trtR = trt * tintR; out.trtG = trt * tintG; out.trtB = trt * tintB;
  out.ttR = tt * tintR * cavity; out.ttG = tt * tintG * cavity; out.ttB = tt * tintB * cavity;
  const d = wd * lit * cavity;
  out.diffR = d * ar; out.diffG = d * ag; out.diffB = d * ab;
  out.totalR = out.R + out.trtR + out.ttR + out.diffR;
  out.totalG = out.R + out.trtG + out.ttG + out.diffG;
  out.totalB = out.R + out.trtB + out.ttB + out.diffB;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Mud and dust

/**
 * Soil masks for a surface point `height` metres above the feet with baked `curvature` (0.5 flat), for an animal of
 * morph.size `size` carrying P10.y mud and P10.z dust. Writes [mud, dust] in [0, 1]; both exactly 0 when the row
 * holds 0.
 */
export function soilMasks(height: number, curvature: number, mud: number, dust: number, size: number, out: Float64Array): Float64Array {
  const m = sat(mud), d = sat(dust), s = Math.max(size, 1e-3);
  const concave = sat((S.curvatureFlat - curvature) / S.curvatureFlat), h = height / s;
  out[0] = m === 0 ? 0 : m * (1 - smoothstep(S.mudHeight * m - S.feather, S.mudHeight * m + S.feather, h))
    * (1 - S.mudCurvatureGain + S.mudCurvatureGain * concave);
  out[1] = d === 0 ? 0 : d * (1 - smoothstep(S.dustHeight * d - S.feather, S.dustHeight * d + S.feather, h))
    * (1 - S.dustCurvatureGain + S.dustCurvatureGain * concave);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Skin

export interface SkinSSS {
  /** Diffusion table coordinates. */
  u: number; v: number;
  /** Pre-integrated diffuse per channel (analytic stand-in for the table), × albedo / π in the caller. */
  diffR: number; diffG: number; diffB: number;
  /** Thin-part transmission per channel, fraction of incident key light. */
  transR: number; transG: number; transB: number;
}
export function createSkinSSS(): SkinSSS { return { u: 0, v: 0, diffR: 0, diffG: 0, diffB: 0, transR: 0, transG: 0, transB: 0 }; }

/** Diffusion table coordinates for (N·L, curvature in 1/m). */
export function skinLutUV(nl: number, curvature: number, out: Float64Array): Float64Array {
  out[0] = sat(nl * 0.5 + 0.5); out[1] = sat(curvature * K.curvatureScale);
  return out;
}

/**
 * Reference skin diffusion. Each channel wraps past the terminator by scatterWrap × v (red furthest), renormalized
 * so a fully lit point is 1 in every channel. Transmission through a part `thickness` metres thick, lit from behind.
 */
export function evalSkinSSS(nl: number, curvature: number, thickness: number, out: SkinSSS): SkinSSS {
  out.u = sat(nl * 0.5 + 0.5);
  const v = out.v = sat(curvature * K.curvatureScale);
  const w0 = K.scatterWrap[0] * v, w1 = K.scatterWrap[1] * v, w2 = K.scatterWrap[2] * v;
  out.diffR = sat((nl + w0) / (1 + w0)); out.diffG = sat((nl + w1) / (1 + w1)); out.diffB = sat((nl + w2) / (1 + w2));
  const back = sat((-nl + K.transmissionWrap) / (1 + K.transmissionWrap)), t = Math.max(0, thickness);
  out.transR = K.transmission * back * Math.exp(-t / K.meanFreePath[0]);
  out.transG = K.transmission * back * Math.exp(-t / K.meanFreePath[1]);
  out.transB = K.transmission * back * Math.exp(-t / K.meanFreePath[2]);
  return out;
}

function ggx(nh: number, r: number) { const a2 = r * r * r * r, d = nh * nh * (a2 - 1) + 1; return a2 / (Math.PI * d * d); }
/** Two GGX lobes with Schlick Fresnel and a Smith-correlated visibility term; returns the specular BRDF × N·L. */
export function skinSpecular(nh: number, nl: number, nv: number, vh: number): number {
  if (nl <= 0 || nv <= 0) return 0;
  const f = K.f0 + (1 - K.f0) * Math.pow(1 - sat(vh), 5);
  let s = 0;
  for (let i = 0; i < 2; i++) {
    const r = K.specRoughness[i], a2 = r * r * r * r;
    const vis = 0.5 / (nl * Math.sqrt(nv * nv * (1 - a2) + a2) + nv * Math.sqrt(nl * nl * (1 - a2) + a2));
    s += K.specWeight[i] * ggx(sat(nh), r) * vis;
  }
  return s * f * nl;
}

// ---------------------------------------------------------------------------------------------------------------
// Eyes

/** Eye-local frame: the iris plane is z = 0, the optical axis +Z toward the viewer. */
export interface EyeInput {
  /** Point on the cornea in iris radii (|p| ≤ 1 covers the iris). */
  px: number; py: number;
  /** Unit direction from the cornea toward the eye of the viewer (+Z is straight on). */
  vx: number; vy: number; vz: number;
  /** P12 pupil ratio for this eye (0 = default). */
  pupil: number;
  /** P13.x iris tone. */
  tone: number;
}
export interface EyeSample {
  /** Refracted hit on the iris plane in iris radii, inside the unit disc. */
  u: number; v: number; r: number;
  /** True when the refracted ray would have left the iris and was held at the limbus. */
  clamped: boolean;
  pupil: number;
  /** 1 inside the pupil, else 0. */
  inPupil: number;
  /** Limbal ring multiplier, 1 at the centre. */
  limbal: number;
  /** Iris colour with the limbal ring, black in the pupil. */
  irisR: number; irisG: number; irisB: number;
  /** Refracted direction inside the cornea. */
  dx: number; dy: number; dz: number;
}
export function createEyeInput(): EyeInput { return { px: 0, py: 0, vx: 0, vy: 0, vz: 1, pupil: 0, tone: 0 }; }
export function createEyeSample(): EyeSample {
  return { u: 0, v: 0, r: 0, clamped: false, pupil: E.pupilDefault, inPupil: 1, limbal: 1, irisR: 0, irisG: 0, irisB: 0, dx: 0, dy: 0, dz: -1 };
}
/** Pupil ratio from P12: the default at 0, else clamped to [pupilMin, pupilMax]. */
export function pupilRatio(p12: number): number { return p12 > 0 ? clamp(p12, E.pupilMin, E.pupilMax) : E.pupilDefault; }
/** Sclera albedo from P13.y, never above scleraMax. */
export function scleraAlbedo(p13y: number): number { return E.scleraMin + (E.scleraMax - E.scleraMin) * sat(p13y); }

/**
 * Analytic corneal refraction onto the iris plane. The cornea is a sphere of corneaRadius whose apex is chamberDepth
 * above the iris; the view ray refracts into it at IOR 1.376 and is followed to z = 0. A hit beyond the iris (grazing
 * views) is held on the limbus, so the result is always inside the unit disc.
 */
export function evalEyeRefraction(e: EyeInput, out: EyeSample): EyeSample {
  const R = E.corneaRadius, ir = E.irisRadius, cz = E.chamberDepth - R;
  let x = e.px * ir, y = e.py * ir;
  const rr = x * x + y * y;
  if (rr > R * R * 0.999) { const k = Math.sqrt(R * R * 0.999 / rr); x *= k; y *= k; }
  const z = cz + Math.sqrt(Math.max(0, R * R - x * x - y * y));
  const nx = x / R, ny = y / R, nz = (z - cz) / R;
  // Incident direction is −V; refract with eta = 1 / ior (air into cornea, never total internal reflection).
  const vl = Math.sqrt(e.vx * e.vx + e.vy * e.vy + e.vz * e.vz) || 1, ix = -e.vx / vl, iy = -e.vy / vl, iz = -e.vz / vl;
  const eta = 1 / E.ior, ci = -(nx * ix + ny * iy + nz * iz);
  const k = 1 - eta * eta * (1 - ci * ci);
  const a = eta * ci - Math.sqrt(Math.max(0, k));
  let dx = eta * ix + a * nx, dy = eta * iy + a * ny, dz = eta * iz + a * nz;
  const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  dx /= dl; dy /= dl; dz /= dl;
  out.dx = dx; out.dy = dy; out.dz = dz;
  let hx: number, hy: number, clamped = false;
  if (dz < -1e-9) { const t = -z / dz; hx = (x + t * dx) / ir; hy = (y + t * dy) / ir; }
  else { hx = dx; hy = dy; clamped = true; }   // parallel to the plane: toward the limbus along its direction
  let r = Math.sqrt(hx * hx + hy * hy);
  if (r > 1 || clamped) { const s = r > 0 ? 1 / r : 0; hx *= s; hy *= s; r = r > 0 ? 1 : 0; clamped = true; }
  out.u = hx; out.v = hy; out.r = r; out.clamped = clamped;
  const pupil = out.pupil = pupilRatio(e.pupil);
  const inPupil = out.inPupil = r < pupil ? 1 : 0;
  const limbal = out.limbal = 1 - E.limbalDarkening * smoothstep(1 - E.limbalWidth, 1, r);
  const t = sat(e.tone), shade = (1 - inPupil) * limbal;
  out.irisR = (E.irisDark[0] + (E.irisLight[0] - E.irisDark[0]) * t) * shade;
  out.irisG = (E.irisDark[1] + (E.irisLight[1] - E.irisDark[1]) * t) * shade;
  out.irisB = (E.irisDark[2] + (E.irisLight[2] - E.irisDark[2]) * t) * shade;
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Mouth

/** Mouth aperture in [0, 1] from w22 (AU26 jaw drop) and w13 (AU25 lips part). Exactly 0 with both at 0. */
export function mouthAperture(w22: number, w13: number): number {
  return sat(M.jawWeight * sat(w22) + M.lipsWeight * sat(w13));
}
/**
 * Light reaching a point inside the oral cavity (teeth, gums, tongue, inner cheeks), as a multiplier on every light
 * term. `depth` 0 at the lips, 1 at the back. Exactly 0 everywhere inside when the mouth is closed.
 */
export function evalMouthOcclusion(w22: number, w13: number, depth: number): number {
  const a = mouthAperture(w22, w13);
  if (a === 0) return 0;
  return sat(Math.pow(a, M.apertureExponent) * (1 - M.depthFalloff * sat(depth) * (1 - a)));
}

// ---------------------------------------------------------------------------------------------------------------
// MIT Dark Eumelanin Guard-Hair, Wet-Coat Transition & Geometric Specular AA
// Adapted from @gokayfem (gokayfem/glsl-studies & gokayfem/shader-skills, MIT). Zero per-frame allocation.

/**
 * Chiang et al. 2016 pigment absorption mapping (`fibrePigment`, 07_wild_boar_shoulder.glsl, MIT @gokayfem):
 *   k = 5.969 - 0.215*beta + 2.532*beta^2 - 10.73*beta^3 + 5.574*beta^4
 *   sigma = (ln(clamp(c, 1e-4, 0.999)) / k)^2
 * Writes [sigmaR, sigmaG, sigmaB] into `out` (length >= 3) and returns `out`.
 */
export function fibrePigment(r: number, g: number, b: number, beta: number, out: Float64Array): Float64Array {
  const bt = clamp(beta, 0.05, 1.0), b2 = bt * bt;
  const k = 5.969 - 0.215 * bt + 2.532 * b2 - 10.73 * b2 * bt + 5.574 * b2 * b2;
  const invK = 1 / Math.max(k, 0.1);
  const qr = Math.log(clamp(r, 1e-4, 0.999)) * invK;
  const qg = Math.log(clamp(g, 1e-4, 0.999)) * invK;
  const qb = Math.log(clamp(b, 1e-4, 0.999)) * invK;
  out[0] = qr * qr; out[1] = qg * qg; out[2] = qb * qb;
  return out;
}

/**
 * Closed-form coarse dark guard-hair dual-lobe shifted cuticle sheen (07_wild_boar_shoulder.glsl, MIT @gokayfem):
 *   r = dot(H, T) + 0.04
 *   out[0] = exp(-0.5 * (r / beta)^2)     broad longitudinal cuticle lobe
 *   out[1] = exp(-(r / 0.053)^2)          crisp secondary narrow glint
 * Writes [broad, glint] into `out` (length >= 2) and returns `out`.
 */
export function guardHairSheen(ht: number, beta: number, out: Float64Array): Float64Array {
  const r = ht + GH.cuticleShift;
  const u = r / Math.max(beta, 1e-3);
  const g = r / GH.secondaryGlint;
  out[0] = Math.exp(-0.5 * u * u);
  out[1] = Math.exp(-(g * g));
  return out;
}

/**
 * Decoupled wet pelage state (08_sea_otter_coat.glsl, MIT @gokayfem):
 *   out[0] clumpAmt        = smoothstep(0.0, 0.90, wet)
 *   out[1] sheenAmt        = smoothstep(0.10, 1.0, wet)
 *   out[2] loftScale       = mix(1.0, 0.84, wet)            (16% rain loft compression)
 *   out[3] filmAlbedoScale = 1 - 0.63 * sheenAmt            (wet film darkening)
 *   out[4] beta            = mix(0.28, 0.095, sheenAmt)     (dry velvet -> wet grazing clearcoat)
 *   out[5] wetFresnel      = (0.035 + 0.965 * (1 - nv)^3.6) * sheenAmt
 * Writes 6 floats into `out` and returns `out`. Exactly neutral at wet = 0: [0, 0, 1, 1, 0.28, 0].
 */
export function wetPelageState(wet: number, nv: number, out: Float64Array): Float64Array {
  const w = sat(wet);
  const clumpAmt = smoothstep(0, GH.clumpEnd, w);
  const sheenAmt = smoothstep(GH.sheenStart, 1, w);
  out[0] = clumpAmt;
  out[1] = sheenAmt;
  out[2] = 1 - GH.loftCompress * w;
  out[3] = 1 - GH.filmDarken * sheenAmt;
  out[4] = GH.betaDry + (GH.betaWet - GH.betaDry) * sheenAmt;
  const fresnel = GH.wetFresnelF0 + (1 - GH.wetFresnelF0) * Math.pow(1 - sat(nv), GH.wetFresnelPow);
  out[5] = fresnel * sheenAmt;
  return out;
}

/**
 * Forward Geometric Specular AA roughness filter (Toksvig 2005; Kaplanyan et al. 2016; gokayfem/shader-skills, MIT):
 *   alpha = roughness^2
 *   variance = clamp(0.5 * (|dFdx(n)|^2 + |dFdy(n)|^2), 0, 0.5) * silhouetteWeight
 *   aaRoughness = sqrt(sqrt(alpha^4 + min(2 * variance, SPECULAR_AA_MOST)))
 * Pure, zero allocation, 0 textures / 0 samplers. Identity when dnxSqPlusDnySq === 0.
 */
export function specularAARoughness(roughness: number, dnxSqPlusDnySq: number, silhouetteWeight = 1): number {
  const r = clamp(roughness, 0.04, 1.0);
  const alpha = r * r, a4 = alpha * alpha;
  const variance = clamp(AA.varianceScale * Math.max(0, dnxSqPlusDnySq), 0, 0.5) * sat(silhouetteWeight);
  return clamp(Math.sqrt(Math.sqrt(a4 + Math.min(2 * variance, AA.most))), r, 1.0);
}

// ---------------------------------------------------------------------------------------------------------------
// Shader constant blocks

const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
/** A float literal both GLSL ES 3.0 and WGSL accept as a float: always with a decimal point or exponent. */
export function floatLiteral(x: number): string {
  if (!Number.isFinite(x)) throw new Error(`lookdev constant is not finite: ${x}`);
  const s = String(x);
  return /[.e]/.test(s) ? s : `${s}.0`;
}
function flatten(prefix: string, o: object, emit: (name: string, v: number | readonly number[]) => void) {
  for (const [k, v] of Object.entries(o)) {
    const name = `${prefix}_${snake(k)}`;
    if (typeof v === 'number') emit(name, v);
    else if (Array.isArray(v)) emit(name, v as readonly number[]);
    else flatten(name, v as object, emit);
  }
}
/** Every LOOKDEV number as GLSL `const` declarations, named LD_<GROUP>_<NAME>. Build-time only. */
export function lookdevGLSL(): string {
  const lines: string[] = [];
  flatten('LD', LOOKDEV, (n, v) => lines.push(typeof v === 'number'
    ? `const float ${n} = ${floatLiteral(v)};`
    : `const vec${v.length} ${n} = vec${v.length}(${v.map(floatLiteral).join(', ')});`));
  return lines.join('\n');
}
/** Every LOOKDEV number as WGSL `const` declarations, same names. Build-time only. */
export function lookdevWGSL(): string {
  const lines: string[] = [];
  flatten('LD', LOOKDEV, (n, v) => lines.push(typeof v === 'number'
    ? `const ${n}: f32 = ${floatLiteral(v)};`
    : `const ${n}: vec${v.length}f = vec${v.length}f(${v.map(floatLiteral).join(', ')});`));
  return lines.join('\n');
}
