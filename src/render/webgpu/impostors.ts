import * as T from 'three/webgpu';
import {
  cameraPosition, dFdx, dFdy, float, instancedBufferAttribute, interleavedGradientNoise, mix,
  positionGeometry, screenCoordinate, smoothstep, texture, varying, vec3, vec4, wgslFn,
} from 'three/tsl';
import type { LightBridge } from './env-passes';

// Wave E3 far crowns: 12 prebaked full-sphere octahedral archetypes drawn as
// camera-facing billboards in the 60–140 m band. Each layer holds an 8 × 8 atlas
// of views. A pixel ray-casts into the three views around the instance's view
// direction, parallax-corrects with the baked depth and blends them. Lighting is
// dynamic through the LightBridge; nothing in the bake carries sun, ground or
// lens holes. Samplers per fragment: two (albedo/coverage, normal/depth) plus
// whatever the bridge binds, which the E/1.1 lock caps at SH + PMREM.

type V2 = T.Node<'vec2'>;
type V3 = T.Node<'vec3'>;
type V4 = T.Node<'vec4'>;
type F = T.Node<'float'>;
type M4 = T.Node<'mat4'>;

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
export const IMPOSTOR_CAP_BYTES: Readonly<Record<ImpostorTier, number>> = { high: 4.5 * MiB, smooth: 1.5 * MiB };
/** Uncompressed procedural fallback edge. 128² RGBA8 × 24 layers, one mip, fits the Smooth cap exactly. */
export const IMPOSTOR_FALLBACK_SIZE = 128;
/** Guard band in frame texels so bilinear and the coarsest mip never read a neighbouring view. */
export const IMPOSTOR_GUARD_TEXELS = 1.5;
/** Fraction of intercepted diffuse energy the wrapped back lobe may take (scaled by 1 − thickness). */
export const CROWN_BACK_SHARE = 0.35;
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
  const l = Math.hypot(px, y, pz) || 1;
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

/**
 * The 8 × 8 view grid puts frames at k/7. Find the cell triangle around (u, v)
 * and write [ix0, iy0, ix1, iy1, ix2, iy2, w0, w1, w2] with Σw = 1.
 */
export function viewBlend(u: number, v: number, out: Out): Out {
  const g = IMPOSTOR_GRID - 1;
  const gx = Math.min(1, Math.max(0, u)) * g, gy = Math.min(1, Math.max(0, v)) * g;
  const cx = Math.min(Math.floor(gx), g - 1), cy = Math.min(Math.floor(gy), g - 1);
  const fx = gx - cx, fy = gy - cy;
  if (fx + fy <= 1) {
    out[0] = cx; out[1] = cy; out[2] = cx + 1; out[3] = cy; out[4] = cx; out[5] = cy + 1;
    out[6] = 1 - fx - fy; out[7] = fx; out[8] = fy;
  } else {
    out[0] = cx + 1; out[1] = cy + 1; out[2] = cx + 1; out[3] = cy; out[4] = cx; out[5] = cy + 1;
    out[6] = fx + fy - 1; out[7] = 1 - fy; out[8] = 1 - fx;
  }
  return out;
}
export function frameDirection(ix: number, iy: number, out: Out): Out {
  const g = IMPOSTOR_GRID - 1;
  return octDecodeY(ix / g, iy / g, out);
}
/** Right then up for a view direction d (toward the viewer). The −Y corner frames switch up axis, as in WGSL. */
export function frameBasis(dx: number, dy: number, dz: number, out: Out): Out {
  const ux = 0, uy = Math.abs(dy) > 0.999 ? 0 : 1, uz = Math.abs(dy) > 0.999 ? 1 : 0;
  let rx = uy * dz - uz * dy, ry = uz * dx - ux * dz, rz = ux * dy - uy * dx;
  const l = Math.hypot(rx, ry, rz) || 1;
  rx /= l; ry /= l; rz /= l;
  out[0] = rx; out[1] = ry; out[2] = rz;
  out[3] = dy * rz - dz * ry; out[4] = dz * rx - dx * rz; out[5] = dx * ry - dy * rx;
  return out;
}

