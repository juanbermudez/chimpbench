import * as T from 'three/webgpu';
import {
  cameraPosition, dFdx, dFdy, float, Fn, instancedBufferAttribute, interleavedGradientNoise, mat3, mix,
  positionGeometry, property, screenCoordinate, smoothstep, texture, varying, vec2, vec3, vec4, wgslFn,
} from 'three/tsl';
import type { LightBridge } from './env-passes';
import { tslSafeSurfaceNormal } from './tsl-specular-aa';
import { tslTreeBend } from './tsl-wind-bend';

// Wave E3 far crowns: 12 prebaked full-sphere octahedral archetypes drawn as
// camera-facing billboards in the 60–140 m band. Each layer holds an 8 × 8 atlas
// of views baked by Sol's `scripts/assets/kibale-impostors.ts`; every sign, fold
// and channel here follows that bake:
//   view (u, v) is centred on octDecode((u + 0.5) / 8, (v + 0.5) / 8), Y pole;
//   basis: right = cross(|d.y| > 0.9 ? +Z : +Y, d), up = cross(d, right);
//   image x runs along right, image y along −up (row-down);
//   the unit image fills the inner 40/48 (High) or 20/24 (Smooth) texels of
//   each tile, the rest is dilated guard;
//   AC = albedo (sRGB-encoded, sampled linear) + straight coverage;
//   ND = RG octahedral crown-local normal, B = 0.5 − h/2 (h = front height
//   toward the viewer in crown radii), A = baked AO.
// A pixel ray-casts into the three views around the instance's view direction,
// parallax-corrects with the baked height and blends them. Lighting is dynamic
// through the LightBridge. Fragment samplers: AC + ND, plus the bridge's own.

type V2 = T.Node<'vec2'>;
type V3 = T.Node<'vec3'>;
type V4 = T.Node<'vec4'>;
type F = T.Node<'float'>;
type M4 = T.Node<'mat4'>;

/** World-space trunk base (x, y, z), followed by total tree height. */
export type TreeWindAnchor = readonly [number, number, number, number];
export interface TreeWind {
  readonly direction: V2;
  readonly strength: F;
}

/** Both LODs sample the same samplerless gust at the trunk's world XZ. */
export function windAtTrunk(root: V2, time: F, wind: TreeWind): V2 {
  const strength = wind.strength.clamp(0,1);
  const phase = root.dot(vec2(.071,.093)).add(time.mul(strength.mul(.35).add(.45)));
  const gust = phase.sin().mul(.35).add(.65);
  return wind.direction.mul(strength.mul(strength).mul(gust));
}

export function treeWindOffset(height: F, anchor: V4, time: F, wind: TreeWind): V3 {
  return tslTreeBend(height.sub(anchor.y),anchor.w,windAtTrunk(anchor.xz,time,wind));
}

const MiB = 1_048_576;
export type ImpostorTier = 'high' | 'smooth';
export const IMPOSTOR_ARCHETYPES = 12;
export const IMPOSTOR_MAPS = 2;
export const IMPOSTOR_MIPS = 4;
export const IMPOSTOR_GRID = 8;
export const IMPOSTOR_BLOCK_BYTES = 16;
export const IMPOSTOR_NEAR_M = 60;
export const IMPOSTOR_FAR_M = 140;
export const IMPOSTOR_HYSTERESIS = 0.1;
export const IMPOSTOR_SIZE: Readonly<Record<ImpostorTier, number>> = { high: 384, smooth: 192 };
/** Texels per view tile and dilated guard texels on each side (Sol bake). */
export const IMPOSTOR_TILE: Readonly<Record<ImpostorTier, number>> = { high: 48, smooth: 24 };
export const IMPOSTOR_GUARD: Readonly<Record<ImpostorTier, number>> = { high: 4, smooth: 2 };
export const IMPOSTOR_CAP_BYTES: Readonly<Record<ImpostorTier, number>> = { high: 4.5 * MiB, smooth: 1.5 * MiB };
/** Uncompressed procedural fallback edge. 128² RGBA8 × 24 layers, one mip, fits the Smooth cap exactly. */
export const IMPOSTOR_FALLBACK_SIZE = 128;
export const IMPOSTOR_FALLBACK_GUARD = 1;
/** Up-axis switch of the bake basis. */
export const IMPOSTOR_POLE_Y = 0.9;
/** Fraction of intercepted diffuse energy the wrapped back lobe may take, scaled by 1 − thickness. */
export const CROWN_BACK_SHARE = 0.35;
/** Backscatter thickness. Decoupled from ND.A, which is baked AO. */
export const CROWN_THICKNESS = 0.45;
export const CROWN_BACK_TINT = [1.12, 1.08, 0.62] as const;

/** Σ ceil(w/4)·ceil(h/4)·blockBytes·layers over the mip chain (E/1 ledger rule). */
export function compressedArrayBytes(size: number, layers: number, mips: number, blockBytes = IMPOSTOR_BLOCK_BYTES): number {
  let total = 0;
  for (let m = 0; m < mips; m++) {
    const s = Math.max(1, size >> m);
    total += Math.ceil(s / 4) * Math.ceil(s / 4) * blockBytes * layers;
  }
  return total;
}
export function impostorBytes(tier: ImpostorTier): number {
  return compressedArrayBytes(IMPOSTOR_SIZE[tier], IMPOSTOR_ARCHETYPES * IMPOSTOR_MAPS, IMPOSTOR_MIPS);
}
export function fallbackImpostorBytes(size = IMPOSTOR_FALLBACK_SIZE): number {
  return size * size * 4 * IMPOSTOR_ARCHETYPES * IMPOSTOR_MAPS;
}

