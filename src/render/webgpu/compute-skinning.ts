// Compute skinning (PLAN-FABLE-CHAR-MOTION 1.6.5): skin and ChimpFACS morphs run once per frame into a pool that the
// depth prepass, the forward pass, every shadow cascade, the portrait and the x-ray outline all read.
//
// Per frame, for every live job: morph deltas (with the derived correctives), a linear blend of four bones (bone-local
// scale is already in the row matrices), the cofactor normal exactly as cSkinNormal in creatures/material.ts, and a write
// into the pool's current bank. The other bank still holds last frame's positions, so motion vectors read it directly.
//
// Layouts (bytes):
//  bind vertex, static, 32:  pos vec3f | morphIndex u32 (NONE = no morph) | nrm u32 (oct 16+16)
//                            | tan u32 (oct 15+15, bit 31 set = negative handedness) | joints 4 x u8 | weights 4 x unorm8
//  skin job, dynamic, 32:    slot | bindBase | vertexCount | poolBase | morphLayerBase (NONE) | morphCount
//                            | flags (bit 0 FRESH, bits 8..15 first morph target) | anchor record index
//  pool vertex, 40:          posA vec4f | posB vec4f | frame vec2u (packed normal, packed tangent)
//  anchor record, 48:        anchor xyz (f32, the kernel's) | view-relative anchor now xyz | view-relative anchor last frame
//
// Local anchor (GD-5 at field coordinates). An f32 step at 3200 m is 0.244 mm, five times the 0.05 mm limit, so no
// absolute field position is ever blended or stored. Each job has an anchor: the f32 translation of bone 0 in its row.
// The kernel and the CPU reference subtract it from every bone translation before the weights multiply (the difference of
// two nearby f32 values is exact), and the pool holds positions relative to that anchor. The anchor of the frame that
// wrote a bank travels with it: the record keeps the current anchor and last frame's, each already made relative to the
// view origin of its frame in double precision on the CPU. Readers add the small view-relative anchor to the small local
// position (viewPosition, previousViewPosition), so the vertex stage projects camera-relative coordinates and never forms
// an absolute f32 position. FRESH and cut() copy anchor and position into both banks.
//  morph deltas:             128 wide, ceil(V / 128) high, one layer per target. Positions rgba16float, normals rgba8snorm.
//
// The pool is a flat u32 array (10 words a vertex) because WGSL would pad a {vec4f, vec4f, vec2u} struct to 48 B.
// Bone rows, FACS weights and morph deltas are read with textureLoad only: the kernel has no sampler binding.
//
// skinReference() below is the CPU kernel. It decodes every integer field with the same bit operations, runs the float
// math in the same order rounded to f32 at each step, and writes the same pool words. GPU float results can still differ
// in the last bits (WGSL allows fused multiply-add); the GD-5 tolerance is 0.05 mm and 0.5 degrees.
import * as T from 'three/webgpu';
import { DataUtils } from 'three';
import { Fn, If, bitcast, instanceIndex, storage, texture, uniform, uint, vec3, vec4, vertexIndex, wgslFn } from 'three/tsl';
import { BONE_COUNT, ROW } from '../creatures/rig';
import type { GpuLedger } from './ledger';

// ---------------------------------------------------------------------------------------------------------------------
// Public contract (1.6.5)
// ---------------------------------------------------------------------------------------------------------------------

export interface SkinKind {
  readonly name: string; readonly vertexCount: number; readonly bind: T.StorageBufferAttribute;
  readonly morphPos?: T.DataArrayTexture; readonly morphNrm?: T.DataArrayTexture; readonly morphTargets: number;
  /** First entry of MORPH_TARGETS that layer 0 of this kind's morph textures holds (a female body part starts at 25). */
  readonly morphFirst?: number;
}
export interface SkinJob { readonly poolBase: number; readonly kind: number; fresh: boolean }
export interface ComputeSkinning {
  registerKind(kind: SkinKind): number;
  acquire(slot: number, kind: number): SkinJob | null;        // null when the pool is full: the caller uses vertex-stage skinning
  release(job: SkinJob): void;
  readonly capacity: number;                                    // 131,072 vertices
  run(gpu: T.WebGPURenderer): void;                             // step 2 of the frame
  /** Local to the job's anchor (current / last frame). Project with viewPosition, never anchor + this in f32. */
  position(poolBase: T.Node<'uint'>): T.Node<'vec3'>;           // TSL accessors for my materials
  previousPosition(poolBase: T.Node<'uint'>): T.Node<'vec3'>;
  normal(poolBase: T.Node<'uint'>): T.Node<'vec3'>;
  tangent(poolBase: T.Node<'uint'>): T.Node<'vec4'>;
  dispose(): void;
}

// ---------------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------------

export const SKIN_CAPACITY = 131_072;
export const POOL_STRIDE_BYTES = 40;
export const POOL_WORDS = POOL_STRIDE_BYTES / 4;
export const POOL_BYTES = SKIN_CAPACITY * POOL_STRIDE_BYTES;   // 5,242,880
export const BIND_STRIDE_BYTES = 32;
export const BIND_WORDS = BIND_STRIDE_BYTES / 4;
export const JOB_STRIDE_BYTES = 32;
export const JOB_WORDS = JOB_STRIDE_BYTES / 4;
export const MORPH_WIDTH = 128;
export const NONE = 0xFFFFFFFF;
export const JOB_FRESH = 1;
/** Live jobs at once. Hero, portrait, 8 LOD0 and LOD1 fill the pool long before this. */
export const MAX_SKIN_JOBS = 64;
export const POOL_LEDGER_ROW = 'skin-pool';
export const JOBS_LEDGER_ROW = 'skin-jobs';
export const ANCHORS_LEDGER_ROW = 'skin-anchors';
/** Floats of one anchor record: anchor, view-relative anchor now, view-relative anchor last frame (vec4 each). */
export const ANCHOR_FLOATS = 12;
export const JOBS_BYTES = MAX_SKIN_JOBS * JOB_STRIDE_BYTES;       // 2,048
export const ANCHORS_BYTES = MAX_SKIN_JOBS * ANCHOR_FLOATS * 4;   // 3,072

/** Pool words of one vertex: the two position banks, then the packed frame. */
export const POOL = { bankA: 0, bankB: 4, normal: 8, tangent: 9 } as const;
/** Job record words. */
export const JOB = { slot: 0, bindBase: 1, vertexCount: 2, poolBase: 3, morphLayerBase: 4, morphCount: 5, flags: 6, anchor: 7 } as const;
/** Anchor record floats. */
export const ANCHOR = { anchor: 0, viewNow: 4, viewLast: 8 } as const;

/**
 * Allocation order when the pool is tight. Callers acquire in this order each time the set changes: hero, portrait bust,
 * LOD0 by pixel size, LOD1 by pixel size. LOD2 and whatever does not fit use vertex-stage skinning.
 */
export const SKIN_PRIORITY = [
  { name: 'hero', vertices: 28_000, count: 1 },
  { name: 'portrait', vertices: 6_000, count: 1 },
  { name: 'lod0', vertices: 8_000, count: 8 },
] as const;

/**
 * What each morph target layer is driven by. Index t of this table is the target id; a kind's layer k is target
 * morphFirst + k. 0..20 face primaries and 21 the tongue read w[t] directly; the rest are derived (1.2), never stored.
 */