const scratchDir = new Float64Array(3), scratchBasis = new Float64Array(6);
/**
 * Cast the crown-local ray o + r·t into frame (ix, iy) at baked height h along
 * the frame direction. Writes [u, v, valid, inside]. Frames that face away from
 * the ray are invalid back projections and must get zero weight.
 */
export function frameUV(ox: number, oy: number, oz: number, rx: number, ry: number, rz: number,
                        ix: number, iy: number, h: number, guard: number, out: Out): Out {
  const d = frameDirection(ix, iy, scratchDir), b = frameBasis(d[0], d[1], d[2], scratchBasis);
  const denom = rx * d[0] + ry * d[1] + rz * d[2];
  const t = (h - (ox * d[0] + oy * d[1] + oz * d[2])) / Math.min(denom, -0.02);
  const hx = ox + rx * t, hy = oy + ry * t, hz = oz + rz * t;
  const u = (hx * b[0] + hy * b[1] + hz * b[2]) * 0.5 + 0.5;
  const v = (hx * b[3] + hy * b[4] + hz * b[5]) * 0.5 + 0.5;
  out[0] = Math.min(1 - guard, Math.max(guard, u));
  out[1] = Math.min(1 - guard, Math.max(guard, v));
  out[2] = denom < -0.02 ? 1 : 0;
  out[3] = u >= 0 && u <= 1 && v >= 0 && v <= 1 ? 1 : 0;
  return out;
}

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
// Columns: (ix0,iy0,ix1,iy1), (ix2,iy2,w0,w1), (w2,0,0,0).
const viewBlendFn = wgslFn(`
fn crownViewBlend(e: vec2f) -> mat4x4f {
  let g=clamp(e,vec2f(0.),vec2f(1.))*7.;
  let c=min(floor(g),vec2f(6.));
  let f=g-c;
  if(f.x+f.y<=1.) {
    return mat4x4f(vec4f(c,c+vec2f(1.,0.)),vec4f(c+vec2f(0.,1.),1.-f.x-f.y,f.x),vec4f(f.y,0.,0.,0.),vec4f(0.));
  }
  return mat4x4f(vec4f(c+1.,c+vec2f(1.,0.)),vec4f(c+vec2f(0.,1.),f.x+f.y-1.,1.-f.y),vec4f(1.-f.x,0.,0.,0.),vec4f(0.));
}`);
const frameUVFn = wgslFn(`
fn crownFrameUV(o: vec3f, r: vec3f, cell: vec2f, h: f32, guard: f32) -> vec4f {
  let d=crownOctDecode(cell/7.);
  let pole=abs(d.y)>.999;
  let up0=select(vec3f(0.,1.,0.),vec3f(0.,0.,1.),pole);
  let right=normalize(cross(up0,d));
  let up=cross(d,right);
  let denom=dot(r,d);
  let t=(h-dot(o,d))/min(denom,-.02);
  let hit=o+r*t;
  let raw=vec2f(dot(hit,right),dot(hit,up))*.5+.5;
  let inside=select(0.,1.,all(raw>=vec2f(0.)) && all(raw<=vec2f(1.)));
  return vec4f(clamp(raw,vec2f(guard),vec2f(1.-guard)),select(0.,1.,denom< -.02),inside);
}`, [octDecodeFn as never]);
// Spherical billboard. Columns: world corner, crown-local corner, crown-local
// camera, octahedral view coordinate. Local space is centred, unscaled by radius
// and unrotated by the tree's yaw so baked normals and views stay tree-relative.
const billboardFn = wgslFn(`
fn crownBillboard(center: vec3f, radius: f32, cam: vec3f, corner: vec2f, yaw: f32, sway: f32) -> mat4x4f {
  let toCam=cam-center;
  let v=normalize(toCam);
  let up0=select(vec3f(0.,1.,0.),vec3f(0.,0.,1.),abs(v.y)>.999);
  let right=normalize(cross(up0,v));
  let up=cross(v,right);
  let lift=corner.y*.5+.5;
  let world=center+(right*corner.x+up*corner.y)*radius*1.05+vec3f(1.,0.,.6)*sway*radius*lift;
  let c=cos(yaw);
  let s=sin(yaw);
  let lp=(world-center)/radius;
  let lo=toCam/radius;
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

// ---------------------------------------------------------------------------
// Maps
// ---------------------------------------------------------------------------

/**
 * Two array textures with the same 12-layer order. Production uses layered KTX2
 * as CompressedArrayTexture; the procedural fallback uses DataArrayTexture.
 * albedoCoverage: linear albedo RGB, A coverage. normalDepth (`crown_*_nd`):
 * RG Y-pole octahedral crown-local normal, B height toward the bake viewer
 * (0.5 + 0.5·h, h in crown radii), A thickness through the crown.
 */
export interface ImpostorMaps {
  readonly albedoCoverage: T.Texture;
  readonly normalDepth: T.Texture;
  /** Edge of one layer in texels at mip 0. */
  readonly size: number;
  readonly bytes: number;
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
 * Bake the procedural fallback by analytic ray casts into lumpy ellipsoids. The
 * same frame basis and projection as the runtime guarantee seam agreement.
 */
export function createFallbackImpostorMaps(size = IMPOSTOR_FALLBACK_SIZE): ImpostorMaps {
  const layers = IMPOSTOR_ARCHETYPES, cell = size / IMPOSTOR_GRID;
  const ac = new Uint8Array(size * size * 4 * layers), nd = new Uint8Array(size * size * 4 * layers);
  const d = new Float64Array(3), b = new Float64Array(6), e = new Float64Array(2);
  const intersect = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number,
                     rx: number, ry: number, rz: number, out: Float64Array) => {
    const px = ox / rx, py = oy / ry, pz = oz / rz, qx = dx / rx, qy = dy / ry, qz = dz / rz;
    const A = qx * qx + qy * qy + qz * qz, B = px * qx + py * qy + pz * qz, C = px * px + py * py + pz * pz - 1;
    const disc = B * B - A * C;
    if (disc < 0) return false;
    const s = Math.sqrt(disc);
    out[0] = (-B - s) / A; out[1] = (-B + s) / A;
    return true;
  };
  const tt = new Float64Array(2);
  for (let a = 0; a < layers; a++) {
    const shape = archetypeShape(a);
    for (let iy = 0; iy < IMPOSTOR_GRID; iy++) for (let ix = 0; ix < IMPOSTOR_GRID; ix++) {
      frameDirection(ix, iy, d);
      frameBasis(d[0], d[1], d[2], b);
      for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) {
        const fu = ((x + 0.5) / cell) * 2 - 1, fv = ((y + 0.5) / cell) * 2 - 1;
        const ox = b[0] * fu + b[3] * fv + d[0] * 2, oy = b[1] * fu + b[4] * fv + d[1] * 2, oz = b[2] * fu + b[5] * fv + d[2] * 2;
        const k = ((a * size + iy * cell + y) * size + ix * cell + x) * 4;
        let hit = intersect(ox, oy, oz, -d[0], -d[1], -d[2], shape.rx, shape.ry, shape.rz, tt);
        let scale = 1;
        if (hit) {
          // One lump refinement: re-intersect with radii scaled by the lobe field at the first hit.
          const hx = ox - d[0] * tt[0], hy = oy - d[1] * tt[0], hz = oz - d[2] * tt[0];
          const az = Math.atan2(hz, hx), el = Math.atan2(hy, Math.hypot(hx, hz));
          scale = 1 + shape.lump * Math.sin(shape.lobes * az + shape.phase) * Math.cos(3 * el + shape.phase * 0.5);
          hit = intersect(ox, oy, oz, -d[0], -d[1], -d[2], shape.rx * scale, shape.ry * scale, shape.rz * scale, tt);
        }
        if (!hit || tt[1] <= 0) {
          ac[k] = ac[k + 1] = ac[k + 2] = ac[k + 3] = 0;
          nd[k] = nd[k + 1] = 128; nd[k + 2] = 128; nd[k + 3] = 0;
          continue;
        }
        const hx = ox - d[0] * tt[0], hy = oy - d[1] * tt[0], hz = oz - d[2] * tt[0];
        const rx = shape.rx * scale, ry = shape.ry * scale, rz = shape.rz * scale;
        // Ellipsoid gradient, jittered per leaf clump so the crown reads as many facets.
        const j = hash32(a * 4096 + ix * 64 + iy, Math.floor((hx + 2) * 9), Math.floor((hy + 2) * 9) * 64 + Math.floor((hz + 2) * 9));
        let nx = hx / (rx * rx) + (j - 0.5) * 0.5, ny = hy / (ry * ry) + (hash32(j * 1e6, 3, 7) - 0.5) * 0.5, nz = hz / (rz * rz);
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        octEncodeY(nx, ny, nz, e);
        const h = hx * d[0] + hy * d[1] + hz * d[2];
        const shade = 0.78 + 0.22 * Math.max(0, ny) + 0.12 * (j - 0.5);
        ac[k] = Math.round(Math.min(1, shape.tone[0] * shade) * 255);
        ac[k + 1] = Math.round(Math.min(1, shape.tone[1] * shade) * 255);
        ac[k + 2] = Math.round(Math.min(1, shape.tone[2] * shade) * 255);
        ac[k + 3] = 255;
        nd[k] = Math.round(e[0] * 255); nd[k + 1] = Math.round(e[1] * 255);
        nd[k + 2] = Math.round(Math.min(1, Math.max(0, 0.5 + 0.5 * h)) * 255);
        nd[k + 3] = Math.round(Math.min(1, (tt[1] - tt[0]) * 0.5) * 255);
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
  return { albedoCoverage: make(ac), normalDepth: make(nd), size, bytes: fallbackImpostorBytes(size) };
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

export interface CrownImpostorOptions {
  readonly light: LightBridge;
  readonly maps: ImpostorMaps;
  readonly time: F;
  readonly capacity: number;
}
export interface CrownImpostors {
  readonly mesh: T.Mesh;
  readonly material: T.MeshBasicNodeMaterial;
  readonly capacity: number;
  /** Write one crown. No allocation; call commit() after the last write. */
  setCrown(i: number, x: number, y: number, z: number, radius: number, yaw: number, archetype: number,
           fade: number, phase: number, tintR: number, tintG: number, tintB: number, tintA: number): void;
  commit(count: number): void;
  dispose(): void;
}

/** Shade nodes for one crown pixel. Exposed so a shadow or prepass variant can reuse the same coverage. */
export function crownImpostorNodes(o: { light: LightBridge; maps: ImpostorMaps; time: F;
  crown: V4; meta: V4; tint: V4 }) {
  const { light, maps, crown, meta, tint } = o;
  const center = crown.xyz, radius = crown.w, yaw = meta.x, layer = meta.y, fade = meta.z, phase = meta.w;
  const sway = phase.mul(6.2832).add(o.time.mul(0.9)).sin().mul(0.015);
  const bb = billboardFn({ center, radius, cam: cameraPosition, corner: positionGeometry.xy, yaw, sway }) as unknown as M4;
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
  const r = pLocal.sub(oLocal).normalize() as V3;
  const guard = float(IMPOSTOR_GUARD_TEXELS * IMPOSTOR_GRID / maps.size);
  const cells: V2[] = [frames01.xy, frames01.zw, frames2w.xy];
  const weights: F[] = [frames2w.z, frames2w.w, w2];
  // One gradient for every fetch: frame 0's projection is smooth across the
  // quad, while per-frame UVs jump between views and would pick wrong mips.
  const uv0 = frameUVFn({ o: oLocal, r, cell: cells[0], h: float(0), guard }) as unknown as V4;
  const atlas0 = cells[0].add(uv0.xy).div(IMPOSTOR_GRID);
  const gx = dFdx(atlas0), gy = dFdy(atlas0);
  const fetch = (map: T.Texture, uv: V2) => texture(map, uv).depth(fLayer).grad(gx, gy) as unknown as V4;
  let wSum: F = float(0), cov: F = float(0), thick: F = float(0), hSum: F = float(0);
  let albedo: V3 = vec3(0, 0, 0), normal: V3 = vec3(0, 0, 0);
  for (let k = 0; k < 3; k++) {
    const first = k === 0 ? uv0 : frameUVFn({ o: oLocal, r, cell: cells[k], h: float(0), guard }) as unknown as V4;
    const h = fetch(maps.normalDepth, cells[k].add(first.xy).div(IMPOSTOR_GRID)).z.mul(2).sub(1);
    const second = frameUVFn({ o: oLocal, r, cell: cells[k], h, guard }) as unknown as V4;
    const atlas = cells[k].add(second.xy).div(IMPOSTOR_GRID);
    const a = fetch(maps.albedoCoverage, atlas), n = fetch(maps.normalDepth, atlas);
    const w = weights[k].mul(second.z).mul(second.w);
    wSum = wSum.add(w);
    cov = cov.add(a.w.mul(w));
    albedo = albedo.add(a.xyz.mul(w));
    normal = normal.add((octDecodeFn({ e: n.xy }) as unknown as V3).mul(w));
    thick = thick.add(n.w.mul(w));
    hSum = hSum.add(n.z.mul(2).sub(1).mul(w));
  }
  const inv = float(1).div(wSum.max(1e-4));
  const coverage = cov.mul(inv), thickness = thick.mul(inv), height = hSum.mul(inv);
  const fruitMask = smoothstep(0.55, 0.85, height.mul(0.5).add(0.5)).mul(tint.w);
  const base = mix(albedo.mul(inv), varying(tint.xyz) as unknown as V3, fruitMask);
  const nWorld = (rotateYFn({ v: normal.normalize(), yaw: fYaw }) as unknown as V3).normalize();
  // Surface point along the ray at the blended height, back in world metres.
  const toViewer = oLocal.normalize();
  const tSurf = height.sub(oLocal.dot(toViewer)).div(r.dot(toViewer).min(-0.02));
  const local = oLocal.add(r.mul(tSurf.max(0)));
  const pWorld = fCenter.add((rotateYFn({ v: local, yaw: fYaw }) as unknown as V3).mul(fRadius));
  const nl = nWorld.dot(light.keyDir);
  const vis = light.keyVisibility(pWorld, nWorld);
  const backShare = thickness.oneMinus().mul(CROWN_BACK_SHARE);
  const direct = light.keyRadiance.mul(vis);
  const front = direct.mul(nl.max(0)).mul(backShare.oneMinus());
  const back = direct.mul(nl.negate().max(0)).mul(backShare).mul(vec3(...CROWN_BACK_TINT));
  const lit = base.mul(1 / Math.PI).mul(front.add(back).add(light.irradiance(pWorld, nWorld)));
  const air = light.air(pWorld);
  const color = lit.mul(air.w.oneMinus()).add(air.xyz);
  const dither = interleavedGradientNoise(screenCoordinate.xy);
  const keep = coverage.greaterThanEqual(0.5).and(wSum.greaterThan(1e-3)).and(dither.lessThan(flat1(fade)));
  return { position: world, color, coverage, normal: nWorld, opacity: keep.select(float(1), float(0)) };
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
  geometry.setAttribute('aCrown', crownAttr);
  geometry.setAttribute('aCrownMeta', metaAttr);
  geometry.setAttribute('aCrownTint', tintAttr);
  geometry.instanceCount = 0;
  const nodes = crownImpostorNodes({
    light: options.light, maps, time: options.time,
    crown: instancedBufferAttribute(crownAttr) as unknown as V4,
    meta: instancedBufferAttribute(metaAttr) as unknown as V4,
    tint: instancedBufferAttribute(tintAttr) as unknown as V4,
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
    setCrown(i, x, y, z, radius, yaw, archetype, fade, phase, tr, tg, tb, ta) {
      if (i < 0 || i >= capacity) throw new RangeError(`crown ${i} outside capacity ${capacity}`);
      const k = i * 4;
      crownData[k] = x; crownData[k + 1] = y; crownData[k + 2] = z; crownData[k + 3] = radius;
      metaData[k] = yaw; metaData[k + 1] = Math.min(IMPOSTOR_ARCHETYPES - 1, Math.max(0, archetype | 0));
      metaData[k + 2] = fade; metaData[k + 3] = phase;
      tintData[k] = tr; tintData[k + 1] = tg; tintData[k + 2] = tb; tintData[k + 3] = ta;
    },
    commit(count) {
      geometry.instanceCount = Math.min(capacity, Math.max(0, count | 0));
      crownAttr.needsUpdate = metaAttr.needsUpdate = tintAttr.needsUpdate = true;
    },
    dispose() { geometry.dispose(); plane.dispose(); material.dispose(); },
  };
}