// ---------------------------------------------------------------------------
// Pure octahedral Y-pole mapping. The WGSL below is a line-by-line twin.
// ---------------------------------------------------------------------------

type Out = { [index: number]: number };
const signNZ = (v: number) => (v >= 0 ? 1 : -1);

/** p = v.xz / |v|₁, lower hemisphere folded by (1 − |p.yx|)·signNonZero(p), mapped to [0, 1]. */
export function octEncodeY(x: number, y: number, z: number, out: Out): Out {
  const l1 = Math.abs(x) + Math.abs(y) + Math.abs(z) || 1;
  let px = x / l1, pz = z / l1;
  if (y < 0) {
    const ax = px;
    px = (1 - Math.abs(pz)) * signNZ(ax);
    pz = (1 - Math.abs(ax)) * signNZ(pz);
  }
  out[0] = 0.5 + 0.5 * px;
  out[1] = 0.5 + 0.5 * pz;
  return out;
}
export function octDecodeY(u: number, v: number, out: Out): Out {
  let px = u * 2 - 1, pz = v * 2 - 1;
  const y = 1 - Math.abs(px) - Math.abs(pz);
  if (y < 0) {
    const ax = px;
    px = (1 - Math.abs(pz)) * signNZ(ax);
    pz = (1 - Math.abs(ax)) * signNZ(pz);
  }
  const l = Math.sqrt(px * px + y * y + pz * pz) || 1;
  out[0] = px / l; out[1] = y / l; out[2] = pz / l;
  return out;
}
/** Mirror a coordinate that left [0, 1]² back across the octahedral seam. */
export function foldOct01(u: number, v: number, out: Out): Out {
  if (u < 0) { u = -u; v = 1 - v; } else if (u > 1) { u = 2 - u; v = 1 - v; }
  if (v < 0) { v = -v; u = 1 - u; } else if (v > 1) { v = 2 - v; u = 1 - u; }
  out[0] = Math.min(1, Math.max(0, u));
  out[1] = Math.min(1, Math.max(0, v));
  return out;
}

const G = IMPOSTOR_GRID, GM = IMPOSTOR_GRID - 1;
/**
 * Fold a neighbour index that left the 8 × 8 grid back over the octahedral
 * edge: reflect it and reverse the other index. Corners fold both axes.
 */
export function foldCell(ix: number, iy: number, out: Out): Out {
  if (ix < 0) { ix = -ix - 1; iy = GM - iy; } else if (ix > GM) { ix = 2 * G - 1 - ix; iy = GM - iy; }
  if (iy < 0) { iy = -iy - 1; ix = GM - ix; } else if (iy > GM) { iy = 2 * G - 1 - iy; ix = GM - ix; }
  out[0] = ix; out[1] = iy;
  return out;
}

const blendFold = [0, 0];
/**
 * View centres sit at (k + 0.5)/8. Find the cell triangle around (u, v) with
 * g = 8·uv − 0.5, fold out-of-grid corners, and write
 * [ix0, iy0, ix1, iy1, ix2, iy2, w0, w1, w2] with Σw = 1 (w0 = 1 on a centre).
 */
export function viewBlend(u: number, v: number, out: Out): Out {
  const gx = Math.min(1, Math.max(0, u)) * G - 0.5, gy = Math.min(1, Math.max(0, v)) * G - 0.5;
  const cx = Math.floor(gx), cy = Math.floor(gy), fx = gx - cx, fy = gy - cy;
  const lower = fx + fy <= 1;
  const ax = lower ? cx : cx + 1, ay = lower ? cy : cy + 1;
  foldCell(ax, ay, blendFold); out[0] = blendFold[0]; out[1] = blendFold[1];
  foldCell(cx + 1, cy, blendFold); out[2] = blendFold[0]; out[3] = blendFold[1];
  foldCell(cx, cy + 1, blendFold); out[4] = blendFold[0]; out[5] = blendFold[1];
  out[6] = lower ? 1 - fx - fy : fx + fy - 1;
  out[7] = lower ? fx : 1 - fy;
  out[8] = lower ? fy : 1 - fx;
  return out;
}
export function frameDirection(ix: number, iy: number, out: Out): Out {
  return octDecodeY((ix + 0.5) / G, (iy + 0.5) / G, out);
}
/** Bake basis: right = cross(up0, d), up = cross(d, right), up0 = +Z when |d.y| > 0.9. Writes right then up. */
export function frameBasis(dx: number, dy: number, dz: number, out: Out): Out {
  const pole = Math.abs(dy) > IMPOSTOR_POLE_Y;
  const ux = 0, uy = pole ? 0 : 1, uz = pole ? 1 : 0;
  let rx = uy * dz - uz * dy, ry = uz * dx - ux * dz, rz = ux * dy - uy * dx;
  const l = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
  rx /= l; ry /= l; rz /= l;
  let px = dy * rz - dz * ry, py = dz * rx - dx * rz, pz = dx * ry - dy * rx;
  const m = Math.sqrt(px * px + py * py + pz * pz) || 1;
  px /= m; py /= m; pz /= m;
  out[0] = rx; out[1] = ry; out[2] = rz; out[3] = px; out[4] = py; out[5] = pz;
  return out;
}

