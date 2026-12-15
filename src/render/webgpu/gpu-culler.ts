// GPU culler (PLAN-FABLE-CHAR-MOTION 1.6.6, PLAN-ASTRA-ENV-WGPU sections 3 and 4): per-kind instance records, group
// bounds, indirect draw arguments and visible lists, culled by frustum and by a reverse-Z depth hierarchy in two phases.
//
// Frame order (High):
//   setFrame()                 unjittered view-projection now and last frame, light lists, cut and camera rotation
//   cull(gpu, 'previousHiZ')   clear counts; frustum; occlusion against last frame's pyramid in last frame's projection;
//                              groups it hides are marked for the retest
//   draw the prepass from the main lists
//   buildHiZ(gpu, depth)       the pyramid from this frame's prepass depth
//   cull(gpu, 'retest')        the marked groups against the fresh pyramid; survivors go to the retest list
//   draw the survivors (view index `views` of every handle)
// Smooth builds no pyramid and culls by frustum only.
//
// Layouts (bytes):
//   instance record, 64:  3 x vec4f affine rows (xyz + translation) | u32 packed tint | u32 raw aObj
//                         | u32 typed-payload index | u32 stable draw id          (one buffer, Float32Array + Uint32Array)
//   group bounds, 32:     centre xyz f32 | radius f32 | first instance | count (<= 64) | kind | flags
//   indirect, 20:         indexCount | instanceCount | firstIndex | baseVertex (i32) | firstInstance = 0
//   visible:              u32 instance indices, maxInstances per view; the vertex stage reads visible[base + instanceIndex]
//                         and takes every per-instance value from the record, because compaction order is not stable.
//
// Depth hierarchy: r32float, 5 levels from 960 x 600 (half the High internal size), each texel the minimum (the farthest
// depth under reverse Z) of a 2 x 2 block of the level below. Level sizes round down; the last column and row of a
// level also cover the trailing odd column and row of the level below, so no source texel is ever left out.
// A group is hidden only when its nearest possible depth is strictly below every covered minimum minus DEPTH_EPSILON.
import * as T from 'three/webgpu';
import { Fn, If, atomicAdd, atomicMax, atomicStore, bitcast, instanceIndex, mat4, storage, texture, textureStore, uint, uniform, uvec2, vec3, vec4, wgslFn } from 'three/tsl';
import { chainPixels, type GpuLedger, type LedgerOwner } from './ledger';

// ---------------------------------------------------------------------------------------------------------------------
// Public contract (1.6.6)
// ---------------------------------------------------------------------------------------------------------------------

export interface CullKind {
  readonly name: string; readonly indexCount: number; readonly firstIndex: number; readonly baseVertex: number;
  readonly maxInstances: number; readonly occlusion: boolean; readonly lightMask: number;
  /** Group bounds capacity. Default maxInstances (every run a single instance). */
  readonly maxGroups?: number;
  /** Ledger owner of this kind's buffers. Default 'char'. */
  readonly owner?: LedgerOwner;
}
export interface CullHandle {
  readonly kind: number;
  readonly records: Float32Array; readonly recordWords: Uint32Array;     // two views of one buffer
  readonly groups: Float32Array;
  setCounts(instances: number, groups: number): void; markDirty(firstInstance: number, count: number): void;
  readonly indirect: T.IndirectStorageBufferAttribute; indirectOffset(view: number): number;   // bytes
  readonly visible: T.StorageBufferAttribute; visibleBase(view: number): number;
  dispose(): void;
}
export interface GpuCuller {
  register(kind: CullKind): CullHandle;
  readonly views: number;                                       // camera, then one per light list
  cull(gpu: T.WebGPURenderer, phase: 'previousHiZ' | 'retest'): void;
  buildHiZ(gpu: T.WebGPURenderer, depth: T.Texture): void;
  /** CPU reference with identical math. Unit tests and ?cullcheck=1 compare against it. */
  reference(viewProj: Float32Array, hiZ: Float32Array | null, hiZW: number, hiZH: number, handle: CullHandle, out: Uint32Array): number;
  dispose(): void;
}

// ---------------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------------

export const RECORD_BYTES = 64;
export const RECORD_WORDS = RECORD_BYTES / 4;
export const GROUP_BYTES = 32;
export const GROUP_WORDS = GROUP_BYTES / 4;
export const INDIRECT_BYTES = 20;
export const INDIRECT_WORDS = INDIRECT_BYTES / 4;
export const GROUP_MAX_INSTANCES = 64;
/** Record words: rows at 0, 4, 8 (floats), then the four u32 words. */
export const RECORD = { row0: 0, row1: 4, row2: 8, tint: 12, aObj: 13, payload: 14, drawId: 15 } as const;
export const GROUP = { cx: 0, cy: 1, cz: 2, radius: 3, first: 4, count: 5, kind: 6, flags: 7 } as const;
export const INDIRECT = { indexCount: 0, instanceCount: 1, firstIndex: 2, baseVertex: 3, firstInstance: 4 } as const;
/**
 * Group flags. ALWAYS: never culled. NO_OCCLUSION: frustum only (alpha silhouettes the depth may not hold). FRESH is
 * the culler's own bit, set by markDirty and cleared after the next first phase: a new or moved asset is never hidden
 * by a pyramid that was drawn without it.
 */
export const GROUP_FLAG = { ALWAYS: 1, NO_OCCLUSION: 2, FRESH: 0x80000000 } as const;

export const HIZ_WIDTH = 960;
export const HIZ_HEIGHT = 600;
export const HIZ_LEVELS = 5;
/** Reservation for the pyramid: levels rounded up, an upper bound of the textures (levels rounded down). 3,069,120 B. */
export const HIZ_BYTES = chainPixels(HIZ_WIDTH, HIZ_HEIGHT, HIZ_LEVELS) * 4;
export const HIZ_LEDGER_ROW = 'hiZ';
/** Hi-Z texels added on each side of a projected rectangle: one half-resolution texel is 2 internal pixels. */
export const HIZ_GUARD = 1;
export const DEPTH_EPSILON = 1e-5;
/** Clip w at or below this is in front of (or behind) the near plane: such a group is never hidden by occlusion. */
export const NEAR_W = 1e-5;
/** Camera rotation per frame above which the previous pyramid is not trusted. */
export const MAX_ROTATION = (8 * Math.PI) / 180;
/** Default light lists after the camera. */
export const LIGHT_VIEWS = 3;

/** Decision codes of one group test. */
export const CULLED = 0, VISIBLE = 1, OCCLUDED = 2;

// ---------------------------------------------------------------------------------------------------------------------
// Records and groups
// ---------------------------------------------------------------------------------------------------------------------