export const MORPH_TARGETS = [
  ...Array.from({ length: 22 }, (_, i) => `w${i}`),
  'CORR_jawOpenLipSeal', 'CORR_funnelJawOpen', 'CORR_screamCorners', 'SWELL_MID', 'SWELL_PEAK',
] as const;
export const MORPH_TARGET_COUNT = MORPH_TARGETS.length;   // 27
const TARGET = { lipSeal: 22, funnelJaw: 23, scream: 24, swellMid: 25, swellPeak: 26 } as const;
const W = { cornerL: 6, cornerR: 7, funnel: 11, lipsPart: 13, mouthStretch: 14, jawDrop: 22 } as const;

// ---------------------------------------------------------------------------------------------------------------------
// f32 helpers shared by the packers and the CPU kernel
// ---------------------------------------------------------------------------------------------------------------------

const f = Math.fround;

// Typed views of untyped TSL results (wgslFn calls, bitcasts) and of the wgslFn include list.
type Include = NonNullable<Parameters<typeof wgslFn>[1]>;
const inc = (...fns: ReturnType<typeof wgslFn>[]) => fns as unknown as Include;
type UintUniform = T.Node<'uint'> & { value: number };
const asF = (n: unknown) => n as T.Node<'float'>;
const asU = (n: unknown) => n as T.Node<'uint'>;
const asV3 = (n: unknown) => n as T.Node<'vec3'>;
const asV4 = (n: unknown) => n as T.Node<'vec4'>;
const asM4 = (n: unknown) => n as T.Node<'mat4'>;
const asUv2 = (n: unknown) => n as T.Node<'uvec2'>;
const toFloat = (n: T.Node) => asF(bitcast(n, 'float'));
const toUint = (n: T.Node) => asU(bitcast(n, 'uint'));
const F32 = new Float32Array(1), U32 = new Uint32Array(F32.buffer);
export function floatBits(x: number): number { F32[0] = x; return U32[0]; }
export function bitsFloat(u: number): number { U32[0] = u >>> 0; return F32[0]; }

// Octahedral mapping. Quantization is floor(x + 0.5) on both sides: WGSL round() rounds half to even.
const OCT = new Float32Array(3);
function octEncode(x: number, y: number, z: number): void {
  const s = f(f(Math.abs(x) + Math.abs(y)) + Math.abs(z));
  let px = f(x / s), py = f(y / s);
  if (z < 0) {
    const wx = f(f(1 - Math.abs(py)) * (px >= 0 ? 1 : -1)), wy = f(f(1 - Math.abs(px)) * (py >= 0 ? 1 : -1));
    px = wx; py = wy;
  }
  OCT[0] = px; OCT[1] = py;
}
function octDecode(px: number, py: number): void {
  let x = px, y = py;
  const z = f(f(1 - Math.abs(px)) - Math.abs(py));
  const t = Math.max(-z, 0);
  x = f(x + (x >= 0 ? -t : t)); y = f(y + (y >= 0 ? -t : t));
  const l = f(Math.sqrt(f(f(f(x * x) + f(y * y)) + f(z * z))));
  OCT[0] = f(x / l); OCT[1] = f(y / l); OCT[2] = f(z / l);
}
function quant(v: number, max: number): number { return Math.floor(f(f(Math.min(1, Math.max(0, f(f(v * 0.5) + 0.5))) * max) + 0.5)); }
function quantFloor(v: number, max: number): number { return Math.floor(f(Math.min(1, Math.max(0, f(f(v * 0.5) + 0.5))) * max)); }
function dequant(q: number, max: number): number { return f(f(f(q / max) * 2) - 1); }

/** Unit normal to u32: x in bits 0..15, y in 16..31. */
export function packOct16(x: number, y: number, z: number): number {
  octEncode(x, y, z);
  return (quant(OCT[0], 65535) | (quant(OCT[1], 65535) << 16)) >>> 0;
}
export function unpackOct16(word: number, out: Float32Array, o = 0): void {
  octDecode(dequant(word & 0xFFFF, 65535), dequant(word >>> 16, 65535));
  out[o] = OCT[0]; out[o + 1] = OCT[1]; out[o + 2] = OCT[2];
}
/**
 * Unit tangent and handedness to u32: x in bits 0..14, y in 15..29, bit 31 set when w < 0. 15 bits round to nearest
 * miss 1e-4 near the folds, so the code is the best of the 4 codes around the exact point (precise octahedral).
 */
export function packOctTangent(x: number, y: number, z: number, w: number): number {
  octEncode(x, y, z);
  const fx = quantFloor(OCT[0], 32767), fy = quantFloor(OCT[1], 32767);
  // Squared distance, not the dot product: 1 - dot is below f32 resolution at these errors.
  let best = Infinity, bx = fx, by = fy;
  for (let k = 0; k < 4; k++) {
    const qx = Math.min(fx + (k & 1), 32767), qy = Math.min(fy + (k >> 1), 32767);
    octDecode(dequant(qx, 32767), dequant(qy, 32767));
    const ex = f(OCT[0] - x), ey = f(OCT[1] - y), ez = f(OCT[2] - z);
    const d = f(f(f(ex * ex) + f(ey * ey)) + f(ez * ez));
    if (d < best) { best = d; bx = qx; by = qy; }
  }
  return (bx | (by << 15) | (w < 0 ? 0x80000000 : 0)) >>> 0;
}
export function unpackOctTangent(word: number, out: Float32Array, o = 0): void {
  octDecode(dequant(word & 0x7FFF, 32767), dequant((word >>> 15) & 0x7FFF, 32767));
  out[o] = OCT[0]; out[o + 1] = OCT[1]; out[o + 2] = OCT[2]; out[o + 3] = (word & 0x80000000) !== 0 ? -1 : 1;
}

// ---------------------------------------------------------------------------------------------------------------------
// Bind vertices and morph textures (asset load time)
// ---------------------------------------------------------------------------------------------------------------------

export interface BindVertex {
  readonly position: ArrayLike<number>; readonly normal: ArrayLike<number>; readonly tangent: ArrayLike<number>;
  readonly joints: ArrayLike<number>; readonly weights: ArrayLike<number>; readonly morphIndex?: number;
}

/** A bind buffer for `vertexCount` vertices: the GPU attribute and two views of its words. */
export function createBindBuffer(vertexCount: number) {
  const u32 = new Uint32Array(Math.max(1, vertexCount) * BIND_WORDS);
  return { attribute: new T.StorageBufferAttribute(u32, 1), u32, f32: new Float32Array(u32.buffer) };
}

/** Weights to 4 x unorm8 summing to exactly 255 (the rounding remainder goes to the largest). Returns the packed word. */
export function packWeights(w: ArrayLike<number>): number {
  const sum = (w[0] ?? 0) + (w[1] ?? 0) + (w[2] ?? 0) + (w[3] ?? 0);
  if (!(sum > 0)) return 255;
  const q = [0, 0, 0, 0];
  let total = 0, big = 0;
  for (let k = 0; k < 4; k++) {
    q[k] = Math.round(((w[k] ?? 0) / sum) * 255); total += q[k];
    if ((w[k] ?? 0) > (w[big] ?? 0)) big = k;
  }
  q[big] += 255 - total;
  return (q[0] | (q[1] << 8) | (q[2] << 16) | (q[3] << 24)) >>> 0;
}