const scratchDir = new Float64Array(3), scratchBasis = new Float64Array(6);
/**
 * Cast the crown-local ray o + r·t into view (ix, iy) at front height h (crown
 * radii toward that view). Writes [imageU, imageV, valid, inside] in the unit
 * image (x along right, y along −up). Views facing away from the ray are
 * invalid back projections and must get zero weight.
 */
export function frameUV(ox: number, oy: number, oz: number, rx: number, ry: number, rz: number,
                        ix: number, iy: number, h: number, out: Out): Out {
  const d = frameDirection(ix, iy, scratchDir), b = frameBasis(d[0], d[1], d[2], scratchBasis);
  const denom = rx * d[0] + ry * d[1] + rz * d[2];
  const t = (h - (ox * d[0] + oy * d[1] + oz * d[2])) / Math.min(denom, -0.02);
  const hx = ox + rx * t, hy = oy + ry * t, hz = oz + rz * t;
  const u = 0.5 + 0.5 * (hx * b[0] + hy * b[1] + hz * b[2]);
  const v = 0.5 - 0.5 * (hx * b[3] + hy * b[4] + hz * b[5]);
  out[0] = u; out[1] = v;
  out[2] = denom < -0.02 ? 1 : 0;
  out[3] = u >= 0 && u <= 1 && v >= 0 && v <= 1 ? 1 : 0;
  return out;
}
/**
 * Unit image coordinate → coordinate within the tile, kept inside the half-texel
 * limit of the coarsest mip that a trilinear fetch at `lod` touches.
 */
export function tileUV(image: number, tile: number, guard: number, lod: number): number {
  const inner = (tile - 2 * guard) / tile;
  const margin = Math.max(guard, 0.5 * Math.pow(2, Math.ceil(Math.max(0, lod)))) / tile;
  return Math.min(1 - margin, Math.max(margin, guard / tile + Math.min(1, Math.max(0, image)) * inner));
}
/** Height decode of ND.B, used by both parallax and hit reconstruction. */
export const decodeHeight = (b: number) => 1 - 2 * b;

// Copyright (c) 2026 gokayfem, MIT License — gokayfem/shader-skills & gokayfem/glsl-studies
// Depth-coherent octahedral blend adapted from glsl-studies' juniper views.
const CROWN_DEPTH_FALLOFF = 2.2;
const CROWN_DEPTH_FLOOR = 0.12;
const CROWN_DEPTH_COHERENT_SHARE = 0.88;
// ND.B decodes to [-1, 1]. Use a lower sentinel when finding the frontmost hit.
const MIN_DECODED_HEIGHT = -1;
const MAX_DECODED_HEIGHT = 1;
const INACTIVE_HEIGHT = -2;
const MIN_WEIGHT_SUM = 1e-4;
const MIN_HIT_SUM = 1e-3;
const COVERAGE_CUTOFF = 0.5;
type ThreeViews = readonly [number, number, number];

/** Reference for depth-coherent attributes. Validity includes triangle, projection and alpha. */
export function crownDepthWeights(heights: ThreeViews, validity: ThreeViews) {
  const usable = heights.map((h, i) => validity[i] > 0 && h >= MIN_DECODED_HEIGHT && h <= MAX_DECODED_HEIGHT);
  const activeHeights = heights.map((h, i) => usable[i] ? h : INACTIVE_HEIGHT);
  const hMax = Math.max(...activeHeights);
  return activeHeights.map((h, i) => usable[i]
    ? validity[i] * (CROWN_DEPTH_FLOOR + CROWN_DEPTH_COHERENT_SHARE * Math.exp(-Math.max(0, hMax - h) * CROWN_DEPTH_FALLOFF))
    : 0);
}

/** Reference for the cutout before fade dither. Heights default to three equally deep hits. */
export function crownCoverage(projection: ThreeViews, alpha: ThreeViews, heights: ThreeViews = [0, 0, 0]) {
  const validity = [projection[0] * alpha[0], projection[1] * alpha[1], projection[2] * alpha[2]] as const;
  const coverage = (validity[0] + validity[1] + validity[2]) / Math.max(projection[0] + projection[1] + projection[2], MIN_WEIGHT_SUM);
  const [w0, w1, w2] = crownDepthWeights(heights, validity);
  return { coverage, keep: coverage >= COVERAGE_CUTOFF && w0 + w1 + w2 > MIN_HIT_SUM };
}

const depthWeightsFn = wgslFn(`
fn crownDepthWeights(heights: vec3f, validity: vec3f) -> vec3f {
  let positive = validity > vec3f(0.0);
  let lower = heights >= vec3f(${MIN_DECODED_HEIGHT}.0);
  let upper = heights <= vec3f(${MAX_DECODED_HEIGHT}.0);
  let usable = vec3<bool>(positive.x && lower.x && upper.x, positive.y && lower.y && upper.y, positive.z && lower.z && upper.z);
  let activeWeights = select(vec3f(0.0), validity, usable);
  let activeHeights = select(vec3f(${INACTIVE_HEIGHT}.0), heights, usable);
  let hMax = max(activeHeights.x, max(activeHeights.y, activeHeights.z));
  let depthCoh = exp(-max(vec3f(0.0), vec3f(hMax) - activeHeights) * ${CROWN_DEPTH_FALLOFF});
  return activeWeights * (${CROWN_DEPTH_FLOOR} + ${CROWN_DEPTH_COHERENT_SHARE} * depthCoh);
}`);