const F32 = new Float32Array(1), U32 = new Uint32Array(F32.buffer);
function floatBits(x: number): number { F32[0] = x; return U32[0]; }

/** Writes instance record i. `rows` is the 3 x 4 affine matrix by rows: xyz then translation. */
export function packInstanceRecord(records: Float32Array, words: Uint32Array, i: number, rows: ArrayLike<number>,
  tint: number, aObj: number, payload: number, drawId: number): void {
  const o = i * RECORD_WORDS;
  for (let k = 0; k < 12; k++) records[o + k] = rows[k];
  words[o + RECORD.tint] = tint >>> 0; words[o + RECORD.aObj] = aObj >>> 0;
  words[o + RECORD.payload] = payload >>> 0; words[o + RECORD.drawId] = drawId >>> 0;
}

/** Writes group g. The radius must already include every displacement the vertex stage can add (wind, motion, guard). */
export function packGroup(groups: Float32Array, g: number, cx: number, cy: number, cz: number, radius: number,
  first: number, count: number, kind: number, flags: number): void {
  if (count > GROUP_MAX_INSTANCES) throw new RangeError(`group ${g}: ${count} instances, at most ${GROUP_MAX_INSTANCES}`);
  const o = g * GROUP_WORDS, words = new Uint32Array(groups.buffer, groups.byteOffset, groups.length);
  groups[o] = cx; groups[o + 1] = cy; groups[o + 2] = cz; groups[o + 3] = radius;
  words[o + GROUP.first] = first >>> 0; words[o + GROUP.count] = count >>> 0;
  words[o + GROUP.kind] = kind >>> 0; words[o + GROUP.flags] = flags >>> 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// Depth hierarchy (CPU reference)
// ---------------------------------------------------------------------------------------------------------------------

/** Width and height of each level, sizes halving and rounding down (at least 1). */
export function hiZLevels(width: number, height: number, levels = HIZ_LEVELS): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let l = 0; l < levels; l++) { out.push([width, height]); width = Math.max(1, width >> 1); height = Math.max(1, height >> 1); }
  return out;
}
/** Texels of the pyramid as allocated (levels rounded down). */
export function hiZTexels(width: number, height: number, levels = HIZ_LEVELS): number {
  return hiZLevels(width, height, levels).reduce((sum, [w, h]) => sum + w * h, 0);
}

const SPAN = new Int32Array(2);
/** Source texels [SPAN[0], SPAN[1]) under destination texel x. Same integer math as the WGSL hizSpan. */
function span(x: number, dst: number, src: number): void {
  if (src === 2 * dst || src === 2 * dst + 1) { SPAN[0] = 2 * x; SPAN[1] = x === dst - 1 ? src : 2 * x + 2; return; }
  SPAN[0] = Math.floor((x * src) / dst);
  SPAN[1] = x === dst - 1 ? src : Math.min(src, Math.floor(((x + 1) * src + dst - 1) / dst));
}

/**
 * Builds the packed pyramid from a depth image (reverse Z, row 0 at the top). Level l starts at the sum of the texel
 * counts of the levels before it. `out` must hold hiZTexels(hiZW, hiZH) floats.
 */
export function buildHiZReference(depth: Float32Array, depthW: number, depthH: number, hiZW: number, hiZH: number, out: Float32Array): Float32Array {
  let src = depth, srcW = depthW, srcH = depthH, srcOffset = 0, offset = 0, w = hiZW, h = hiZH;
  for (let l = 0; l < HIZ_LEVELS; l++) {
    for (let y = 0; y < h; y++) {
      span(y, h, srcH); const y0 = SPAN[0], y1 = SPAN[1];
      for (let x = 0; x < w; x++) {
        span(x, w, srcW); const x0 = SPAN[0], x1 = SPAN[1];
        let m = Infinity;
        for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) m = Math.min(m, src[srcOffset + sy * srcW + sx]);
        out[offset + y * w + x] = m;
      }
    }
    src = out; srcOffset = offset; srcW = w; srcH = h;
    offset += w * h; w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Group test (CPU reference). The WGSL below is the same procedure line for line.
// ---------------------------------------------------------------------------------------------------------------------

function plane(m: Float32Array, a: number, sa: number, b: number, sb: number, cx: number, cy: number, cz: number, r: number): boolean {
  // Plane = sa * row(a) + sb * row(b), rows of the column-major matrix m.
  const px = sa * m[a] + sb * m[b], py = sa * m[4 + a] + sb * m[4 + b], pz = sa * m[8 + a] + sb * m[8 + b], pw = sa * m[12 + a] + sb * m[12 + b];
  const l = Math.hypot(px, py, pz);
  return l <= 1e-12 || px * cx + py * cy + pz * cz + pw >= -r * l;
}
/** Sphere against the six clip planes (WebGPU depth 0..1, reverse Z: near at z = w, far at z = 0). */
export function frustumVisible(m: Float32Array, cx: number, cy: number, cz: number, r: number): boolean {
  return plane(m, 3, 1, 0, 1, cx, cy, cz, r) && plane(m, 3, 1, 0, -1, cx, cy, cz, r)
    && plane(m, 3, 1, 1, 1, cx, cy, cz, r) && plane(m, 3, 1, 1, -1, cx, cy, cz, r)
    && plane(m, 3, 1, 2, -1, cx, cy, cz, r) && plane(m, 2, 1, 2, 0, cx, cy, cz, r);
}

/**
 * True when the sphere is certainly hidden by the packed pyramid `hiZ` (level 0 is hiZW x hiZH) seen through `m`.
 * Projects the 8 corners of the sphere's box: the rectangle and the nearest depth of the box bound those of the sphere.
 */
export function hiZOccluded(m: Float32Array, cx: number, cy: number, cz: number, r: number, hiZ: Float32Array, hiZW: number, hiZH: number): boolean {
  let lox = Infinity, loy = Infinity, hix = -Infinity, hiy = -Infinity, zNear = 0;
  for (let k = 0; k < 8; k++) {
    const x = cx + ((k & 1) !== 0 ? r : -r), y = cy + ((k & 2) !== 0 ? r : -r), z = cz + ((k & 4) !== 0 ? r : -r);
    const qw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (qw <= NEAR_W) return false;
    const qx = (m[0] * x + m[4] * y + m[8] * z + m[12]) / qw, qy = (m[1] * x + m[5] * y + m[9] * z + m[13]) / qw;
    const qz = (m[2] * x + m[6] * y + m[10] * z + m[14]) / qw;
    lox = Math.min(lox, qx); hix = Math.max(hix, qx); loy = Math.min(loy, qy); hiy = Math.max(hiy, qy); zNear = Math.max(zNear, qz);
  }
  if (zNear >= 1) return false;
  const x0 = Math.floor((lox * 0.5 + 0.5) * hiZW) - HIZ_GUARD, x1 = Math.floor((hix * 0.5 + 0.5) * hiZW) + HIZ_GUARD;
  const y0 = Math.floor((0.5 - hiy * 0.5) * hiZH) - HIZ_GUARD, y1 = Math.floor((0.5 - loy * 0.5) * hiZH) + HIZ_GUARD;
  const maxX = hiZW - 1, maxY = hiZH - 1;
  if (x1 < 0 || y1 < 0 || x0 > maxX || y0 > maxY) return false;
  const ax = Math.min(Math.max(x0, 0), maxX), bx = Math.min(Math.max(x1, 0), maxX);
  const ay = Math.min(Math.max(y0, 0), maxY), by = Math.min(Math.max(y1, 0), maxY);
  let level = 0;
  while (level + 1 < HIZ_LEVELS && ((bx >> level) - (ax >> level) > 1 || (by >> level) - (ay >> level) > 1)) level++;
  let offset = 0, w = hiZW, h = hiZH;
  for (let l = 0; l < level; l++) { offset += w * h; w = Math.max(1, w >> 1); h = Math.max(1, h >> 1); }
  // Both ends clamp to the last texel: it also covers the trailing rows and columns the rounded-down size drops.
  const sx = Math.min(ax >> level, w - 1), sy = Math.min(ay >> level, h - 1);
  const ex = Math.min(bx >> level, w - 1), ey = Math.min(by >> level, h - 1);
  let min = Infinity;
  for (let y = sy; y <= ey; y++) for (let x = sx; x <= ex; x++) min = Math.min(min, hiZ[offset + y * w + x]);
  // Nothing read means nothing known: never hidden.
  return min !== Infinity && zNear < min - DEPTH_EPSILON;
}

/** One group: CULLED, VISIBLE or OCCLUDED. `hiZ` null means frustum only. */
export function decideGroup(viewProj: Float32Array, occlusionViewProj: Float32Array, cx: number, cy: number, cz: number, r: number,
  flags: number, hiZ: Float32Array | null, hiZW: number, hiZH: number): number {
  if ((flags & GROUP_FLAG.ALWAYS) !== 0) return VISIBLE;
  if (!frustumVisible(viewProj, cx, cy, cz, r)) return CULLED;
  if (hiZ === null || (flags & (GROUP_FLAG.NO_OCCLUSION | GROUP_FLAG.FRESH)) !== 0) return VISIBLE;
  return hiZOccluded(occlusionViewProj, cx, cy, cz, r, hiZ, hiZW, hiZH) ? OCCLUDED : VISIBLE;
}

/** Whether the first phase may use the previous pyramid at all. */
export function occlusionAllowed(s: { readonly hasHiZ: boolean; readonly previousValid: boolean; readonly cut: boolean; readonly rotation: number }): boolean {
  return s.hasHiZ && s.previousValid && !s.cut && s.rotation <= MAX_ROTATION;
}

/** Angle in radians between the rotation parts of two column-major view matrices. */
export function viewRotation(previousView: Float32Array, view: Float32Array): number {
  // trace(R_prev^T R) = 1 + 2 cos(angle)
  let trace = 0;
  for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) trace += previousView[c * 4 + r] * view[c * 4 + r];
  return Math.acos(Math.min(1, Math.max(-1, (trace - 1) / 2)));
}