export function packBindVertex(u32: Uint32Array, i: number, v: BindVertex): void {
  const o = i * BIND_WORDS;
  u32[o] = floatBits(v.position[0]); u32[o + 1] = floatBits(v.position[1]); u32[o + 2] = floatBits(v.position[2]);
  u32[o + 3] = (v.morphIndex ?? NONE) >>> 0;
  u32[o + 4] = packOct16(v.normal[0], v.normal[1], v.normal[2]);
  u32[o + 5] = packOctTangent(v.tangent[0], v.tangent[1], v.tangent[2], v.tangent[3] ?? 1);
  let joints = 0;
  for (let k = 0; k < 4; k++) {
    const j = v.joints[k] ?? 0;
    if (!Number.isInteger(j) || j < 0 || j >= BONE_COUNT) throw new RangeError(`bind vertex ${i}: joint ${j} is not a bone below ${BONE_COUNT}`);
    joints |= j << (8 * k);
  }
  u32[o + 6] = joints >>> 0;
  u32[o + 7] = packWeights(v.weights);
}

export interface UnpackedBindVertex {
  position: Float32Array; normal: Float32Array; tangent: Float32Array; joints: Uint8Array; weights: Float32Array; morphIndex: number;
}
export function createUnpackedBindVertex(): UnpackedBindVertex {
  return { position: new Float32Array(3), normal: new Float32Array(3), tangent: new Float32Array(4), joints: new Uint8Array(4), weights: new Float32Array(4), morphIndex: NONE };
}
export function unpackBindVertex(u32: Uint32Array, i: number, out: UnpackedBindVertex): UnpackedBindVertex {
  const o = i * BIND_WORDS;
  out.position[0] = bitsFloat(u32[o]); out.position[1] = bitsFloat(u32[o + 1]); out.position[2] = bitsFloat(u32[o + 2]);
  out.morphIndex = u32[o + 3];
  unpackOct16(u32[o + 4], out.normal);
  unpackOctTangent(u32[o + 5], out.tangent);
  for (let k = 0; k < 4; k++) {
    out.joints[k] = (u32[o + 6] >>> (8 * k)) & 255;
    out.weights[k] = f(((u32[o + 7] >>> (8 * k)) & 255) / 255);
  }
  return out;
}