/** 0 outside the band, 1 inside, with 10% hysteresis on both edges so a crown never flickers at a boundary. */
export function impostorActive(distance: number, wasActive: boolean): boolean {
  const near = IMPOSTOR_NEAR_M * (wasActive ? 1 - IMPOSTOR_HYSTERESIS : 1 + IMPOSTOR_HYSTERESIS);
  const far = IMPOSTOR_FAR_M * (wasActive ? 1 + IMPOSTOR_HYSTERESIS : 1 - IMPOSTOR_HYSTERESIS);
  return distance >= near && distance <= far;
}
/** Coverage fraction for the crown; L2 geometry and the far ring take the complement on the same stable dither. */
export function impostorFade(distance: number): number {
  const s = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const n = IMPOSTOR_NEAR_M, f = IMPOSTOR_FAR_M, w = IMPOSTOR_HYSTERESIS;
  return s(n * (1 - w), n * (1 + w), distance) * (1 - s(f * (1 - w), f * (1 + w), distance));
}

// ---------------------------------------------------------------------------
// WGSL twins
// ---------------------------------------------------------------------------

const octDecodeFn = wgslFn(`
fn crownOctDecode(e: vec2f) -> vec3f {
  var p=e*2.-1.;
  let y=1.-abs(p.x)-abs(p.y);
  if(y<0.) { p=(1.-abs(p.yx))*select(vec2f(-1.),vec2f(1.),p>=vec2f(0.)); }
  return normalize(vec3f(p.x,y,p.y));
}`);
const octEncodeFn = wgslFn(`
fn crownOctEncode(v: vec3f) -> vec2f {
  var p=v.xz/max(abs(v.x)+abs(v.y)+abs(v.z),.000001);
  if(v.y<0.) { p=(1.-abs(p.yx))*select(vec2f(-1.),vec2f(1.),p>=vec2f(0.)); }
  return p*.5+.5;
}`);
const foldFn = wgslFn(`
fn crownFold(c: vec2f) -> vec2f {
  var x=c.x;
  var y=c.y;
  if(x<0.) { x=-x-1.; y=7.-y; } else if(x>7.) { x=15.-x; y=7.-y; }
  if(y<0.) { y=-y-1.; x=7.-x; } else if(y>7.) { y=15.-y; x=7.-x; }
  return vec2f(x,y);
}`);
// Columns: (ix0,iy0,ix1,iy1), (ix2,iy2,w0,w1), (w2,0,0,0).
const viewBlendFn = wgslFn(`
fn crownViewBlend(e: vec2f) -> mat4x4f {
  let g=clamp(e,vec2f(0.),vec2f(1.))*8.-.5;
  let c=floor(g);
  let f=g-c;
  let b=crownFold(c+vec2f(1.,0.));
  let s=crownFold(c+vec2f(0.,1.));
  if(f.x+f.y<=1.) {
    return mat4x4f(vec4f(crownFold(c),b),vec4f(s,1.-f.x-f.y,f.x),vec4f(f.y,0.,0.,0.),vec4f(0.));
  }
  return mat4x4f(vec4f(crownFold(c+1.),b),vec4f(s,f.x+f.y-1.,1.-f.y),vec4f(1.-f.x,0.,0.,0.),vec4f(0.));
}`, [foldFn as never]);
const frameUVFn = wgslFn(`
fn crownFrameUV(o: vec3f, r: vec3f, cell: vec2f, h: f32) -> vec4f {
  let d=crownOctDecode((cell+.5)/8.);
  let up0=select(vec3f(0.,1.,0.),vec3f(0.,0.,1.),abs(d.y)>.9);
  let right=normalize(cross(up0,d));
  let up=normalize(cross(d,right));
  let denom=dot(r,d);
  let t=(h-dot(o,d))/min(denom,-.02);
  let hit=o+r*t;
  let img=vec2f(.5+.5*dot(hit,right),.5-.5*dot(hit,up));
  let inside=select(0.,1.,all(img>=vec2f(0.)) && all(img<=vec2f(1.)));
  return vec4f(img,select(0.,1.,denom< -.02),inside);
}`, [octDecodeFn as never]);
// Spherical billboard. Columns: world corner, crown-local corner, crown-local
// camera, octahedral view coordinate. Local space is centred, divided by the
// crown radius and unrotated by the tree's yaw so views stay tree-relative.
const billboardFn = wgslFn(`
fn crownBillboard(center: vec3f, radius: f32, cam: vec3f, corner: vec2f, yaw: f32) -> mat4x4f {
  let toCam=cam-center;
  let ray=select(vec3f(0.,0.,1.),toCam,dot(toCam,toCam)>1e-12);
  let v=normalize(ray);
  let up0=select(vec3f(0.,1.,0.),vec3f(0.,0.,1.),abs(v.y)>.999);
  let right=normalize(cross(up0,v));
  let up=cross(v,right);
  let world=center+(right*corner.x+up*corner.y)*radius*1.05;
  let c=cos(yaw);
  let s=sin(yaw);
  let lp=(world-center)/radius;
  let lo=ray/radius;
  let pl=vec3f(c*lp.x-s*lp.z,lp.y,s*lp.x+c*lp.z);
  let ol=vec3f(c*lo.x-s*lo.z,lo.y,s*lo.x+c*lo.z);
  return mat4x4f(vec4f(world,1.),vec4f(pl,0.),vec4f(ol,0.),vec4f(crownOctEncode(normalize(ol)),0.,0.));
}`, [octEncodeFn as never]);
const rotateYFn = wgslFn(`
fn crownToWorld(v: vec3f, yaw: f32) -> vec3f {
  let c=cos(yaw);
  let s=sin(yaw);
  return vec3f(c*v.x+s*v.z,v.y,-s*v.x+c*v.z);
}`);