// ---------------------------------------------------------------------------------------------------------------------
// WGSL
// ---------------------------------------------------------------------------------------------------------------------

type Include = NonNullable<Parameters<typeof wgslFn>[1]>;
const inc = (...fns: ReturnType<typeof wgslFn>[]) => fns as unknown as Include;
type UintUniform = T.Node<'uint'> & { value: number };
const asF = (n: unknown) => n as T.Node<'float'>;
const asU = (n: unknown) => n as T.Node<'uint'>;
const toFloat = (n: T.Node) => asF(bitcast(n, 'float'));

const wSpan = wgslFn(`
fn hizSpan(x: u32, dst: u32, src: u32) -> vec2u {
  if (src == 2u * dst || src == 2u * dst + 1u) { return vec2u(2u * x, select(2u * x + 2u, src, x == dst - 1u)); }
  return vec2u(x * src / dst, select(min(src, ((x + 1u) * src + dst - 1u) / dst), src, x == dst - 1u));
}`);
const wReduceDepth = wgslFn(`
fn hizReduceDepth(depth: texture_depth_2d, sx: vec2u, sy: vec2u) -> f32 {
  var m = 3.4e38;
  for (var y = sy.x; y < sy.y; y++) {
    for (var x = sx.x; x < sx.y; x++) { m = min(m, textureLoad(depth, vec2i(i32(x), i32(y)), 0)); }
  }
  return m;
}`);
const wReduce = wgslFn(`
fn hizReduce(src: texture_2d<f32>, sx: vec2u, sy: vec2u) -> f32 {
  var m = 3.4e38;
  for (var y = sy.x; y < sy.y; y++) {
    for (var x = sx.x; x < sx.y; x++) { m = min(m, textureLoad(src, vec2i(i32(x), i32(y)), 0).x); }
  }
  return m;
}`);
const wPlane = wgslFn(`
fn cullPlane(p: vec4f, c: vec3f, r: f32) -> bool {
  let l = length(p.xyz);
  return l <= 1e-12 || dot(p.xyz, c) + p.w >= -r * l;
}`);
const wFrustum = wgslFn(`
fn cullFrustum(m: mat4x4f, c: vec3f, r: f32) -> bool {
  let x = vec4f(m[0].x, m[1].x, m[2].x, m[3].x);
  let y = vec4f(m[0].y, m[1].y, m[2].y, m[3].y);
  let z = vec4f(m[0].z, m[1].z, m[2].z, m[3].z);
  let w = vec4f(m[0].w, m[1].w, m[2].w, m[3].w);
  return cullPlane(w + x, c, r) && cullPlane(w - x, c, r) && cullPlane(w + y, c, r) && cullPlane(w - y, c, r)
      && cullPlane(w - z, c, r) && cullPlane(z, c, r);
}`, inc(wPlane));
const wLoad = wgslFn(`
fn cullHiZLoad(h0: texture_2d<f32>, h1: texture_2d<f32>, h2: texture_2d<f32>, h3: texture_2d<f32>, h4: texture_2d<f32>, level: u32, p: vec2i) -> f32 {
  switch level {
    case 0u: { return textureLoad(h0, p, 0).x; }
    case 1u: { return textureLoad(h1, p, 0).x; }
    case 2u: { return textureLoad(h2, p, 0).x; }
    case 3u: { return textureLoad(h3, p, 0).x; }
    default: { return textureLoad(h4, p, 0).x; }
  }
}`);
const wOccluded = wgslFn(`
fn cullOccluded(m: mat4x4f, c: vec3f, r: f32, h0: texture_2d<f32>, h1: texture_2d<f32>, h2: texture_2d<f32>, h3: texture_2d<f32>, h4: texture_2d<f32>, size: vec2u) -> bool {
  var lo = vec2f(3.4e38); var hi = vec2f(-3.4e38); var zNear = 0.0;
  for (var k = 0u; k < 8u; k++) {
    let o = vec3f(select(-r, r, (k & 1u) != 0u), select(-r, r, (k & 2u) != 0u), select(-r, r, (k & 4u) != 0u));
    let q = m * vec4f(c + o, 1.0);
    if (q.w <= ${NEAR_W}) { return false; }
    lo = min(lo, q.xy / q.w); hi = max(hi, q.xy / q.w); zNear = max(zNear, q.z / q.w);
  }
  if (zNear >= 1.0) { return false; }
  let s = vec2f(size);
  let x0 = i32(floor((lo.x * 0.5 + 0.5) * s.x)) - ${HIZ_GUARD};
  let x1 = i32(floor((hi.x * 0.5 + 0.5) * s.x)) + ${HIZ_GUARD};
  let y0 = i32(floor((0.5 - hi.y * 0.5) * s.y)) - ${HIZ_GUARD};
  let y1 = i32(floor((0.5 - lo.y * 0.5) * s.y)) + ${HIZ_GUARD};
  let maxX = i32(size.x) - 1; let maxY = i32(size.y) - 1;
  if (x1 < 0 || y1 < 0 || x0 > maxX || y0 > maxY) { return false; }
  let ax = clamp(x0, 0, maxX); let bx = clamp(x1, 0, maxX); let ay = clamp(y0, 0, maxY); let by = clamp(y1, 0, maxY);
  var level = 0u;
  loop {
    if (level + 1u >= ${HIZ_LEVELS}u) { break; }
    if ((bx >> level) - (ax >> level) <= 1 && (by >> level) - (ay >> level) <= 1) { break; }
    level = level + 1u;
  }
  let dim = max(size >> vec2u(level), vec2u(1u));
  let sx = min(ax >> level, i32(dim.x) - 1); let sy = min(ay >> level, i32(dim.y) - 1);
  let ex = min(bx >> level, i32(dim.x) - 1); let ey = min(by >> level, i32(dim.y) - 1);
  var mn = 3.4e38;
  for (var y = sy; y <= ey; y++) {
    for (var x = sx; x <= ex; x++) { mn = min(mn, cullHiZLoad(h0, h1, h2, h3, h4, level, vec2i(x, y))); }
  }
  return mn < 3.4e38 && zNear < mn - ${DEPTH_EPSILON};
}`, inc(wLoad));
const wDecide = wgslFn(`
fn cullDecide(vp: mat4x4f, occVp: mat4x4f, c: vec3f, r: f32, flags: u32, occlusion: u32, h0: texture_2d<f32>, h1: texture_2d<f32>, h2: texture_2d<f32>, h3: texture_2d<f32>, h4: texture_2d<f32>, size: vec2u) -> u32 {
  if ((flags & ${GROUP_FLAG.ALWAYS}u) != 0u) { return ${VISIBLE}u; }
  if (!cullFrustum(vp, c, r)) { return ${CULLED}u; }
  if (occlusion == 0u || (flags & ${(GROUP_FLAG.NO_OCCLUSION | GROUP_FLAG.FRESH) >>> 0}u) != 0u) { return ${VISIBLE}u; }
  return select(${VISIBLE}u, ${OCCLUDED}u, cullOccluded(occVp, c, r, h0, h1, h2, h3, h4, size));
}`, inc(wFrustum, wOccluded));
const wDecideFrustum = wgslFn(`
fn cullDecideFrustum(vp: mat4x4f, c: vec3f, r: f32, flags: u32) -> u32 {
  if ((flags & ${GROUP_FLAG.ALWAYS}u) != 0u) { return ${VISIBLE}u; }
  return select(${CULLED}u, ${VISIBLE}u, cullFrustum(vp, c, r));
}`, inc(wFrustum));
const wRetest = wgslFn(`
fn cullRetest(vp: mat4x4f, c: vec3f, r: f32, fresh: u32, h0: texture_2d<f32>, h1: texture_2d<f32>, h2: texture_2d<f32>, h3: texture_2d<f32>, h4: texture_2d<f32>, size: vec2u) -> u32 {
  if (fresh == 0u) { return ${VISIBLE}u; }
  return select(${VISIBLE}u, ${OCCLUDED}u, cullOccluded(vp, c, r, h0, h1, h2, h3, h4, size));
}`, inc(wOccluded));