/** Position (rgba16float) and normal (rgba8snorm) delta array textures for `vertices` morphable vertices. */
export function createMorphTextures(vertices: number, targets: number) {
  const height = Math.max(1, Math.ceil(vertices / MORPH_WIDTH)), layers = Math.max(1, targets);
  const pos = new T.DataArrayTexture(new Uint16Array(MORPH_WIDTH * height * layers * 4), MORPH_WIDTH, height, layers);
  pos.format = T.RGBAFormat; pos.type = T.HalfFloatType;
  const nrm = new T.DataArrayTexture(new Int8Array(MORPH_WIDTH * height * layers * 4), MORPH_WIDTH, height, layers);
  nrm.format = T.RGBAFormat; nrm.type = T.ByteType;
  for (const t of [pos, nrm]) { t.minFilter = T.NearestFilter; t.magFilter = T.NearestFilter; t.generateMipmaps = false; t.needsUpdate = true; }
  return { pos, nrm, height };
}
export function setMorphDelta(pos: T.DataArrayTexture, nrm: T.DataArrayTexture, layer: number, morphIndex: number,
  dx: number, dy: number, dz: number, nx: number, ny: number, nz: number): void {
  const o = ((layer * pos.image.height + Math.floor(morphIndex / MORPH_WIDTH)) * MORPH_WIDTH + (morphIndex % MORPH_WIDTH)) * 4;
  const p = pos.image.data as Uint16Array, n = nrm.image.data as Int8Array;
  p[o] = DataUtils.toHalfFloat(dx); p[o + 1] = DataUtils.toHalfFloat(dy); p[o + 2] = DataUtils.toHalfFloat(dz); p[o + 3] = 0;
  const sn = (v: number) => Math.max(-127, Math.min(127, Math.round(v * 127)));
  n[o] = sn(nx); n[o + 1] = sn(ny); n[o + 2] = sn(nz); n[o + 3] = 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// ChimpFACS weights and correctives
// ---------------------------------------------------------------------------------------------------------------------

/** Expression weight i of the row at `rowOffset` (floats). */
function facs(bones: Float32Array, rowOffset: number, i: number): number { return bones[rowOffset + (ROW.F0 + (i >> 2)) * 4 + (i & 3)]; }
function clamp01(x: number): number { return Math.min(1, Math.max(0, x)); }

/** Weight of morph target t (MORPH_TARGETS) for the row at `rowOffset`. Same lines as the WGSL skinTargetWeight. */
export function targetWeight(bones: Float32Array, rowOffset: number, t: number): number {
  if (t < TARGET.lipSeal) return facs(bones, rowOffset, t);
  if (t === TARGET.lipSeal) return f(facs(bones, rowOffset, W.jawDrop) * f(1 - clamp01(f(facs(bones, rowOffset, W.lipsPart) + facs(bones, rowOffset, W.mouthStretch)))));
  if (t === TARGET.funnelJaw) return f(facs(bones, rowOffset, W.funnel) * clamp01(f(facs(bones, rowOffset, W.jawDrop) + facs(bones, rowOffset, W.mouthStretch))));
  if (t === TARGET.scream) return f(f(0.5 * f(facs(bones, rowOffset, W.cornerL) + facs(bones, rowOffset, W.cornerR))) * facs(bones, rowOffset, W.mouthStretch));
  const s = Math.max(bones[rowOffset + ROW.P2 * 4 + 1], 0);
  if (t === TARGET.swellMid) return s <= 0.5 ? f(2 * s) : f(2 - f(2 * s));
  if (t === TARGET.swellPeak) return s <= 0.5 ? 0 : f(f(2 * s) - 1);
  return 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// WGSL kernel pieces. Every number comes from the constants above or rig.ts.
// ---------------------------------------------------------------------------------------------------------------------

const wFacs = wgslFn(`
fn skinFacs(bones: texture_2d<f32>, slot: i32, i: u32) -> f32 {
  return textureLoad(bones, vec2i(i32(${ROW.F0}u + i / 4u), slot), 0)[i % 4u];
}`);
const wTargetWeight = wgslFn(`
fn skinTargetWeight(bones: texture_2d<f32>, slot: i32, t: u32) -> f32 {
  if (t < ${TARGET.lipSeal}u) { return skinFacs(bones, slot, t); }
  if (t == ${TARGET.lipSeal}u) { return skinFacs(bones, slot, ${W.jawDrop}u) * (1.0 - clamp(skinFacs(bones, slot, ${W.lipsPart}u) + skinFacs(bones, slot, ${W.mouthStretch}u), 0.0, 1.0)); }
  if (t == ${TARGET.funnelJaw}u) { return skinFacs(bones, slot, ${W.funnel}u) * clamp(skinFacs(bones, slot, ${W.jawDrop}u) + skinFacs(bones, slot, ${W.mouthStretch}u), 0.0, 1.0); }
  if (t == ${TARGET.scream}u) { return 0.5 * (skinFacs(bones, slot, ${W.cornerL}u) + skinFacs(bones, slot, ${W.cornerR}u)) * skinFacs(bones, slot, ${W.mouthStretch}u); }
  let s = max(textureLoad(bones, vec2i(${ROW.P2}, slot), 0).y, 0.0);
  if (t == ${TARGET.swellMid}u) { return select(2.0 - 2.0 * s, 2.0 * s, s <= 0.5); }
  if (t == ${TARGET.swellPeak}u) { return select(2.0 * s - 1.0, 0.0, s <= 0.5); }
  return 0.0;
}`, inc(wFacs));
const wMorph = wgslFn(`
fn skinMorph(bones: texture_2d<f32>, deltas: texture_2d_array<f32>, slot: i32, index: u32, layerBase: u32, count: u32, first: u32, rows: u32, layers: u32) -> vec3f {
  var d = vec3f(0.0);
  if (index == ${NONE}u || layerBase == ${NONE}u || index / ${MORPH_WIDTH}u >= rows || layerBase + count > layers) { return d; }
  let texel = vec2i(i32(index % ${MORPH_WIDTH}u), i32(index / ${MORPH_WIDTH}u));
  for (var t = 0u; t < count; t++) {
    let w = skinTargetWeight(bones, slot, first + t);
    if (w != 0.0) { d = d + textureLoad(deltas, texel, i32(layerBase + t), 0).xyz * w; }
  }
  return d;
}`, inc(wTargetWeight));
const wOct = wgslFn(`
fn skinOctDecode(px: f32, py: f32) -> vec3f {
  let z = 1.0 - abs(px) - abs(py);
  let t = max(-z, 0.0);
  let n = vec3f(px + select(t, -t, px >= 0.0), py + select(t, -t, py >= 0.0), z);
  return n / sqrt(dot(n, n));
}`);
const wUnpackNormal = wgslFn(`
fn skinUnpackNormal(w: u32) -> vec3f {
  return skinOctDecode(f32(w & 0xFFFFu) / 65535.0 * 2.0 - 1.0, f32(w >> 16u) / 65535.0 * 2.0 - 1.0);
}`, inc(wOct));
const wUnpackTangent = wgslFn(`
fn skinUnpackTangent(w: u32) -> vec4f {
  let t = skinOctDecode(f32(w & 0x7FFFu) / 32767.0 * 2.0 - 1.0, f32((w >> 15u) & 0x7FFFu) / 32767.0 * 2.0 - 1.0);
  return vec4f(t, select(1.0, -1.0, (w & 0x80000000u) != 0u));
}`, inc(wOct));
const wPackOct = wgslFn(`
fn skinOctEncode(n: vec3f) -> vec2f {
  let s = abs(n.x) + abs(n.y) + abs(n.z);
  var p = vec2f(n.x / s, n.y / s);
  if (n.z < 0.0) {
    p = vec2f((1.0 - abs(p.y)) * select(-1.0, 1.0, p.x >= 0.0), (1.0 - abs(p.x)) * select(-1.0, 1.0, p.y >= 0.0));
  }
  return p;
}`);
const wSkinMatrix = wgslFn(`
fn skinMatrix(bones: texture_2d<f32>, slot: i32, joints: u32, weights: u32, anchor: vec3f) -> mat4x4f {
  var m = mat4x4f();
  for (var k = 0u; k < 4u; k++) {
    let w = f32((weights >> (8u * k)) & 255u) / 255.0;
    if (w > 0.0) {
      let x = i32(min((joints >> (8u * k)) & 255u, ${BONE_COUNT - 1}u)) * 4;
      let t = textureLoad(bones, vec2i(x + 3, slot), 0);
      m = m + mat4x4f(textureLoad(bones, vec2i(x, slot), 0), textureLoad(bones, vec2i(x + 1, slot), 0),
                      textureLoad(bones, vec2i(x + 2, slot), 0), vec4f(t.xyz - anchor, t.w)) * w;
    }
  }
  return m;
}`);
// Normal and tangent of the blended matrix, packed. The normal is cSkinNormal: inverse transpose up to length, with
// the plain product when a folded joint collapses the matrix.
const wFrame = wgslFn(`
fn skinFrame(m: mat4x4f, n: vec3f, t: vec4f) -> vec2u {
  let a = m[0].xyz; let b = m[1].xyz; let c = m[2].xyz;
  let bc = cross(b, c);
  let det = dot(a, bc);
  var wn = n;
  if (abs(det) < 1e-6) {
    let g = a * n.x + b * n.y + c * n.z;
    if (dot(g, g) > 1e-12) { wn = g / sqrt(dot(g, g)); }
  } else {
    let g = bc * n.x + cross(c, a) * n.y + cross(a, b) * n.z;
    wn = g / sqrt(dot(g, g)) * sign(det);
  }
  var wt = a * t.x + b * t.y + c * t.z;
  if (dot(wt, wt) > 1e-12) { wt = wt / sqrt(dot(wt, wt)); } else { wt = t.xyz; }
  let pn = skinOctEncode(wn);
  let pt = skinOctEncode(wt);
  let qn = vec2u(floor(clamp(pn * 0.5 + 0.5, vec2f(0.0), vec2f(1.0)) * 65535.0 + 0.5));
  let ft = vec2u(floor(clamp(pt * 0.5 + 0.5, vec2f(0.0), vec2f(1.0)) * 32767.0));
  var best = 3.4e38; var qt = ft;
  for (var k = 0u; k < 4u; k++) {
    let q = min(ft + vec2u(k & 1u, k >> 1u), vec2u(32767u));
    let e = skinOctDecode(f32(q.x) / 32767.0 * 2.0 - 1.0, f32(q.y) / 32767.0 * 2.0 - 1.0) - wt;
    let d = dot(e, e);
    if (d < best) { best = d; qt = q; }
  }
  return vec2u(qn.x | (qn.y << 16u), qt.x | (qt.y << 15u) | select(0u, 0x80000000u, t.w < 0.0));
}`, inc(wPackOct, wOct));
const wNormalize = wgslFn(`
fn skinNormalizeOr(v: vec3f, fallback: vec3f) -> vec3f {
  if (dot(v, v) > 1e-12) { return v / sqrt(dot(v, v)); }
  return fallback;
}`);

// ---------------------------------------------------------------------------------------------------------------------
// CPU reference kernel
// ---------------------------------------------------------------------------------------------------------------------

export interface SkinReferenceInput {
  /** The bone texture's floats, `bonesWidth` texels (ROW_TEXELS) per row, 4 floats per texel. */
  readonly bones: Float32Array; readonly bonesWidth: number;
  readonly bind: Uint32Array; readonly jobs: Uint32Array; readonly jobFirst: number; readonly jobCount: number; readonly vertexCount: number;
  readonly morphPos?: Uint16Array; readonly morphNrm?: Int8Array; readonly morphHeight?: number; readonly morphLayers?: number;
  readonly pool: Uint32Array; readonly bank: number;
  /** Anchor records (ANCHOR_FLOATS per record), indexed by the job's JOB.anchor word. */
  readonly anchors: Float32Array;
}

const RS = new Float32Array(16), RN = new Float32Array(4), RT = new Float32Array(4), RP = new Float32Array(3), RD = new Float32Array(3), RW = new Float32Array(3);

function referenceMatrix(bones: Float32Array, row: number, joints: number, weights: number, ax: number, ay: number, az: number): void {
  RS.fill(0);
  for (let k = 0; k < 4; k++) {
    const w = f(((weights >>> (8 * k)) & 255) / 255);
    if (w > 0) {
      const o = row + Math.min((joints >>> (8 * k)) & 255, BONE_COUNT - 1) * 16;
      for (let e = 0; e < 12; e++) RS[e] = f(RS[e] + f(bones[o + e] * w));
      RS[12] = f(RS[12] + f(f(bones[o + 12] - ax) * w));
      RS[13] = f(RS[13] + f(f(bones[o + 13] - ay) * w));
      RS[14] = f(RS[14] + f(f(bones[o + 14] - az) * w));
      RS[15] = f(RS[15] + f(bones[o + 15] * w));
    }
  }
}
function referenceMorph(input: SkinReferenceInput, deltas: Uint16Array | Int8Array, half: boolean, row: number, index: number,
  layerBase: number, count: number, first: number): void {
  RD[0] = 0; RD[1] = 0; RD[2] = 0;
  const height = input.morphHeight ?? 1, layers = input.morphLayers ?? 1, x = index % MORPH_WIDTH, y = Math.floor(index / MORPH_WIDTH);
  // Out-of-range texels are never read: WGSL leaves their value to the implementation.
  if (index === NONE || layerBase === NONE || y >= height || layerBase + count > layers) return;
  for (let t = 0; t < count; t++) {
    const w = targetWeight(input.bones, row, first + t);
    if (w === 0) continue;
    const o = (((layerBase + t) * height + y) * MORPH_WIDTH + x) * 4;
    for (let c = 0; c < 3; c++) {
      const d = half ? DataUtils.fromHalfFloat(deltas[o + c]) : Math.max(f(deltas[o + c] / 127), -1);
      RD[c] = f(RD[c] + f(d * w));
    }
  }
}
function normalizeOr(v: Float32Array, fx: number, fy: number, fz: number): void {
  const d = f(f(f(v[0] * v[0]) + f(v[1] * v[1])) + f(v[2] * v[2]));
  if (d > 1e-12) { const l = f(Math.sqrt(d)); v[0] = f(v[0] / l); v[1] = f(v[1] / l); v[2] = f(v[2] / l); }
  else { v[0] = fx; v[1] = fy; v[2] = fz; }
}
/** cSkinNormal of the 3x3 part of RS applied to RN, in place. */
function referenceNormal(): void {
  const ax = RS[0], ay = RS[1], az = RS[2], bx = RS[4], by = RS[5], bz = RS[6], cx = RS[8], cy = RS[9], cz = RS[10];
  const nx = RN[0], ny = RN[1], nz = RN[2];
  const bcx = f(f(by * cz) - f(bz * cy)), bcy = f(f(bz * cx) - f(bx * cz)), bcz = f(f(bx * cy) - f(by * cx));
  const det = f(f(f(ax * bcx) + f(ay * bcy)) + f(az * bcz));
  if (Math.abs(det) < 1e-6) {
    RW[0] = f(f(f(ax * nx) + f(bx * ny)) + f(cx * nz));
    RW[1] = f(f(f(ay * nx) + f(by * ny)) + f(cy * nz));
    RW[2] = f(f(f(az * nx) + f(bz * ny)) + f(cz * nz));
    normalizeOr(RW, nx, ny, nz);
  } else {
    const cax = f(f(cy * az) - f(cz * ay)), cay = f(f(cz * ax) - f(cx * az)), caz = f(f(cx * ay) - f(cy * ax));
    const abx = f(f(ay * bz) - f(az * by)), aby = f(f(az * bx) - f(ax * bz)), abz = f(f(ax * by) - f(ay * bx));
    RW[0] = f(f(f(bcx * nx) + f(cax * ny)) + f(abx * nz));
    RW[1] = f(f(f(bcy * nx) + f(cay * ny)) + f(aby * nz));
    RW[2] = f(f(f(bcz * nx) + f(caz * ny)) + f(abz * nz));
    normalizeOr(RW, 0, 0, 0);
    const s = Math.sign(det);
    RW[0] = f(RW[0] * s); RW[1] = f(RW[1] * s); RW[2] = f(RW[2] * s);
  }
  RN[0] = RW[0]; RN[1] = RW[1]; RN[2] = RW[2];
}

/** The kernel on the CPU: every job in [jobFirst, jobFirst + jobCount) of one kind, every vertex. */
export function skinReference(input: SkinReferenceInput): void {
  const { bones, bonesWidth, bind, jobs, pool, vertexCount } = input;
  const cur = input.bank === 0 ? POOL.bankA : POOL.bankB, prev = input.bank === 0 ? POOL.bankB : POOL.bankA;
  for (let j = input.jobFirst; j < input.jobFirst + input.jobCount; j++) {
    const jw = j * JOB_WORDS;
    const row = jobs[jw + JOB.slot] * bonesWidth * 4, bindBase = jobs[jw + JOB.bindBase], poolBase = jobs[jw + JOB.poolBase];
    const layerBase = jobs[jw + JOB.morphLayerBase], count = jobs[jw + JOB.morphCount], flags = jobs[jw + JOB.flags];
    const first = (flags >>> 8) & 255, ao = jobs[jw + JOB.anchor] * ANCHOR_FLOATS;
    const ax = input.anchors[ao], ay = input.anchors[ao + 1], az = input.anchors[ao + 2];
    for (let v = 0; v < vertexCount; v++) {
      const bw = (bindBase + v) * BIND_WORDS;
      RP[0] = bitsFloat(bind[bw]); RP[1] = bitsFloat(bind[bw + 1]); RP[2] = bitsFloat(bind[bw + 2]);
      const morphIndex = bind[bw + 3];
      unpackOct16(bind[bw + 4], RN);
      unpackOctTangent(bind[bw + 5], RT);
      if (input.morphPos && input.morphNrm) {
        referenceMorph(input, input.morphPos, true, row, morphIndex, layerBase, count, first);
        RP[0] = f(RP[0] + RD[0]); RP[1] = f(RP[1] + RD[1]); RP[2] = f(RP[2] + RD[2]);
        referenceMorph(input, input.morphNrm, false, row, morphIndex, layerBase, count, first);
        const nx = RN[0], ny = RN[1], nz = RN[2];
        RN[0] = f(nx + RD[0]); RN[1] = f(ny + RD[1]); RN[2] = f(nz + RD[2]);
        normalizeOr(RN, nx, ny, nz);
      }
      referenceMatrix(bones, row, bind[bw + 6], bind[bw + 7], ax, ay, az);
      const px = RP[0], py = RP[1], pz = RP[2];
      const wx = f(f(f(f(RS[0] * px) + f(RS[4] * py)) + f(RS[8] * pz)) + RS[12]);
      const wy = f(f(f(f(RS[1] * px) + f(RS[5] * py)) + f(RS[9] * pz)) + RS[13]);
      const wz = f(f(f(f(RS[2] * px) + f(RS[6] * py)) + f(RS[10] * pz)) + RS[14]);
      const tx = RT[0], ty = RT[1], tz = RT[2];
      referenceNormal();
      RW[0] = f(f(f(RS[0] * tx) + f(RS[4] * ty)) + f(RS[8] * tz));
      RW[1] = f(f(f(RS[1] * tx) + f(RS[5] * ty)) + f(RS[9] * tz));
      RW[2] = f(f(f(RS[2] * tx) + f(RS[6] * ty)) + f(RS[10] * tz));
      normalizeOr(RW, tx, ty, tz);
      const o = (poolBase + v) * POOL_WORDS;
      pool[o + cur] = floatBits(wx); pool[o + cur + 1] = floatBits(wy); pool[o + cur + 2] = floatBits(wz); pool[o + cur + 3] = floatBits(1);
      if ((flags & JOB_FRESH) !== 0) {
        pool[o + prev] = floatBits(wx); pool[o + prev + 1] = floatBits(wy); pool[o + prev + 2] = floatBits(wz); pool[o + prev + 3] = floatBits(1);
      }
      pool[o + POOL.normal] = packOct16(RN[0], RN[1], RN[2]);
      pool[o + POOL.tangent] = packOctTangent(RW[0], RW[1], RW[2], RT[3]);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------------------------------

export interface ComputeSkinningOptions {
  /** The uBones row texture (ROW_TEXELS wide, one row per slot, RGBA32F). */
  readonly bones: T.DataTexture;
  /**
   * Reserves POOL_LEDGER_ROW, JOBS_LEDGER_ROW and ANCHORS_LEDGER_ROW before the buffers exist. When any is refused the
   * others are returned, capacity is 0 and every acquire returns null (vertex-stage skinning).
   */
  readonly ledger?: GpuLedger;
  readonly capacity?: number;
}

interface KindState {
  readonly kind: SkinKind; readonly node: T.ComputeNode; readonly jobFirst: UintUniform; readonly morphLayers: number;
}
/** A live job also names its anchor record, which the vertex stage passes to viewPosition and previousViewPosition. */
export interface SkinJobRuntime extends SkinJob { readonly index: number }
class Job implements SkinJobRuntime {
  poolBase = 0; kind = 0; fresh = false; slot = 0; live = false; size = 0;
  /** Current anchor xyz, then last frame's (double; the values are f32 row translations). */
  readonly anchor = new Float64Array(6);
  constructor(readonly index: number) {}
}

/** ComputeSkinning plus what tests and the C4-D wiring need to see. */
export interface ComputeSkinningRuntime extends ComputeSkinning {
  acquire(slot: number, kind: number): SkinJobRuntime | null;
  readonly poolBytes: number;
  readonly pool: T.StorageBufferAttribute;
  readonly jobs: T.StorageBufferAttribute;
  readonly anchors: T.StorageBufferAttribute;
  /** The bank written by the last run (0 = posA, 1 = posB). */
  readonly bank: number;
  /**
   * The camera origin this frame and last frame, in field coordinates (double). The next run makes every anchor
   * relative to them. On a cut pass the same origin twice and call cut().
   */
  setView(origin: ArrayLike<number>, previousOrigin: ArrayLike<number>): void;
  /** The next run writes anchor and position into both banks for every live job (zero motion after a cut). */
  cut(): void;
  /** The job's anchor this frame and last frame (6 doubles). Pool positions are relative to them. */
  jobAnchor(job: SkinJob, out: Float64Array): void;
  /** Current pool position relative to the current view origin: view-relative anchor plus local position. */
  viewPosition(poolBase: T.Node<'uint'>, job: T.Node<'uint'>): T.Node<'vec3'>;
  /** Last frame's pool position relative to last frame's view origin. */
  previousViewPosition(poolBase: T.Node<'uint'>, job: T.Node<'uint'>): T.Node<'vec3'>;
  /** The compute node of a registered kind (one dispatch per kind). */
  kernel(kind: number): T.ComputeNode;
  /** run() on the CPU: the same job records, anchors and bank rotation, the pool written by skinReference. */
  runReference(): void;
  /** Free vertices in the largest contiguous range. */
  largestFree(): number;
}

/** Rejects morph pairs the kernel and the reference could read differently. */
function checkMorphs(kind: SkinKind): number {
  const first = kind.morphFirst ?? 0, targets = kind.morphTargets;
  const fail = (why: string) => { throw new RangeError(`skin kind ${kind.name}: ${why}`); };
  if (!Number.isInteger(targets) || targets < 0) fail(`morphTargets ${targets} is not a count`);
  if (!Number.isInteger(first) || first < 0) fail(`morphFirst ${first} is not a target index`);
  // Checked before the no-texture return so an out-of-range morphFirst fails even with zero targets.
  if (first + targets > MORPH_TARGET_COUNT) fail(`morph targets ${first}..${first + targets} exceed ${MORPH_TARGET_COUNT}`);
  if (!kind.morphPos !== !kind.morphNrm) fail('position and normal morph textures come as a pair');
  if (!kind.morphPos || !kind.morphNrm) {
    if (targets !== 0) fail(`${targets} morph targets without morph textures`);
    return 0;
  }
  const p = kind.morphPos.image, n = kind.morphNrm.image;
  if (p.width !== MORPH_WIDTH || n.width !== MORPH_WIDTH) fail(`morph textures are ${p.width} and ${n.width} wide, not ${MORPH_WIDTH}`);
  if (p.height !== n.height || p.depth !== n.depth) fail(`morph pair ${p.width}x${p.height}x${p.depth} and ${n.width}x${n.height}x${n.depth} differ`);
  if (kind.morphPos.type !== T.HalfFloatType || kind.morphPos.format !== T.RGBAFormat) fail('position deltas are not rgba16float');
  if (kind.morphNrm.type !== T.ByteType || kind.morphNrm.format !== T.RGBAFormat) fail('normal deltas are not rgba8snorm');
  if (targets > p.depth) fail(`${targets} targets in ${p.depth} layers`);
  return targets;
}

/** Frees a storage buffer the renderer uploaded. r186 has no public call for it; this is the table geometry disposal uses. */
function freeAttribute(gpu: T.WebGPURenderer | null, attribute: T.BufferAttribute) {
  (gpu as unknown as { _attributes?: { delete(a: T.BufferAttribute): unknown } } | null)?._attributes?.delete(attribute);
}

export function createComputeSkinning(options: ComputeSkinningOptions): ComputeSkinningRuntime {
  const requested = options.capacity ?? SKIN_CAPACITY;
  if (!Number.isInteger(requested) || requested < 0 || requested > SKIN_CAPACITY) throw new RangeError(`skin pool capacity ${requested} is not 0..${SKIN_CAPACITY}`);
  const ledger = options.ledger;
  const rows: Array<[string, number]> = [[POOL_LEDGER_ROW, requested * POOL_STRIDE_BYTES], [JOBS_LEDGER_ROW, JOBS_BYTES], [ANCHORS_LEDGER_ROW, ANCHORS_BYTES]];
  const held: string[] = [];
  let granted = true;
  if (ledger) {
    for (const [name, bytes] of rows) {
      if (!ledger.reserve(name, bytes, 'char')) { granted = false; break; }
      held.push(name);
    }
    if (!granted) { for (const name of held) ledger.release(name); held.length = 0; }
  }
  const capacity = granted ? requested : 0;
  const bones = options.bones;

  const poolWords = new Uint32Array(Math.max(1, capacity) * POOL_WORDS);
  const pool = new T.StorageBufferAttribute(poolWords, 1);
  const jobWords = new Uint32Array(MAX_SKIN_JOBS * JOB_WORDS);
  const jobs = new T.StorageBufferAttribute(jobWords, 1);
  const anchorData = new Float32Array(MAX_SKIN_JOBS * ANCHOR_FLOATS);
  const anchors = new T.StorageBufferAttribute(anchorData, 4);
  const poolWrite = storage(pool, 'uint', poolWords.length);
  const poolRead = storage(pool, 'uint', poolWords.length).toReadOnly();
  const jobRead = storage(jobs, 'uint', jobWords.length).toReadOnly();
  const anchorRead = storage(anchors, 'vec4', anchorData.length / 4).toReadOnly();
  const bank = uniform(0, 'uint') as unknown as UintUniform;
  let bankValue = 0;
  const view = new Float64Array(6);   // origin now, origin last frame

  const kinds: KindState[] = [];
  const all: Job[] = Array.from({ length: MAX_SKIN_JOBS }, (_, i) => new Job(i));
  // Free ranges sorted by offset; at most one more than the number of live jobs.
  const freeAt = new Int32Array(MAX_SKIN_JOBS + 1), freeSize = new Int32Array(MAX_SKIN_JOBS + 1);
  let freeCount = capacity > 0 ? 1 : 0;
  freeAt[0] = 0; freeSize[0] = capacity;
  const kindJobs = new Int32Array(MAX_SKIN_JOBS), kindFirst = new Int32Array(MAX_SKIN_JOBS + 1);
  let disposed = false, lastGpu: T.WebGPURenderer | null = null;

  function bonesTexture() { const t = texture(bones); t.sampler = false; return t; }

  function buildKernel(kind: SkinKind, jobFirst: UintUniform, morphLayers: number) {
    const vertexCount = kind.vertexCount;
    const bindRead = storage(kind.bind, 'uint', Math.max(1, vertexCount) * BIND_WORDS).toReadOnly();
    return Fn(() => {
      const i = instanceIndex;
      const jw = jobFirst.add(i.div(uint(vertexCount))).mul(uint(JOB_WORDS)).toVar();
      const v = i.mod(uint(vertexCount));
      const slot = jobRead.element(jw.add(uint(JOB.slot))).toInt().toVar();
      const poolBase = jobRead.element(jw.add(uint(JOB.poolBase)));
      const flags = jobRead.element(jw.add(uint(JOB.flags))).toVar();
      const anchor = asV4(anchorRead.element(jobRead.element(jw.add(uint(JOB.anchor))).mul(uint(ANCHOR_FLOATS / 4)))).xyz.toVar();
      const bw = jobRead.element(jw.add(uint(JOB.bindBase))).add(v).mul(uint(BIND_WORDS)).toVar();
      const word = (k: number) => bindRead.element(bw.add(uint(k)));
      const p = vec3(toFloat(word(0)), toFloat(word(1)), toFloat(word(2))).toVar();
      const n = asV3(wUnpackNormal(word(4))).toVar();
      const t = asV4(wUnpackTangent(word(5))).toVar();
      if (morphLayers > 0) {
        const pos = texture(kind.morphPos!); pos.sampler = false;
        const nrm = texture(kind.morphNrm!); nrm.sampler = false;
        const layerBase = jobRead.element(jw.add(uint(JOB.morphLayerBase)));
        const count = jobRead.element(jw.add(uint(JOB.morphCount)));
        const first = flags.shiftRight(uint(8)).bitAnd(uint(255));
        const b = bonesTexture();
        // checkMorphs made the pair identical in shape, so one bound serves both arrays and the reference.
        const rows = uint(kind.morphPos!.image.height), layers = uint(kind.morphPos!.image.depth);
        p.addAssign(asV3(wMorph(b, pos, slot, word(3), layerBase, count, first, rows, layers)));
        const bent = n.add(asV3(wMorph(b, nrm, slot, word(3), layerBase, count, first, rows, layers)));
        n.assign(asV3(wNormalize(bent, n)));
      }
      const m = asM4(wSkinMatrix(bonesTexture(), slot, word(6), word(7), anchor)).toVar();
      const local = asV4(m.mul(vec4(p, 1))).toVar();
      const frame = asUv2(wFrame(m, n, t)).toVar();
      const o = poolBase.add(v).mul(uint(POOL_WORDS)).toVar();
      const writeBank = (offset: T.Node<'uint'>) => {
        const at = o.add(offset);
        poolWrite.element(at).assign(toUint(local.x));
        poolWrite.element(at.add(uint(1))).assign(toUint(local.y));
        poolWrite.element(at.add(uint(2))).assign(toUint(local.z));
        poolWrite.element(at.add(uint(3))).assign(uint(floatBits(1)));
      };
      writeBank(bank.mul(uint(POOL.bankB)));
      If(flags.bitAnd(uint(JOB_FRESH)).equal(uint(JOB_FRESH)), () => { writeBank(uint(1).sub(bank).mul(uint(POOL.bankB))); });
      poolWrite.element(o.add(uint(POOL.normal))).assign(frame.x);
      poolWrite.element(o.add(uint(POOL.tangent))).assign(frame.y);
    })().compute(Math.max(1, vertexCount), [64]).setName(`skin:${kind.name}`) as T.ComputeNode;
  }

  /** Rotates the job's anchors and writes its record: the kernel's f32 anchor and both view-relative anchors. */
  function writeAnchor(job: Job) {
    const data = bones.image.data as Float32Array, t = (job.slot * bones.image.width + 3) * 4;   // bone 0 translation
    const a = job.anchor;
    if (job.fresh) { a[3] = data[t]; a[4] = data[t + 1]; a[5] = data[t + 2]; }
    else { a[3] = a[0]; a[4] = a[1]; a[5] = a[2]; }
    a[0] = data[t]; a[1] = data[t + 1]; a[2] = data[t + 2];
    const o = job.index * ANCHOR_FLOATS;
    anchorData[o] = a[0]; anchorData[o + 1] = a[1]; anchorData[o + 2] = a[2]; anchorData[o + 3] = 0;
    anchorData[o + 4] = a[0] - view[0]; anchorData[o + 5] = a[1] - view[1]; anchorData[o + 6] = a[2] - view[2]; anchorData[o + 7] = 0;
    anchorData[o + 8] = a[3] - view[3]; anchorData[o + 9] = a[4] - view[4]; anchorData[o + 10] = a[5] - view[5]; anchorData[o + 11] = 0;
  }

  function writeJobs(): number {
    // Jobs grouped by kind, contiguous, in kind order. Returns the number written.
    let n = 0;
    for (let k = 0; k < kinds.length; k++) {
      kindFirst[k] = n; kindJobs[k] = 0;
      for (let i = 0; i < all.length; i++) {
        const job = all[i];
        if (!job.live || job.kind !== k) continue;
        const kind = kinds[k], o = n * JOB_WORDS;
        writeAnchor(job);
        jobWords[o + JOB.slot] = job.slot; jobWords[o + JOB.bindBase] = 0; jobWords[o + JOB.vertexCount] = kind.kind.vertexCount;
        jobWords[o + JOB.poolBase] = job.poolBase;
        jobWords[o + JOB.morphLayerBase] = kind.morphLayers > 0 ? 0 : NONE;
        jobWords[o + JOB.morphCount] = kind.morphLayers;
        jobWords[o + JOB.flags] = (job.fresh ? JOB_FRESH : 0) | ((kind.kind.morphFirst ?? 0) << 8);
        jobWords[o + JOB.anchor] = job.index;
        n++; kindJobs[k]++;
      }
    }
    return n;
  }
  function endFrame() {
    for (let i = 0; i < all.length; i++) if (all[i].live) all[i].fresh = false;
  }

  function release(job: SkinJob) {
    const j = job as Job;
    if (!(j instanceof Job) || !j.live || all[j.index] !== j) return;
    j.live = false;
    // Insert the range back, merging with its neighbours.
    let at = 0;
    while (at < freeCount && freeAt[at] < j.poolBase) at++;
    for (let i = freeCount; i > at; i--) { freeAt[i] = freeAt[i - 1]; freeSize[i] = freeSize[i - 1]; }
    freeAt[at] = j.poolBase; freeSize[at] = j.size; freeCount++;
    if (at + 1 < freeCount && freeAt[at] + freeSize[at] === freeAt[at + 1]) {
      freeSize[at] += freeSize[at + 1];
      for (let i = at + 1; i < freeCount - 1; i++) { freeAt[i] = freeAt[i + 1]; freeSize[i] = freeSize[i + 1]; }
      freeCount--;
    }
    if (at > 0 && freeAt[at - 1] + freeSize[at - 1] === freeAt[at]) {
      freeSize[at - 1] += freeSize[at];
      for (let i = at; i < freeCount - 1; i++) { freeAt[i] = freeAt[i + 1]; freeSize[i] = freeSize[i + 1]; }
      freeCount--;
    }
  }

  const frameWord = (poolBase: T.Node<'uint'>, word: number) =>
    poolRead.element(poolBase.add(vertexIndex).mul(uint(POOL_WORDS)).add(uint(word)));
  const readPosition = (poolBase: T.Node<'uint'>, offset: T.Node<'uint'>) => {
    const base = poolBase.add(vertexIndex).mul(uint(POOL_WORDS)).add(offset);
    return asV3(vec3(toFloat(poolRead.element(base)), toFloat(poolRead.element(base.add(uint(1)))), toFloat(poolRead.element(base.add(uint(2))))));
  };
  const viewAnchor = (job: T.Node<'uint'>, which: number) =>
    asV4(anchorRead.element(job.mul(uint(ANCHOR_FLOATS / 4)).add(uint(which / 4)))).xyz;

  const referenceInput: { -readonly [K in keyof SkinReferenceInput]: SkinReferenceInput[K] } = {
    bones: bones.image.data as Float32Array, bonesWidth: bones.image.width,
    bind: poolWords, jobs: jobWords, jobFirst: 0, jobCount: 0, vertexCount: 0,
    morphPos: undefined, morphNrm: undefined, morphHeight: 1, morphLayers: 0,
    pool: poolWords, bank: 0, anchors: anchorData,
  };
  return {
    capacity,
    poolBytes: capacity * POOL_STRIDE_BYTES,
    pool, jobs, anchors,
    get bank() { return bankValue; },
    registerKind(kind) {
      if (disposed) throw new Error('compute skinning disposed');
      if (!Number.isInteger(kind.vertexCount) || kind.vertexCount <= 0) throw new RangeError(`skin kind ${kind.name}: vertexCount ${kind.vertexCount}`);
      if (kind.bind.array.length < kind.vertexCount * BIND_WORDS) throw new RangeError(`skin kind ${kind.name}: bind buffer holds fewer than ${kind.vertexCount} vertices`);
      const layers = checkMorphs(kind);
      if (kinds.length >= MAX_SKIN_JOBS) throw new RangeError(`more than ${MAX_SKIN_JOBS} skin kinds`);
      const jobFirst = uniform(0, 'uint') as unknown as UintUniform;
      kinds.push({ kind, jobFirst, node: buildKernel(kind, jobFirst, layers), morphLayers: layers });
      return kinds.length - 1;
    },
    acquire(slot, kind) {
      if (disposed) return null;
      const state = kinds[kind];
      if (!state) throw new RangeError(`skin kind ${kind} is not registered`);
      let job: Job | null = null;
      for (const j of all) if (!j.live) { job = j; break; }
      if (!job) return null;
      const size = state.kind.vertexCount;
      let at = -1;
      for (let i = 0; i < freeCount; i++) if (freeSize[i] >= size) { at = i; break; }
      if (at < 0) return null;
      job.poolBase = freeAt[at]; job.size = size; job.kind = kind; job.slot = slot; job.fresh = true; job.live = true;
      freeAt[at] += size; freeSize[at] -= size;
      if (freeSize[at] === 0) {
        for (let i = at; i < freeCount - 1; i++) { freeAt[i] = freeAt[i + 1]; freeSize[i] = freeSize[i + 1]; }
        freeCount--;
      }
      return job;
    },
    release,
    setView(origin, previousOrigin) {
      view[0] = origin[0]; view[1] = origin[1]; view[2] = origin[2];
      view[3] = previousOrigin[0]; view[4] = previousOrigin[1]; view[5] = previousOrigin[2];
    },
    cut() { for (const job of all) if (job.live) job.fresh = true; },
    jobAnchor(job, out) { const j = job as Job; for (let i = 0; i < 6; i++) out[i] = j.anchor[i]; },
    run(gpu) {
      if (disposed) return;
      lastGpu = gpu;
      const count = writeJobs();
      if (count === 0) return;
      bankValue ^= 1; bank.value = bankValue;
      jobs.needsUpdate = true; anchors.needsUpdate = true;
      for (let k = 0; k < kinds.length; k++) {
        if (kindJobs[k] === 0) continue;
        const state = kinds[k];
        state.jobFirst.value = kindFirst[k];
        state.node.count = kindJobs[k] * state.kind.vertexCount;
        void gpu.compute(state.node);
      }
      endFrame();
    },
    runReference() {
      if (disposed) return;
      const count = writeJobs();
      if (count === 0) return;
      bankValue ^= 1; bank.value = bankValue;
      referenceInput.bones = bones.image.data as Float32Array;
      referenceInput.bonesWidth = bones.image.width;
      referenceInput.bank = bankValue;
      for (let k = 0; k < kinds.length; k++) {
        if (kindJobs[k] === 0) continue;
        const state = kinds[k], kind = state.kind;
        referenceInput.bind = kind.bind.array as Uint32Array;
        referenceInput.jobFirst = kindFirst[k];
        referenceInput.jobCount = kindJobs[k];
        referenceInput.vertexCount = kind.vertexCount;
        referenceInput.morphPos = state.morphLayers > 0 ? kind.morphPos!.image.data as Uint16Array : undefined;
        referenceInput.morphNrm = state.morphLayers > 0 ? kind.morphNrm!.image.data as unknown as Int8Array : undefined;
        referenceInput.morphHeight = state.morphLayers > 0 ? kind.morphPos!.image.height : 1;
        referenceInput.morphLayers = state.morphLayers;
        skinReference(referenceInput);
      }
      endFrame();
    },
    kernel(kind) { return kinds[kind].node; },
    largestFree() { let best = 0; for (let i = 0; i < freeCount; i++) best = Math.max(best, freeSize[i]); return best; },
    position: poolBase => readPosition(poolBase, bank.mul(uint(POOL.bankB))),
    previousPosition: poolBase => readPosition(poolBase, uint(1).sub(bank).mul(uint(POOL.bankB))),
    viewPosition: (poolBase, job) => asV3(viewAnchor(job, ANCHOR.viewNow).add(readPosition(poolBase, bank.mul(uint(POOL.bankB))))),
    previousViewPosition: (poolBase, job) => asV3(viewAnchor(job, ANCHOR.viewLast).add(readPosition(poolBase, uint(1).sub(bank).mul(uint(POOL.bankB))))),
    normal: poolBase => asV3(wUnpackNormal(frameWord(poolBase, POOL.normal))),
    tangent: poolBase => asV4(wUnpackTangent(frameWord(poolBase, POOL.tangent))),
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const job of all) job.live = false;
      referenceInput.bind = poolWords;
      referenceInput.morphPos = undefined;
      referenceInput.morphNrm = undefined;
      // Owned: the kernels, pool, job and anchor buffers. Borrowed and left alone: bones, bind buffers, morph textures.
      // WebGPU keeps a destroyed buffer alive until the work already submitted with it has finished; the ledger rows
      // likewise return only once that frame retires.
      for (const state of kinds) state.node.dispose();
      kinds.length = 0;
      for (const attribute of [pool, jobs, anchors]) freeAttribute(lastGpu, attribute);
      lastGpu = null;
      if (ledger) for (const name of held) ledger.release(name);
      held.length = 0;
    },
  };
}