/** WGSL twins exposed for GPU functional readbacks. */
export const crownWGSL = { octDecode: octDecodeFn, viewBlend: viewBlendFn, frameUV: frameUVFn, depthWeights: depthWeightsFn };

// ---------------------------------------------------------------------------
// Maps
// ---------------------------------------------------------------------------

/**
 * Two array textures with the same 12-layer order. Production uses Sol's
 * layered KTX2 (`crown_384_*` / `crown_192_*`) as CompressedArrayTexture, AC
 * in sRGB so it samples linear; the procedural fallback uses DataArrayTexture.
 */
export interface ImpostorMaps {
  readonly albedoCoverage: T.Texture;
  readonly normalDepth: T.Texture;
  /** Edge of one layer in texels at mip 0. */
  readonly size: number;
  /** Texels per view tile at mip 0 (size / 8). */
  readonly tile: number;
  /** Dilated guard texels on each side of the unit image at mip 0. */
  readonly guard: number;
  readonly mips: number;
  readonly bytes: number;
}
/** Describe Sol's production arrays for a tier. */
export function productionImpostorMaps(tier: ImpostorTier, albedoCoverage: T.Texture, normalDepth: T.Texture): ImpostorMaps {
  return { albedoCoverage, normalDepth, size: IMPOSTOR_SIZE[tier], tile: IMPOSTOR_TILE[tier], guard: IMPOSTOR_GUARD[tier],
    mips: IMPOSTOR_MIPS, bytes: impostorBytes(tier) };
}

function hash32(a: number, b: number, c: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x632be5ab, 0xc2b2ae35) ^ Math.imul(c + 0x27d4eb2f, 0x165667b1);
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12; h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

/** Shape parameters per archetype: ellipsoid radii, lobe count/phase, leaf tone. Deterministic. */
export function archetypeShape(a: number) {
  const r = (k: number) => hash32(a, k, 0x51);
  return {
    rx: 0.82 + 0.16 * r(1), ry: 0.58 + 0.34 * r(2), rz: 0.78 + 0.18 * r(3),
    lobes: 5 + Math.floor(r(4) * 5), phase: r(5) * Math.PI * 2, lump: 0.08 + 0.08 * r(6),
    tone: [0.055 + 0.03 * r(7), 0.10 + 0.05 * r(8), 0.035 + 0.025 * r(9)] as const,
  };
}

/**
 * Bake the procedural fallback by analytic ray casts into lumpy ellipsoids,
 * in Sol's layout and encoding so the runtime treats it like the real atlas.
 */