// ---------------------------------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------------------------------

export interface CullFrame {
  /** Unjittered view-projection of the camera this frame and last frame (column-major, reverse Z, depth 0..1). */
  readonly viewProj: Float32Array; readonly previousViewProj: Float32Array;
  /** One per light list, in view order 1..views-1. Missing lists keep their last matrix. */
  readonly lightViewProj?: readonly Float32Array[];
  /** A camera cut, a history reset or the first frame after a window swap: the previous pyramid is not used. */
  readonly cut: boolean;
  /** Camera rotation since last frame in radians (viewRotation). */
  readonly rotation: number;
}

export interface GpuCullerOptions {
  readonly ledger?: GpuLedger;
  /** Light lists after the camera. Default LIGHT_VIEWS. */
  readonly lightViews?: number;
  /** Level-0 size of the pyramid, or null for Smooth (frustum only, no pyramid, 0 B). Default 960 x 600. */
  readonly hiZ?: { readonly width: number; readonly height: number } | null;
}

export interface CullKernels { readonly clear: T.ComputeNode; readonly cull: T.ComputeNode; readonly retest: T.ComputeNode | null; readonly fixup: T.ComputeNode }

export interface CullHandleRuntime extends CullHandle {
  readonly cullKind: CullKind;
  readonly recordBuffer: T.StorageBufferAttribute;
  readonly groupBuffer: T.StorageBufferAttribute;
  readonly groupWords: Uint32Array;
  readonly instances: number;
  readonly groupCount: number;
  readonly bytes: number;
}