export function createFallbackImpostorMaps(size = IMPOSTOR_FALLBACK_SIZE, guard = IMPOSTOR_FALLBACK_GUARD): ImpostorMaps {
  const layers = IMPOSTOR_ARCHETYPES, tile = size / G, inner = tile - 2 * guard;
  const ac = new Uint8Array(size * size * 4 * layers), nd = new Uint8Array(size * size * 4 * layers);
  const d = new Float64Array(3), b = new Float64Array(6), e = new Float64Array(2), tt = new Float64Array(2);
  const intersect = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number,
                     rx: number, ry: number, rz: number) => {
    const px = ox / rx, py = oy / ry, pz = oz / rz, qx = dx / rx, qy = dy / ry, qz = dz / rz;
    const A = qx * qx + qy * qy + qz * qz, B = px * qx + py * qy + pz * qz, C = px * px + py * py + pz * pz - 1;
    const disc = B * B - A * C;
    if (disc < 0) return false;
    const s = Math.sqrt(disc);
    tt[0] = (-B - s) / A; tt[1] = (-B + s) / A;
    return true;
  };
  for (let a = 0; a < layers; a++) {
    const shape = archetypeShape(a);
    for (let iy = 0; iy < G; iy++) for (let ix = 0; ix < G; ix++) {
      frameDirection(ix, iy, d);
      frameBasis(d[0], d[1], d[2], b);
      octEncodeY(d[0], d[1], d[2], e);
      const viewX = Math.round(e[0] * 255), viewY = Math.round(e[1] * 255);
      for (let y = 0; y < tile; y++) for (let x = 0; x < tile; x++) {
        const k = ((a * size + iy * tile + y) * size + ix * tile + x) * 4;
        // Guard and empty texels: zero coverage, view-facing normal, back height, open AO (dilation stand-in).
        ac[k] = Math.round(shape.tone[0] * 255); ac[k + 1] = Math.round(shape.tone[1] * 255);
        ac[k + 2] = Math.round(shape.tone[2] * 255); ac[k + 3] = 0;
        nd[k] = viewX; nd[k + 1] = viewY; nd[k + 2] = 255; nd[k + 3] = 255;
        const sx = x - guard, sy = y - guard;
        if (sx < 0 || sy < 0 || sx >= inner || sy >= inner) continue;
        const fu = ((sx + 0.5) / inner) * 2 - 1, fv = 1 - ((sy + 0.5) / inner) * 2;
        const ox = b[0] * fu + b[3] * fv + d[0] * 2, oy = b[1] * fu + b[4] * fv + d[1] * 2, oz = b[2] * fu + b[5] * fv + d[2] * 2;
        let hit = intersect(ox, oy, oz, -d[0], -d[1], -d[2], shape.rx, shape.ry, shape.rz);
        let scale = 1;
        if (hit) {
          // One lump refinement: re-intersect with radii scaled by the lobe field at the first hit.
          const hx = ox - d[0] * tt[0], hy = oy - d[1] * tt[0], hz = oz - d[2] * tt[0];
          const az = Math.atan2(hz, hx), el = Math.atan2(hy, Math.sqrt(hx * hx + hz * hz));
          scale = 1 + shape.lump * Math.sin(shape.lobes * az + shape.phase) * Math.cos(3 * el + shape.phase * 0.5);
          hit = intersect(ox, oy, oz, -d[0], -d[1], -d[2], shape.rx * scale, shape.ry * scale, shape.rz * scale);
        }
        if (!hit || tt[1] <= 0) continue;
        const hx = ox - d[0] * tt[0], hy = oy - d[1] * tt[0], hz = oz - d[2] * tt[0];
        const rx = shape.rx * scale, ry = shape.ry * scale, rz = shape.rz * scale;
        // Ellipsoid gradient, jittered per leaf clump so the crown reads as many facets.
        const j = hash32(a * 4096 + ix * 64 + iy, Math.floor((hx + 2) * 9), Math.floor((hy + 2) * 9) * 64 + Math.floor((hz + 2) * 9));
        let nx = hx / (rx * rx) + (j - 0.5) * 0.5, ny = hy / (ry * ry) + (hash32(j * 1e6, 3, 7) - 0.5) * 0.5, nz = hz / (rz * rz);
        const nl = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        octEncodeY(nx, ny, nz, e);
        const h = hx * d[0] + hy * d[1] + hz * d[2];
        const shell = Math.min(1, Math.sqrt(hx * hx + hy * hy + hz * hz) / Math.max(rx, ry, rz));
        const shade = 0.88 + 0.12 * (j - 0.5);
        ac[k] = Math.round(Math.min(1, shape.tone[0] * shade) * 255);
        ac[k + 1] = Math.round(Math.min(1, shape.tone[1] * shade) * 255);
        ac[k + 2] = Math.round(Math.min(1, shape.tone[2] * shade) * 255);
        ac[k + 3] = 255;
        nd[k] = Math.round(e[0] * 255); nd[k + 1] = Math.round(e[1] * 255);
        nd[k + 2] = Math.round(Math.min(1, Math.max(0, 0.5 - 0.5 * h)) * 255);
        nd[k + 3] = Math.round((0.55 + 0.45 * shell) * 255);
      }
    }
  }
  const make = (data: Uint8Array) => {
    const t = new T.DataArrayTexture(data, size, size, layers);
    t.format = T.RGBAFormat; t.type = T.UnsignedByteType;
    t.magFilter = T.LinearFilter; t.minFilter = T.LinearFilter;
    t.generateMipmaps = false; t.colorSpace = T.NoColorSpace;
    t.wrapS = t.wrapT = T.ClampToEdgeWrapping;
    t.needsUpdate = true;
    return t;
  };
  return { albedoCoverage: make(ac), normalDepth: make(nd), size, tile, guard, mips: 1, bytes: fallbackImpostorBytes(size) };
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

export interface CrownImpostorOptions {
  readonly light: LightBridge;
  readonly maps: ImpostorMaps;
  readonly time: F;
  readonly capacity: number;
  readonly wind?: TreeWind;
}
export interface CrownImpostors {
  readonly mesh: T.Mesh;
  readonly material: T.MeshBasicNodeMaterial;
  readonly capacity: number;
  /**
   * Write one crown. Centre and radius are the bake layer's `center`/`radius`
   * transformed by the tree. No allocation; call commit() after the last write.
   */
  setCrown(i: number, x: number, y: number, z: number, radius: number, yaw: number, archetype: number,
           fade: number, phase: number, tintR: number, tintG: number, tintB: number, tintA: number, anchor?: TreeWindAnchor): void;
  commit(count: number): void;
  dispose(): void;
}

/** Shade nodes for one crown pixel. Exposed so a shadow, prepass or readback variant can reuse the same coverage. */
export function crownImpostorNodes(o: { light: LightBridge; maps: ImpostorMaps; time: F;
  crown: V4; meta: V4; tint: V4; anchor?: V4; wind?: TreeWind }) {
  const { light, maps, crown, meta, tint } = o;
  const radius = crown.w.max(.001), yaw = meta.x, layer = meta.y, fade = meta.z;
  const anchor = o.anchor ?? vec4(crown.x,crown.y.sub(radius.mul(2)),crown.z,radius.mul(2));
  const center = crown.xyz.add(treeWindOffset(crown.y,anchor,o.time,o.wind ?? { direction: vec2(1,.6), strength: float(.3) }));
  const bb = billboardFn({ center, radius, cam: cameraPosition, corner: positionGeometry.xy, yaw }) as unknown as M4;
  const col = (i: number) => bb.mul(vec4(i === 0 ? 1 : 0, i === 1 ? 1 : 0, i === 2 ? 1 : 0, i === 3 ? 1 : 0));
  const world = col(0).xyz;
  const blend = viewBlendFn({ e: col(3).xy }) as unknown as M4;
  const FLAT = T.InterpolationSamplingType.FLAT;
  const flat4 = (n: V4) => varying(n).setInterpolation(FLAT) as unknown as V4;
  const flat3 = (n: V3) => varying(n).setInterpolation(FLAT) as unknown as V3;
  const flat1 = (n: F) => varying(n).setInterpolation(FLAT) as unknown as F;
  const frames01 = flat4(blend.mul(vec4(1, 0, 0, 0)));
  const frames2w = flat4(blend.mul(vec4(0, 1, 0, 0)));
  const w2 = flat1(blend.mul(vec4(0, 0, 1, 0)).x);
  const oLocal = flat3(col(2).xyz), pLocal = varying(col(1).xyz) as unknown as V3;
  const fLayer = flat1(layer), fYaw = flat1(yaw), fRadius = flat1(radius), fCenter = flat3(center);
  // The E2 bridge walks the irradiance expression to track live SH textures.
  // Pass only the local variables to it. Their assignments are emitted before
  // lighting, after all gradient-dependent samples and hit reconstruction.
  const hitPosition = property('vec3'), hitNormal = property('vec3');
  const irradiance = light.irradiance(hitPosition, hitNormal);
  const shaded = Fn(() => {
    const r = tslSafeSurfaceNormal(pLocal.sub(oLocal),vec3(0,0,-1));
    const cells: V2[] = [frames01.xy, frames01.zw, frames2w.xy];
    const weights: F[] = [frames2w.z, frames2w.w, w2];
    const tile = maps.tile, guard = maps.guard, inner = (tile - 2 * guard) / tile;
    const toTile = (img: V2) => img.clamp(0, 1).mul(inner).add(guard / tile);
    // One gradient for every fetch: view 0's projection is smooth across the
    // quad, while per-view UVs jump between views and would pick wrong mips.
    const uv0 = frameUVFn({ o: oLocal, r, cell: cells[0], h: float(0) }) as unknown as V4;
    const atlas0 = cells[0].add(toTile(uv0.xy)).div(G);
    const gx = dFdx(atlas0).toVar(), gy = dFdy(atlas0).toVar();
    // Half-texel limit of the coarsest level a trilinear fetch at this LOD
    // touches, in base texels, never inside the dilated guard.
    const rho = gx.length().max(gy.length()).mul(maps.size);
    const margin = rho.max(1e-6).log2().clamp(0, maps.mips - 1).ceil().exp2().mul(0.5).max(guard).div(tile);
    const toAtlas = (cell: V2, img: V2) => cell.add(toTile(img).clamp(margin, margin.oneMinus())).div(G);
    const fetch = (map: T.Texture, uv: V2) => texture(map, uv).depth(fLayer).grad(gx, gy) as unknown as V4;
    const albedoCoverage: V4[] = [], normalDepth: V4[] = [], heights: F[] = [], projection: F[] = [];
    const validHeight = (h: F) => h.greaterThanEqual(MIN_DECODED_HEIGHT).and(h.lessThanEqual(MAX_DECODED_HEIGHT));
    for (let k = 0; k < 3; k++) {
      const first = k === 0 ? uv0 : frameUVFn({ o: oLocal, r, cell: cells[k], h: float(0) }) as unknown as V4;
      const h = fetch(maps.normalDepth, toAtlas(cells[k], first.xy)).toVar().z.mul(-2).add(1).toVar();
      const second = frameUVFn({ o: oLocal, r, cell: cells[k], h: validHeight(h).select(h,float(0)) }) as unknown as V4;
      const atlas = toAtlas(cells[k], second.xy).toVar();
      albedoCoverage.push(fetch(maps.albedoCoverage, atlas).toVar());
      const n = fetch(maps.normalDepth, atlas).toVar();
      normalDepth.push(n);
      // An invalid parallax tap cannot become a hit at a different depth.
      heights.push(validHeight(h).select(n.z.mul(-2).add(1),float(INACTIVE_HEIGHT)).toVar());
      projection.push(weights[k].mul(second.z).mul(second.w));
    }
    // Keep cutout coverage tied to projection. Transparent texels carry
    // dilated ND data but cannot occlude or contribute to the shaded hit.
    const projected = vec3(projection[0], projection[1], projection[2]);
    const validity = projected.mul(vec3(albedoCoverage[0].w, albedoCoverage[1].w, albedoCoverage[2].w));
    const sumComponents = vec3(1);
    const hitSum = validity.dot(sumComponents);
    const coverage = hitSum.div(projected.dot(sumComponents).max(MIN_WEIGHT_SUM));
    const coherentWeights = depthWeightsFn({ heights: vec3(heights[0], heights[1], heights[2]), validity }) as unknown as V3;
    const blendWeights = [coherentWeights.x, coherentWeights.y, coherentWeights.z];
    const wSum = coherentWeights.dot(sumComponents);
    let aoSum: F = float(0), hSum: F = float(0);
    let albedo: V3 = vec3(0, 0, 0), normal: V3 = vec3(0, 0, 0);
    for (let k = 0; k < 3; k++) {
      const a = albedoCoverage[k], n = normalDepth[k], w = blendWeights[k];
      albedo = albedo.add(a.xyz.mul(w));
      normal = normal.add((octDecodeFn({ e: n.xy }) as unknown as V3).mul(w));
      aoSum = aoSum.add(n.w.mul(w));
      const h = heights[k];
      const usableHeight = w.greaterThan(0).and(validHeight(h));
      hSum = hSum.add(usableHeight.select(h, float(0)).mul(w));
    }
    const inv = float(1).div(wSum.max(MIN_WEIGHT_SUM));
    const ao = aoSum.mul(inv), height = hSum.mul(inv);
    const fruitMask = smoothstep(0.55, 0.85, height.mul(0.5).add(0.5)).mul(tint.w);
    const base = mix(albedo.mul(inv), varying(tint.xyz) as unknown as V3, fruitMask);
    // Rejected views can leave a zero sum: guard before normalizing so no fragment carries NaN.
    hitNormal.assign(rotateYFn({ v: tslSafeSurfaceNormal(normal), yaw: fYaw }) as unknown as V3);
    // Surface point along the ray at the blended front height, back in world metres.
    const toViewer = oLocal.normalize();
    const tSurf = height.sub(oLocal.dot(toViewer)).div(r.dot(toViewer).min(-0.02));
    const local = oLocal.add(r.mul(tSurf.max(0)));
    hitPosition.assign(fCenter.add((rotateYFn({ v: local, yaw: fYaw }) as unknown as V3).mul(fRadius)));
    const nl = hitNormal.dot(light.keyDir);
    const vis = light.keyVisibility(hitPosition, hitNormal);
    const backShare = CROWN_BACK_SHARE * (1 - CROWN_THICKNESS);
    const direct = light.keyRadiance.mul(vis);
    const front = direct.mul(nl.max(0)).mul(1 - backShare);
    const back = direct.mul(nl.negate().max(0)).mul(backShare).mul(vec3(...CROWN_BACK_TINT));
    const indirect = irradiance.mul(ao);
    const lit = base.mul(1 / Math.PI).mul(front.add(back).add(indirect));
    const air = light.air(hitPosition);
    const color = lit.mul(air.w.oneMinus()).add(air.xyz);
    const dither = interleavedGradientNoise(screenCoordinate.xy);
    const keep = coverage.greaterThanEqual(COVERAGE_CUTOFF).and(wSum.greaterThan(MIN_HIT_SUM)).and(dither.lessThan(flat1(fade)));
    return mat3(color,hitNormal,vec3(coverage,wSum,keep.select(float(1),float(0))));
  })();
  const result = shaded.mul(vec3(0,0,1));
  return {
    position: world, color: shaded.mul(vec3(1,0,0)), normal: shaded.mul(vec3(0,1,0)),
    coverage: result.x, weight: result.y, opacity: result.z,
  };
}