export interface GpuCullerRuntime extends GpuCuller {
  /** Returns whether the retest phase queued work that requires a survivor draw. */
  cull(gpu: T.WebGPURenderer, phase: 'previousHiZ' | 'retest'): boolean;
  register(kind: CullKind): CullHandleRuntime;
  /** Same as reference(), with a separate projection for the occlusion test (last frame's for the first phase). */
  reference(viewProj: Float32Array, hiZ: Float32Array | null, hiZW: number, hiZH: number, handle: CullHandle, out: Uint32Array, occlusionViewProj?: Float32Array): number;
  /**
   * Both phases on the CPU, as cull() runs them: the first against `previousHiZ` in `previousViewProj` when `allowed`,
   * then the groups it hid against `freshHiZ` (null: missing depth, every candidate survives). Returns [main, retest].
   */
  referenceTwoPhase(viewProj: Float32Array, previousViewProj: Float32Array, previousHiZ: Float32Array | null, freshHiZ: Float32Array | null,
    hiZW: number, hiZH: number, handle: CullHandle, main: Uint32Array, retest: Uint32Array, allowed: boolean): Int32Array;
  setFrame(frame: CullFrame): void;
  /** The pyramid levels (EnvTargets.hiZ). Empty on Smooth. */
  readonly hiZ: readonly T.StorageTexture[];
  readonly hiZSize: readonly [number, number] | null;
  /** Whether the last first phase used occlusion. */
  readonly occlusionActive: boolean;
  /** View index of the camera's retest survivors in indirectOffset and visibleBase. Equals views. */
  readonly retestView: number;
  kernels(handle: CullHandle): CullKernels;
  /**
   * The pyramid kernels for a depth texture at its current size. A resize of the same texture rebuilds them, disposes
   * the old ones and invalidates the history; buildHiZ marks the pyramid valid again once every level is dispatched.
   */
  hiZKernels(depth: T.Texture): readonly T.ComputeNode[];
}

class Handle implements CullHandleRuntime {
  readonly records: Float32Array; readonly recordWords: Uint32Array; readonly groups: Float32Array; readonly groupWords: Uint32Array;
  readonly recordBuffer: T.StorageBufferAttribute; readonly groupBuffer: T.StorageBufferAttribute;
  readonly indirect: T.IndirectStorageBufferAttribute; readonly visible: T.StorageBufferAttribute;
  readonly occluded: T.StorageBufferAttribute; readonly overflow: T.StorageBufferAttribute;
  readonly instancesU = uniform(0, 'uint') as unknown as UintUniform;
  readonly groupsU = uniform(0, 'uint') as unknown as UintUniform;
  readonly occlusionU = uniform(0, 'uint') as unknown as UintUniform;
  readonly maxGroups: number; readonly bytes: number;
  instances = 0; groupCount = 0; fresh = true; live = true;
  dirtyMin = Infinity; dirtyMax = -1; groupsDirty = true; freshGroups = false;
  kernels: CullKernels | null = null;
  private readonly recordRange = { start: 0, count: 0 };

  /** `kind` is unique for the culler's lifetime, so the ledger key `cull:<name>:<kind>` never names two live handles. */
  constructor(readonly kind: number, readonly cullKind: CullKind, readonly regions: number, private readonly onDispose: (h: Handle) => void) {
    const max = cullKind.maxInstances;
    this.maxGroups = cullKind.maxGroups ?? max;
    const recordBytes = new ArrayBuffer(max * RECORD_BYTES);
    this.records = new Float32Array(recordBytes); this.recordWords = new Uint32Array(recordBytes);
    const groupBytes = new ArrayBuffer(this.maxGroups * GROUP_BYTES);
    this.groups = new Float32Array(groupBytes); this.groupWords = new Uint32Array(groupBytes);
    this.recordBuffer = new T.StorageBufferAttribute(this.records, 4);
    this.groupBuffer = new T.StorageBufferAttribute(this.groupWords, 1);
    const indirect = new Uint32Array(regions * INDIRECT_WORDS);
    for (let r = 0; r < regions; r++) writeIndirect(indirect, r, cullKind, 0);
    this.indirect = new T.IndirectStorageBufferAttribute(indirect, 1);
    this.visible = new T.StorageBufferAttribute(new Uint32Array(regions * max), 1);
    this.occluded = new T.StorageBufferAttribute(new Uint32Array(this.maxGroups), 1);
    this.overflow = new T.StorageBufferAttribute(new Uint32Array(regions), 1);
    this.bytes = max * RECORD_BYTES + this.maxGroups * GROUP_BYTES + regions * INDIRECT_BYTES + regions * max * 4 + this.maxGroups * 4 + regions * 4;
  }
  setCounts(instances: number, groups: number) {
    if (!Number.isInteger(instances) || instances < 0 || instances > this.cullKind.maxInstances) throw new RangeError(`${this.cullKind.name}: ${instances} instances, capacity ${this.cullKind.maxInstances}`);
    if (!Number.isInteger(groups) || groups < 0 || groups > this.maxGroups) throw new RangeError(`${this.cullKind.name}: ${groups} groups, capacity ${this.maxGroups}`);
    this.instances = instances; this.groupCount = groups;
    this.instancesU.value = instances; this.groupsU.value = groups;
    this.groupsDirty = true;
  }
  markDirty(firstInstance: number, count: number) {
    if (count <= 0) return;
    this.dirtyMin = Math.min(this.dirtyMin, firstInstance); this.dirtyMax = Math.max(this.dirtyMax, firstInstance + count);
    const end = firstInstance + count;
    for (let g = 0; g < this.groupCount; g++) {
      const o = g * GROUP_WORDS, first = this.groupWords[o + GROUP.first], n = this.groupWords[o + GROUP.count];
      if (first < end && first + n > firstInstance) { this.groupWords[o + GROUP.flags] = (this.groupWords[o + GROUP.flags] | GROUP_FLAG.FRESH) >>> 0; this.freshGroups = true; }
    }
    this.groupsDirty = true;
  }
  indirectOffset(view: number) { this.checkView(view); return view * INDIRECT_BYTES; }
  visibleBase(view: number) { this.checkView(view); return view * this.cullKind.maxInstances; }
  private checkView(view: number) { if (!Number.isInteger(view) || view < 0 || view >= this.regions) throw new RangeError(`${this.cullKind.name}: view ${view} is not 0..${this.regions - 1}`); }
  /** Uploads what changed since the last frame. */
  upload() {
    if (this.dirtyMax >= 0) {
      const ranges = this.recordBuffer.updateRanges, range = this.recordRange;
      const start = this.dirtyMin * RECORD_WORDS, end = this.dirtyMax * RECORD_WORDS;
      if (ranges.includes(range)) {
        const pendingEnd = range.start + range.count;
        range.start = Math.min(range.start, start);
        range.count = Math.max(pendingEnd, end) - range.start;
      } else {
        range.start = start;
        range.count = end - start;
        ranges.push(range);
      }
      this.recordBuffer.needsUpdate = true;
      this.dirtyMin = Infinity; this.dirtyMax = -1;
    }
    if (this.groupsDirty) { this.groupBuffer.needsUpdate = true; this.groupsDirty = false; }
  }
  /** After a first phase: FRESH lasts one frame. */
  clearFresh() {
    this.fresh = false;
    if (!this.freshGroups) return;
    for (let g = 0; g < this.groupCount; g++) this.groupWords[g * GROUP_WORDS + GROUP.flags] &= ~GROUP_FLAG.FRESH >>> 0;
    this.freshGroups = false; this.groupsDirty = true;
  }
  dispose() { if (this.live) { this.live = false; this.onDispose(this); } }
  /** The buffers and kernels this handle created. */
  owned(): Array<T.BufferAttribute> {
    return [this.recordBuffer, this.groupBuffer, this.indirect, this.visible, this.occluded, this.overflow];
  }
}