export function createCrownImpostors(options: CrownImpostorOptions): CrownImpostors {
  const { capacity, maps } = options;
  const plane = new T.PlaneGeometry(2, 2);
  const geometry = new T.InstancedBufferGeometry();
  geometry.index = plane.index;
  geometry.setAttribute('position', plane.getAttribute('position'));
  const crownData = new Float32Array(capacity * 4), metaData = new Float32Array(capacity * 4), tintData = new Float32Array(capacity * 4);
  const crownAttr = new T.InstancedBufferAttribute(crownData, 4).setUsage(T.DynamicDrawUsage);
  const metaAttr = new T.InstancedBufferAttribute(metaData, 4).setUsage(T.DynamicDrawUsage);
  const tintAttr = new T.InstancedBufferAttribute(tintData, 4).setUsage(T.DynamicDrawUsage);
  const anchorData = new Float32Array(capacity * 4);
  const anchorAttr = new T.InstancedBufferAttribute(anchorData, 4).setUsage(T.DynamicDrawUsage);
  geometry.setAttribute('aCrown', crownAttr);
  geometry.setAttribute('aCrownMeta', metaAttr);
  geometry.setAttribute('aCrownTint', tintAttr);
  geometry.setAttribute('aWindAnchor',anchorAttr);
  geometry.instanceCount = 0;
  const nodes = crownImpostorNodes({
    light: options.light, maps, time: options.time, wind: options.wind,
    crown: instancedBufferAttribute(crownAttr) as unknown as V4,
    meta: instancedBufferAttribute(metaAttr) as unknown as V4,
    tint: instancedBufferAttribute(tintAttr) as unknown as V4,
    anchor: instancedBufferAttribute(anchorAttr) as unknown as V4,
  });
  const material = new T.MeshBasicNodeMaterial();
  material.positionNode = nodes.position;
  material.colorNode = vec4(nodes.color, 1);
  material.opacityNode = nodes.opacity;
  material.alphaTest = 0.5;
  material.fog = false; // air() is applied once in the colour node
  material.name = 'crown-impostor';
  const mesh = new T.Mesh(geometry, material);
  mesh.frustumCulled = false; // the caller culls per crown and packs survivors
  mesh.name = 'crown-impostors';
  return {
    mesh, material, capacity,
    setCrown(i, x, y, z, radius, yaw, archetype, fade, phase, tr, tg, tb, ta, anchor) {
      if (i < 0 || i >= capacity) throw new RangeError(`crown ${i} outside capacity ${capacity}`);
      const k = i * 4;
      crownData[k] = x; crownData[k + 1] = y; crownData[k + 2] = z; crownData[k + 3] = radius;
      metaData[k] = yaw; metaData[k + 1] = Math.min(IMPOSTOR_ARCHETYPES - 1, Math.max(0, archetype | 0));
      metaData[k + 2] = fade; metaData[k + 3] = phase;
      tintData[k] = tr; tintData[k + 1] = tg; tintData[k + 2] = tb; tintData[k + 3] = ta;
      if (anchor) anchorData.set(anchor,k);
      else {
        anchorData[k] = x; anchorData[k + 1] = y - 2 * radius;
        anchorData[k + 2] = z; anchorData[k + 3] = 2 * radius;
      }
    },
    commit(count) {
      geometry.instanceCount = Math.min(capacity, Math.max(0, count | 0));
      crownAttr.needsUpdate = metaAttr.needsUpdate = tintAttr.needsUpdate = anchorAttr.needsUpdate = true;
    },
    dispose() { geometry.dispose(); plane.dispose(); material.dispose(); },
  };
}