/** Frees a storage buffer the renderer uploaded. r186 has no public call for it; this is the table geometry disposal uses. */
function freeAttribute(gpu: T.WebGPURenderer | null, attribute: T.BufferAttribute) {
  (gpu as unknown as { _attributes?: { delete(a: T.BufferAttribute): unknown } } | null)?._attributes?.delete(attribute);
}
function disposeKernels(k: CullKernels | null) {
  if (!k) return;
  k.clear.dispose(); k.cull.dispose(); k.retest?.dispose(); k.fixup.dispose();
}

/** Ledger row of the view matrix buffer (camera, previous camera, light views; 320 B with 3 lights). */
export const VIEWS_LEDGER_ROW = 'cull-views';

function writeIndirect(words: Uint32Array, region: number, kind: CullKind, instances: number) {
  const o = region * INDIRECT_WORDS;
  words[o + INDIRECT.indexCount] = kind.indexCount; words[o + INDIRECT.instanceCount] = instances;
  words[o + INDIRECT.firstIndex] = kind.firstIndex; words[o + INDIRECT.baseVertex] = kind.baseVertex >>> 0;
  words[o + INDIRECT.firstInstance] = 0;
}

export function createGpuCuller(options: GpuCullerOptions = {}): GpuCullerRuntime {
  const lightViews = options.lightViews ?? LIGHT_VIEWS;
  if (!Number.isInteger(lightViews) || lightViews < 0 || lightViews > 8) throw new RangeError(`light views ${lightViews} is not 0..8`);
  const views = 1 + lightViews, regions = views + 1, retestView = views;
  const ledger = options.ledger;
  const viewBytes = (views + 1) * 16 * 4;
  if (ledger && !ledger.reserve(VIEWS_LEDGER_ROW, viewBytes, 'core')) throw new RangeError(`${viewBytes} B of cull view matrices do not fit the GPU ledger`);
  const wanted = options.hiZ === undefined ? { width: HIZ_WIDTH, height: HIZ_HEIGHT } : options.hiZ;
  const hiZBytes = wanted ? chainPixels(wanted.width, wanted.height, HIZ_LEVELS) * 4 : 0;
  // The hierarchy size is fixed here, independent of the depth size, so a depth resize never replaces these textures.
  const hiZGranted = wanted !== null && (!ledger || ledger.reserve(HIZ_LEDGER_ROW, hiZBytes, 'core'));
  const hiZSize: [number, number] | null = hiZGranted && wanted ? [wanted.width, wanted.height] : null;
  const hiZ: T.StorageTexture[] = [];
  if (hiZSize) {
    for (const [w, h] of hiZLevels(hiZSize[0], hiZSize[1])) {
      const t = new T.StorageTexture(w, h);
      t.format = T.RedFormat; t.type = T.FloatType; t.minFilter = T.NearestFilter; t.magFilter = T.NearestFilter; t.generateMipmaps = false;
      hiZ.push(t);
    }
  }

  // View matrices: camera now, camera last frame, then the light lists. Matrix slot of view v: 0 for the camera, v + 1.
  const viewData = new Float32Array((views + 1) * 16);
  const viewBuffer = new T.StorageBufferAttribute(viewData, 4);
  const fresh = uniform(0, 'uint') as unknown as UintUniform;
  const handles: Handle[] = [];
  let serial = 0, builtSerial = -2, occlusionActive = false, disposed = false;
  let nextKind = 0, lastGpu: T.WebGPURenderer | null = null;
  // Level 0 bakes the depth size into its spans, so the cache key is the texture and its size.
  let depthSource: T.Texture | null = null, depthW = 0, depthH = 0, depthKernels: T.ComputeNode[] = [];

  const hiZRead = () => hiZ.map(t => { const n = texture(t); n.sampler = false; return n; });

  const viewRead = storage(viewBuffer, 'vec4', viewData.length / 4).toReadOnly();
  function viewMatrix(slot: T.Node<'uint'>) {
    const m = viewRead;
    const base = slot.mul(uint(4));
    return mat4(m.element(base), m.element(base.add(uint(1))), m.element(base.add(uint(2))), m.element(base.add(uint(3))));
  }

  function buildKernels(h: Handle): CullKernels {
    const kind = h.cullKind, max = kind.maxInstances;
    const groups = storage(h.groupBuffer, 'uint', h.groupWords.length).toReadOnly();
    const visible = storage(h.visible, 'uint', regions * max);
    const occluded = storage(h.occluded, 'uint', h.maxGroups);
    const counts = storage(h.indirect, 'uint', regions * INDIRECT_WORDS).toAtomic();
    const overflow = storage(h.overflow, 'uint', regions).toAtomic();
    const group = (g: T.Node<'uint'>) => {
      const o = g.mul(uint(GROUP_WORDS)).toVar();
      return {
        centre: vec3(toFloat(groups.element(o)), toFloat(groups.element(o.add(uint(1)))), toFloat(groups.element(o.add(uint(2))))).toVar(),
        radius: toFloat(groups.element(o.add(uint(GROUP.radius)))).toVar(),
        first: groups.element(o.add(uint(GROUP.first))).toVar(),
        count: groups.element(o.add(uint(GROUP.count))),
        flags: groups.element(o.add(uint(GROUP.flags))),
      };
    };
    const scatter = (region: T.Node<'uint'>, instance: T.Node<'uint'>) => {
      const slot = asU(atomicAdd(counts.element(region.mul(uint(INDIRECT_WORDS)).add(uint(INDIRECT.instanceCount))), uint(1))).toVar();
      If(slot.greaterThanEqual(h.instancesU), () => { atomicMax(overflow.element(region), uint(1)); });
      If(slot.lessThan(uint(max)), () => { visible.element(region.mul(uint(max)).add(slot)).assign(instance); });
    };

    // Counts back to zero and the draw arguments rewritten, overflow flags cleared.
    const clear = Fn(() => {
      const i = instanceIndex, region = i.div(uint(INDIRECT_WORDS)), word = i.mod(uint(INDIRECT_WORDS));
      const value = asU(word.equal(uint(INDIRECT.indexCount)).select(uint(kind.indexCount),
        word.equal(uint(INDIRECT.firstIndex)).select(uint(kind.firstIndex), word.equal(uint(INDIRECT.baseVertex)).select(uint(kind.baseVertex >>> 0), uint(0)))));
      atomicStore(counts.element(i), value);
      If(word.equal(uint(0)), () => { atomicStore(overflow.element(region), uint(0)); });
    })().compute(regions * INDIRECT_WORDS, [64]).setName(`cull-clear:${kind.name}`) as T.ComputeNode;

    // First phase: one invocation per (view, group, lane).
    const cull = Fn(() => {
      const i = instanceIndex;
      const lane = i.mod(uint(GROUP_MAX_INSTANCES));
      const perView = asU(h.groupsU.equal(uint(0)).select(uint(GROUP_MAX_INSTANCES), h.groupsU.mul(uint(GROUP_MAX_INSTANCES))));
      const view = i.div(perView).toVar();
      const g = i.mod(perView).div(uint(GROUP_MAX_INSTANCES)).toVar();
      const gr = group(g);
      const camera = view.equal(uint(0));
      const vp = viewMatrix(asU(camera.select(uint(0), view.add(uint(1)))));
      const decision = (hiZSize
        ? asU(wDecide(vp, viewMatrix(uint(1)), gr.centre, gr.radius, gr.flags, asU(camera.select(h.occlusionU, uint(0))), ...hiZRead(), uvec2(hiZSize[0], hiZSize[1])))
        : asU(wDecideFrustum(vp, gr.centre, gr.radius, gr.flags))).toVar();
      If(camera.and(lane.equal(uint(0))), () => { occluded.element(g).assign(asU(decision.equal(uint(OCCLUDED)).select(uint(1), uint(0)))); });
      const listed = camera.or(uint(kind.lightMask).shiftRight(view.sub(uint(1))).bitAnd(uint(1)).equal(uint(1)));
      const instance = gr.first.add(lane);
      If(decision.equal(uint(VISIBLE)).and(listed).and(lane.lessThan(gr.count)).and(instance.lessThan(h.instancesU)), () => { scatter(view, instance); });
    })().compute(Math.max(1, views * h.maxGroups * GROUP_MAX_INSTANCES), [GROUP_MAX_INSTANCES]).setName(`cull:${kind.name}`) as T.ComputeNode;

    // Second phase: the camera's hidden groups against the fresh pyramid.
    const retest = hiZSize ? Fn(() => {
      const i = instanceIndex, lane = i.mod(uint(GROUP_MAX_INSTANCES)), g = i.div(uint(GROUP_MAX_INSTANCES)).toVar();
      If(occluded.element(g).equal(uint(1)), () => {
        const gr = group(g);
        const decision = asU(wRetest(viewMatrix(uint(0)), gr.centre, gr.radius, fresh, ...hiZRead(), uvec2(hiZSize[0], hiZSize[1])));
        const instance = gr.first.add(lane);
        If(decision.equal(uint(VISIBLE)).and(lane.lessThan(gr.count)).and(instance.lessThan(h.instancesU)), () => { scatter(uint(retestView), instance); });
      });
    })().compute(Math.max(1, h.maxGroups * GROUP_MAX_INSTANCES), [GROUP_MAX_INSTANCES]).setName(`cull-retest:${kind.name}`) as T.ComputeNode : null;

    // Overflow: the list is not trusted, so the kind draws every instance in order for this frame.
    const fixup = Fn(() => {
      const i = instanceIndex, region = i.div(uint(max)), k = i.mod(uint(max));
      If(atomicMax(overflow.element(region), uint(0)).notEqual(uint(0)), () => {
        If(k.lessThan(h.instancesU), () => { visible.element(i).assign(k); });
        If(k.equal(uint(0)), () => { atomicStore(counts.element(region.mul(uint(INDIRECT_WORDS)).add(uint(INDIRECT.instanceCount))), h.instancesU); });
      });
    })().compute(Math.max(1, regions * max), [64]).setName(`cull-fixup:${kind.name}`) as T.ComputeNode;
    return { clear, cull, retest, fixup };
  }

  function buildHiZKernels(depth: T.Texture): T.ComputeNode[] {
    const size = hiZSize!, levels = hiZLevels(size[0], size[1]);
    const image = depth.image as { width: number; height: number };
    const out: T.ComputeNode[] = [];
    for (let l = 0; l < levels.length; l++) {
      const [w, h] = levels[l], [sw, sh] = l === 0 ? [image.width, image.height] : levels[l - 1];
      const src = texture(l === 0 ? depth : hiZ[l - 1]); src.sampler = false;
      const dst = hiZ[l];
      out.push(Fn(() => {
        const x = instanceIndex.mod(uint(w)), y = instanceIndex.div(uint(w));
        const sx = wSpan(x, uint(w), uint(sw)), sy = wSpan(y, uint(h), uint(sh));
        const m = asF(l === 0 ? wReduceDepth(src, sx, sy) : wReduce(src, sx, sy));
        textureStore(dst, uvec2(x, y), vec4(m, 0, 0, 1)).toWriteOnly();
      })().compute(w * h, [64]).setName(`hiz:${l}`) as T.ComputeNode);
    }
    return out;
  }

  /** The pyramid kernels for `depth` as it is now. Any change of texture or size drops the history. */
  function pyramidKernels(depth: T.Texture): T.ComputeNode[] {
    const image = depth.image as { width: number; height: number };
    if (depthSource === depth && depthW === image.width && depthH === image.height) return depthKernels;
    for (const k of depthKernels) k.dispose();
    depthSource = depth; depthW = image.width; depthH = image.height;
    depthKernels = buildHiZKernels(depth);
    builtSerial = -2;
    return depthKernels;
  }

  function kernelsOf(handle: CullHandle): CullKernels {
    const h = handle as Handle;
    if (!(h instanceof Handle) || !h.live) throw new Error('not a live handle of this culler');
    return h.kernels ??= buildKernels(h);
  }

  function reference(viewProj: Float32Array, hiZData: Float32Array | null, hiZW: number, hiZH: number, handle: CullHandle, out: Uint32Array, occlusionViewProj = viewProj): number {
    const h = handle as Handle, words = h.groupWords;
    let n = 0, overflowed = false;
    for (let g = 0; g < h.groupCount; g++) {
      const o = g * GROUP_WORDS;
      const d = decideGroup(viewProj, occlusionViewProj, h.groups[o], h.groups[o + 1], h.groups[o + 2], h.groups[o + 3], words[o + GROUP.flags], hiZData, hiZW, hiZH);
      if (d !== VISIBLE) continue;
      n = scatterReference(h, words[o + GROUP.first], words[o + GROUP.count], out, n);
      if (n < 0) { overflowed = true; break; }
    }
    return overflowed ? fallbackReference(h, out) : n;
  }
  // Appends the group's in-range instances. -1 on overflow (more entries than instances, or than `out` holds).
  function scatterReference(h: Handle, first: number, count: number, out: Uint32Array, n: number): number {
    for (let lane = 0; lane < Math.min(count, GROUP_MAX_INSTANCES); lane++) {
      const instance = first + lane;
      if (instance >= h.instances) continue;
      if (n >= h.instances || n >= out.length) return -1;
      out[n++] = instance;
    }
    return n;
  }
  function fallbackReference(h: Handle, out: Uint32Array): number {
    const n = Math.min(h.instances, out.length);
    for (let i = 0; i < n; i++) out[i] = i;
    return n;
  }

  const PHASES = new Int32Array(2);
  const occlusionFrame = { hasHiZ: hiZSize !== null, previousValid: false, cut: true, rotation: 0 };
  return {
    views,
    retestView,
    hiZ,
    hiZSize,
    get occlusionActive() { return occlusionActive; },
    register(kind) {
      if (disposed) throw new Error('culler disposed');
      if (!Number.isInteger(kind.maxInstances) || kind.maxInstances <= 0) throw new RangeError(`${kind.name}: maxInstances ${kind.maxInstances}`);
      const id = nextKind++, key = `cull:${kind.name}:${id}`;
      const h = new Handle(id, kind, regions, gone => {
        // The GPU frees the buffers once the work already submitted with them is done; the ledger row waits likewise.
        disposeKernels(gone.kernels);
        gone.kernels = null;
        for (const attribute of gone.owned()) freeAttribute(lastGpu, attribute);
        if (ledger) ledger.release(key);
        const at = handles.indexOf(gone);
        if (at >= 0) handles.splice(at, 1);
      });
      if (ledger && !ledger.reserve(key, h.bytes, kind.owner ?? 'char')) {
        throw new RangeError(`${kind.name}: ${h.bytes} B of cull buffers do not fit the GPU ledger`);
      }
      handles.push(h);
      return h;
    },
    setFrame(frame) {
      viewData.set(frame.viewProj, 0);
      viewData.set(frame.previousViewProj, 16);
      const lights = frame.lightViewProj;
      if (lights) for (let v = 0; v < Math.min(lights.length, lightViews); v++) viewData.set(lights[v], (v + 2) * 16);
      viewBuffer.needsUpdate = true;
      occlusionFrame.cut = frame.cut;
      occlusionFrame.rotation = frame.rotation;
    },
    cull(gpu, phase) {
      if (disposed) return false;
      lastGpu = gpu;
      if (phase === 'previousHiZ') {
        serial++;
        occlusionFrame.previousValid = builtSerial === serial - 1;
        occlusionActive = occlusionAllowed(occlusionFrame);
        for (let i = 0; i < handles.length; i++) {
          const h = handles[i];
          const k = kernelsOf(h);
          h.occlusionU.value = occlusionActive && h.cullKind.occlusion && !h.fresh ? 1 : 0;
          h.upload();
          k.cull.count = Math.max(1, views * h.groupCount * GROUP_MAX_INSTANCES);
          void gpu.compute(k.clear);
          if (h.groupCount > 0) void gpu.compute(k.cull);
          void gpu.compute(k.fixup);
          h.clearFresh();
        }
        return false;
      }
      fresh.value = builtSerial === serial ? 1 : 0;
      if (!occlusionActive) return false;
      let dispatched = false;
      for (let i = 0; i < handles.length; i++) {
        const h = handles[i];
        const k = kernelsOf(h);
        if (!k.retest || h.groupCount === 0 || h.occlusionU.value === 0) continue;
        k.retest.count = h.groupCount * GROUP_MAX_INSTANCES;
        void gpu.compute(k.retest);
        void gpu.compute(k.fixup);
        dispatched = true;
      }
      return dispatched;
    },
    buildHiZ(gpu, depth) {
      if (disposed || !hiZSize) return;
      lastGpu = gpu;
      const kernels = pyramidKernels(depth);
      for (let i = 0; i < kernels.length; i++) void gpu.compute(kernels[i]);
      builtSerial = serial;     // valid only now that every level is queued
    },
    reference,
    referenceTwoPhase(viewProj, previousViewProj, previousHiZ, freshHiZ, hiZW, hiZH, handle, main, retest, allowed) {
      const h = handle as Handle, words = h.groupWords;
      let n1 = 0, n2 = 0, over1 = false, over2 = false;
      for (let g = 0; g < h.groupCount; g++) {
        const o = g * GROUP_WORDS, cx = h.groups[o], cy = h.groups[o + 1], cz = h.groups[o + 2], r = h.groups[o + 3];
        const flags = words[o + GROUP.flags], first = words[o + GROUP.first], count = words[o + GROUP.count];
        const occlusion = allowed && h.cullKind.occlusion ? previousHiZ : null;
        const d = decideGroup(viewProj, previousViewProj, cx, cy, cz, r, flags, occlusion, hiZW, hiZH);
        if (d === VISIBLE && !over1) { n1 = scatterReference(h, first, count, main, n1); if (n1 < 0) over1 = true; }
        if (d !== OCCLUDED || over2) continue;
        if (freshHiZ !== null && hiZOccluded(viewProj, cx, cy, cz, r, freshHiZ, hiZW, hiZH)) continue;
        n2 = scatterReference(h, first, count, retest, n2);
        if (n2 < 0) over2 = true;
      }
      PHASES[0] = over1 ? fallbackReference(h, main) : n1;
      PHASES[1] = over2 ? fallbackReference(h, retest) : n2;
      return PHASES;
    },
    kernels: kernelsOf,
    hiZKernels(depth) {
      if (!hiZSize || disposed) return [];
      return pyramidKernels(depth);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const h of handles.slice()) h.dispose();
      // Owned: view buffer, pyramid textures and kernels. The scene depth texture belongs to its render target.
      for (const k of depthKernels) k.dispose();
      depthKernels = []; depthSource = null;
      for (const t of hiZ) t.dispose();
      hiZ.length = 0;
      freeAttribute(lastGpu, viewBuffer);
      lastGpu = null;
      builtSerial = -2; occlusionActive = false;
      if (ledger) ledger.release(VIEWS_LEDGER_ROW);
      if (hiZGranted && ledger) ledger.release(HIZ_LEDGER_ROW);
    },
  };
}

/** Bytes of one record, group and indirect entry, for layout checks. */
export const LAYOUT = { record: RECORD_BYTES, group: GROUP_BYTES, indirect: INDIRECT_BYTES } as const;
/** Floats of a 4 x 4 matrix as the culler stores it (column-major). */
export const MATRIX_FLOATS = 16;
export { floatBits as cullFloatBits };
